"""Service-local, scoped webhook publication with durable per-target retry queues."""
from __future__ import annotations

import asyncio
from copy import deepcopy
from hashlib import sha256
import hmac
from ipaddress import ip_address
import json
import logging
from pathlib import Path
import re
import secrets
import socket
import time
from typing import Any, TYPE_CHECKING

import anyvali as av
import httpx

from .clients import ClientError
from .keys import secure_endpoint
from .permissions import filtered
from .security import TokenPurpose, sign_token, uuid7
from .storage import FileStateStore
from .webhook_queue import MAX_ATTEMPTS, DeliveryAttempt, DeliveryQueue, encode, fingerprint, iso
if TYPE_CHECKING:
    from .clients import RequestClients
    from .service import Service


class WebhookError(ClientError):
    """Reuse the idempotency key after uncertain publication."""
    def __init__(self, status: int, message: str, idempotency_key: str):
        super().__init__(status, message)
        self.idempotency_key = idempotency_key


class WebhookCancelled(asyncio.CancelledError):
    def __init__(self, idempotency_key: str):
        super().__init__("Webhook publication cancelled")
        self.idempotency_key = idempotency_key


async def _transport(destination: str, headers, body: bytes) -> int:
    url = httpx.URL(secure_endpoint(destination, allow_query=True))
    if url.scheme != "https" or not url.host: raise ValueError("Public HTTPS required")
    entries = await asyncio.get_running_loop().getaddrinfo(url.raw_host.decode(), url.port or 443, type=socket.SOCK_STREAM)
    addresses = [ip_address(item[4][0]) for item in entries]
    if not addresses or any(not ip.is_global or ip.is_multicast or ip.is_reserved
                            or getattr(ip, "ipv4_mapped", None) or getattr(ip, "sixtofour", None)
                            or getattr(ip, "teredo", None) for ip in addresses): raise ValueError("Public HTTPS required")
    # Pin the TCP connection to the verified address while retaining TLS name verification.
    async with httpx.AsyncClient(follow_redirects=False, trust_env=False, timeout=10) as client:
        async with client.stream("POST", url.copy_with(host=str(addresses[0])), content=body,
                                 headers={**headers, "host": url.netloc.decode()},
                                 extensions={"sni_hostname": url.raw_host.decode()}) as response:
            return response.status_code


async def _check(service, state, scope, source: str, owner: str):
    """The service credential is scoped to one approved auth.users.check binding."""
    policy = state.config.get("m2m", {})
    auth = scope.app["auth"]["serviceId"]
    def matches(item):
        return item["enabled"] and item["tenantId"] == scope.tenant_id and item.get("appId", scope.app_id) == scope.app_id
    bindings = [item for item in policy.get("bindings", []) if matches(item) and item["mode"] == "service"
                and item["requestId"] == item["contractId"] == "auth.users.check"
                and item["targetServiceId"] == auth and item["sourceServiceId"] == source and source in policy["localServiceIds"]]
    if len(bindings) != 1: raise ClientError(403, "User check binding unavailable")
    binding = bindings[0]
    if not any(matches(grant) and grant["bindingId"] == binding["id"] and "POST" in grant["methods"] and "create" in grant["permissions"]
               for grant in policy["grants"]): raise ClientError(403, "User check grant unavailable")
    endpoints = [entry["hostname"] for entry in policy["services"] if entry["id"] == auth]
    key, identity = service._signing_key, state.config.get("serviceIdentity", {})
    if len(endpoints) != 1 or key is None or identity.get("keyId") != key.kid or "".join(identity.get("publicKeyPem", "").split()) != "".join(key.public_key_pem.split()):
        raise ClientError(503, "User check unavailable")
    now = int(time.time())
    token = sign_token(key, {"iss": source, "sub": source, "aud": auth, "tenantId": scope.tenant_id,
        "appId": scope.app_id, "bindingId": binding["id"], "iat": now, "exp": now + 60, "jti": uuid7(), "tokenType": "service"}, TokenPurpose.SERVICE)
    headers = {"authorization": "Bearer " + token, "x-bp-service-id": source, "x-bp-tenant-id": scope.tenant_id, "x-bp-app-id": scope.app_id}
    async with httpx.AsyncClient(follow_redirects=False, trust_env=False, timeout=10) as client:
        endpoint = secure_endpoint(endpoints[0]).rstrip("/") + "/.well-known/bp/auth/users/check"
        async with client.stream("POST", endpoint, headers=headers, json={"userId": owner}) as response:
            if response.status_code != 200: raise ClientError(503, "User check unavailable")
            data = bytearray()
            async for chunk in response.aiter_bytes(8192):
                if len(data) + len(chunk) > 65536: raise ClientError(503, "User check unavailable")
                data.extend(chunk)
    result = json.loads(data)
    if type(result.get("active")) is not bool or not isinstance(result.get("permissions"), list):
        raise ClientError(503, "User check unavailable")
    return result


class Webhooks:
    def __init__(self, service: Service, base_url: str | None, headers: dict[str, str], timeout: float, *, directory: Path | None = None):
        # Keep the existing constructor signature. CP credentials never reach a delivery.
        self._service = service
        self.origin = secure_endpoint(base_url).rstrip("/") if base_url else None
        self._declarations = {}
        self._policies: dict[str, str] = {}
        self._schemas: dict[str, av.BaseSchema[Any]] = {}
        for event in service.manifest["webhooks"]:
            name = event["id"]
            if name in self._schemas: raise ValueError("Duplicate webhook event ID")
            self._declarations[name] = event
            self._policies[name] = sha256(encode([service._webhook_schemas[name], event.get("permissions")])).hexdigest()
            self._schemas[name] = av.import_schema(service._webhook_schemas[name])
        base = service._store.path.parent if isinstance(service._store, FileStateStore) else Path(".bp-state")
        self.queue = DeliveryQueue(directory or base / "webhooks" / service.manifest["pluginId"], self._send)
        self._transport, self._check = _transport, _check
        self._grants: dict[tuple[str, ...], tuple[float, asyncio.Event, set[str]]] = {}
        self._worker: asyncio.Task | None = None
        self._wake = asyncio.Event()
        self._closed = False
        self._last_sync = time.monotonic()

    def synced(self):
        self._last_sync = time.monotonic()
        if self._schemas and not self._closed and (self._worker is None or self._worker.done()):
            self._worker = asyncio.create_task(self._run())

    def fresh(self):
        return not self._closed and self._service.ready and (not self._service.managed or time.monotonic() - self._last_sync < 120)

    async def _run(self):
        while not self._closed:
            self._wake.clear()
            if self.fresh():
                try: await self.queue.drain()
                except Exception: logging.getLogger(__name__).error("Local webhook queue scan failed")
            try: await asyncio.wait_for(self._wake.wait(), 10)
            except asyncio.TimeoutError: pass

    async def _permissions(self, state, scope, target):
        if not target["enabled"] or not scope.tenant.get("webhooksEnabled", True): return None
        if target["tenantId"] != scope.tenant_id or target.get("appId", scope.app_id) != scope.app_id: return None
        if target["serviceId"] not in state.snapshot.local_service_ids: return None
        if not any(s["id"] == target["serviceId"] and s.get("enabled", True) for s in scope.tenant["services"]): return None
        event = self._declarations.get(target["eventId"])
        if not event: return None
        allowed = set(target.get("permissions", []))
        if "ownerId" in target:
            if "appId" not in target or not scope.app.get("userWebhooksEnabled", True) or not scope.app.get("auth"): return None
            if "ownerAuthServiceId" in target and target["ownerAuthServiceId"] != scope.app["auth"]["serviceId"]: return None
            key = (scope.tenant_id, scope.app_id, target["serviceId"], target["ownerId"])
            cached = self._grants.get(key)
            now = time.monotonic()
            if not cached or now >= cached[0] or cached[1] is not state.retired:
                checked = await asyncio.wait_for(self._check(self._service, state, scope, target["serviceId"], target["ownerId"]), 10)
                if len(self._grants) >= 4096: self._grants.pop(next(iter(self._grants)))
                ttl = min(checked.get("maxAge", 1800), 1800 if checked["active"] else 60)
                self._grants[key] = cached = (now + ttl, state.retired, set(checked["permissions"]) if checked["active"] else set())
            if "webhook" not in cached[2]: return None
            allowed.intersection_update(cached[2])
        return allowed if set(event.get("permissions", [])).issubset(allowed) else None

    async def emit(self, context: RequestClients, event_id: str, payload: Any, *, idempotency_key: str | None = None) -> str:
        if not self.fresh(): raise ClientError(503, "Webhook configuration unavailable")
        state, scope = context._current()
        if event_id not in self._schemas: raise ValueError("Webhook event is not declared")
        key = idempotency_key if idempotency_key is not None else secrets.token_urlsafe(24)
        if not re.fullmatch(r"[A-Za-z0-9._:-]{1,200}", key): raise ValueError("Invalid webhook idempotency key")
        validated = self._schemas[event_id].parse(payload)
        if len(encode(validated)) > 1024 * 1024: raise ValueError("Webhook payload exceeds 1 MiB")
        failures = 0
        for target in state.config.get("webhookTargets", []):
            if target["eventId"] != event_id: continue
            if state.retired.is_set() or not self.fresh():
                raise WebhookError(503, "Webhook configuration unavailable", key)
            try:
                permissions = await self._permissions(state, scope, target)
                if permissions is None: continue
                prepared = deepcopy(validated)
                prepare = self._service.webhook_handlers.get(event_id)
                if prepare:
                    prepared = await prepare(scope.tenant_id, scope.app_id, target.get("ownerId"), frozenset(permissions), prepared)
                    if prepared is None: continue
                    prepared = self._schemas[event_id].parse(prepared)
                data = filtered(self._service._webhook_schemas[event_id], prepared, permissions)
                if len(encode(data)) > 1024 * 1024: raise ValueError("Webhook payload exceeds 1 MiB")
                stored = {"value": data, "policy": self._policies[event_id], "used": sorted(permissions) if prepare else []}
            except asyncio.CancelledError:
                raise WebhookCancelled(key) from None
            except Exception:
                failures += 1
                continue

            # Losing shared policy invalidates every remaining destination.
            try:
                context._current(expected=state)
            except ClientError:
                raise WebhookError(503, "Webhook configuration unavailable", key) from None
            if state.retired.is_set() or not self.fresh():
                raise WebhookError(503, "Webhook configuration unavailable", key)
            try:
                await self.queue.enqueue(target, {"tenantId": scope.tenant_id, "appId": scope.app_id,
                    "serviceId": target["serviceId"], "eventId": event_id}, stored, key)
                self._wake.set()
            except asyncio.CancelledError:
                raise WebhookCancelled(key) from None
            except Exception:
                failures += 1
        if failures:
            noun = "target" if failures == 1 else "targets"
            raise WebhookError(503, f"Webhook enqueue failed for {failures} {noun}", key)
        return key

    async def _send(self, item):
        if not self.fresh(): return "paused"
        state = self._service._state
        if state is None: return "paused"
        scope = item["scope"]
        context = state.snapshot.by_id(scope["tenantId"], scope["appId"])
        target = next((t for t in state.config.get("webhookTargets", []) if t["id"] == item["targetId"]), None)
        if not context or not target or fingerprint(target) != item["fingerprint"]: return "cancelled"
        if scope["serviceId"] != target["serviceId"] or scope["eventId"] != target["eventId"]: return "cancelled"
        if self._service._tenant_lock and self._service._tenant_lock != scope["tenantId"]: return "cancelled"
        allowed = await self._permissions(state, context, target)
        if allowed is None: return "cancelled"
        if state.retired.is_set() or not self.fresh(): return "paused"
        # A retained target may have a shorter retry budget, even for an item
        # already queued when the policy changed.
        limit = min(target["maxAttempts"], MAX_ATTEMPTS)
        if item["attempts"] >= limit: return "failed"
        stored = item["payload"]
        # A callback may derive unannotated values from any grant, so discard that
        # snapshot if the service schema changed or any of its grants was lost.
        if (not isinstance(stored, dict) or stored.get("policy") != self._policies[target["eventId"]]
            or not isinstance(stored.get("used"), list) or not set(stored["used"]).issubset(allowed)
            or "value" not in stored): return "cancelled"
        payload = filtered(self._service._webhook_schemas[target["eventId"]], stored["value"], allowed)
        return DeliveryAttempt(await self.deliver(target, item["id"], scope, payload), limit)

    async def deliver(self, target, identifier, scope, payload):
        timestamp = iso(time.time())
        body = encode({"id": identifier, **scope, "payload": payload})
        def signature(message): return "sha256=" + hmac.new(target["secret"].encode(), message, sha256).hexdigest()
        headers = {"content-type": "application/json", "idempotency-key": identifier, "x-bp-webhook-id": identifier,
            "x-bp-webhook-event": scope["eventId"], "x-bp-webhook-timestamp": timestamp,
            "x-bp-webhook-envelope-signature": signature(timestamp.encode() + b"." + body),
            "x-bp-webhook-signature": signature((".".join([timestamp, identifier, scope["eventId"]]) + ".").encode() + encode(payload))}
        try: return await asyncio.wait_for(self._transport(target["url"], headers, body), 10)
        except Exception: return 0

    def stop(self) -> None:
        if self._closed: return
        self._closed = True
        if self._worker and not self._worker.done():
            self._worker.cancel()
            warning = asyncio.get_running_loop().call_later(
                30, logging.getLogger(__name__).warning,
                "Webhook shutdown still pending after 30 seconds; check queue storage and file locks")
            self._worker.add_done_callback(lambda _: warning.cancel())

    async def aclose(self):
        self.stop()
        if self._worker: await asyncio.gather(self._worker, return_exceptions=True)
