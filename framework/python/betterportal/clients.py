"""Scoped JSON, raw and finite-stream dependency clients. BP owns credentials, policy and transport limits."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from copy import deepcopy
from dataclasses import dataclass
from http.cookiejar import CookieJar, DefaultCookiePolicy
import json
import re
import time
import unicodedata
from typing import Any, AsyncIterator, TYPE_CHECKING
from urllib.parse import urlencode

import anyvali as av
import httpx

from .access import AppAccess
from .client_streams import sse_messages, ndjson_lines
from .context import ScopedContext, http_base_url, _origins
from .contracts import document, object_document, parse
from .jsoncodec import loads
from .keys import secure_endpoint
from .observability import current_trace
from .response import RawResponse
from .registry import _segments
from .security import TokenPurpose, sign_token, uuid7
from .urls import _fill, _scalar
if TYPE_CHECKING:
    from .service import Service, _Snapshot


class _NoCookies(DefaultCookiePolicy):
    def set_ok(self, cookie: Any, request: Any) -> bool: return False


class ClientError(Exception):
    def __init__(self, status: int, message: str, *, code: str | None = None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.public_message = message if code is not None else None


async def _http_failure(response: httpx.Response, limit: int) -> ClientError:
    status = response.status_code
    fallback = ClientError(status, "Dependency returned an unsuccessful status")
    if not 400 <= status <= 599 or response.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
        return fallback
    if response.headers.get("content-encoding", "identity").strip().lower() != "identity":
        return fallback
    limit = min(limit, 4096)
    body = bytearray()
    try:
        async for chunk in response.aiter_bytes(chunk_size=limit + 1):
            if len(body) + len(chunk) > limit: return fallback
            body.extend(chunk)
        data = loads(body.decode("utf-8"))
        approved = data.get("publicError") if isinstance(data, dict) else None
        if not isinstance(approved, dict): return fallback
        code, message = approved.get("code"), approved.get("message")
        if (isinstance(code, str) and len(code) <= 96 and re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]*(?:[.][A-Za-z][A-Za-z0-9_-]*)+", code)
                and isinstance(message, str) and data.get("error") == message
                # JavaScript trim also treats U+FEFF as whitespace. Preserve the original text.
                and any(c != "\ufeff" and not c.isspace() for c in message)
                and len(message.encode("utf-16-le")) <= 512
                and not any(unicodedata.category(char) in {"Cc", "Cs", "Zl", "Zp"} for char in message)):
            return ClientError(status, message, code=code)
    except (ValueError, httpx.HTTPError):
        pass
    return fallback


@dataclass(frozen=True)
class ClientLimits:
    """Host-owned byte bounds; JSON, raw responses and stream frames stay separate."""
    max_request_bytes: int = 16 * 1024 * 1024
    max_json_response_bytes: int = 16 * 1024 * 1024

    def __post_init__(self):
        for value in (self.max_request_bytes, self.max_json_response_bytes):
            if type(value) is not int or value <= 0:
                raise ValueError("Client byte limits require positive integers")


@dataclass(frozen=True)
class ClientOperationSchemas:
    inputs: dict[str, dict[str, Any]]
    required_inputs: frozenset[str]
    output: dict[str, Any]


@dataclass(frozen=True)
class RawClientResponse:
    status: int
    headers: tuple[tuple[str, str], ...]
    body: AsyncIterator[bytes]


class ClientContract:
    """A dependency's exported BP contract; each field retains its own definitions."""
    def __init__(self, value: Any):
        self._schema = parse("BpSchemaOutputSchema", value)
        self._operations: dict[str, tuple[dict[str, Any], dict[str, Any], Any, dict[str, Any], Any]] = {}
        for view in self._schema["manifest"]["views"]:
            for path in [view["path"], *view["pathVariants"]]: _segments(path)
            for operation in view["operations"]:
                identifier = operation["operationId"]
                if identifier in self._operations: raise ValueError("Duplicate dependency operation ID")
                fields = {"params": view["paramsSchema"], "query": operation["querySchema"], "headers": operation["headersSchema"]}
                body = operation["bodySchema"]
                if not body:
                    body = document("JsonObjectSchema")
                    body["root"] = {"kind": "optional", "inner": body["root"]}
                fields["body"] = body
                schemas, keys = {}, {}
                for name, field in fields.items():
                    field = deepcopy(field if field else document("JsonObjectSchema"))
                    if "root" not in field: raise ValueError("Dependency schemas must be AnyVali documents")
                    if name != "body": field["root"].setdefault("default", {})
                    schemas[name] = av.import_schema(object_document({name: field}, unknown_keys="reject"))
                    optional = document("JsonValueSchema")
                    # Each declared field schema owns value validation and coercion.
                    optional["root"] = {"kind": "optional", "inner": {"kind": "unknown"}}
                    keys[name] = optional
                output = av.import_schema(operation["jsonResponseSchema"]) if operation["jsonResponseSchema"] else None
                self._operations[identifier] = (view, operation, av.import_schema(object_document(keys, unknown_keys="reject")), schemas, output)

    @property
    def plugin_id(self) -> str: return self._schema["manifest"]["pluginId"]

    def schema(self) -> dict[str, Any]: return deepcopy(self._schema)

    def json_operations(self, *, include_raw: bool = False) -> dict[str, ClientOperationSchemas]:
        """Owned documents for native authoring; AnyVali determines input presence."""
        result = {}
        for identifier, (_, operation, _, fields, output) in self._operations.items():
            if output is None and not (include_raw and operation.get("raw")): continue
            inputs = {}
            for name, field in fields.items():
                exported = deepcopy(av.export_schema(field))
                exported["root"] = exported["root"]["properties"][name]
                inputs[name] = exported
            result[identifier] = ClientOperationSchemas(inputs, frozenset(name for name, field in fields.items() if not field.safe_parse({}).success), deepcopy(av.export_schema(output)) if output is not None else document("JsonValueSchema"))
        return result

    def _prepare(self, identifier: str, values: Any, *, mode: str = "json") -> tuple[dict[str, Any], dict[str, Any], dict[str, Any], str, str, Any]:
        if identifier not in self._operations: raise ValueError("Unknown dependency operation")
        view, operation, keys, fields, output = self._operations[identifier]
        if mode == "json" and output is None: raise ValueError("Dependency operation does not declare JSON output")
        if mode == "raw" and not operation.get("raw"): raise ValueError("Dependency operation does not declare raw output")
        if mode in ("stream", "sse") and not operation.get("streaming"): raise ValueError("Dependency operation does not declare streaming output")
        if mode in ("sse", "subscribe") and operation["method"] != "GET": raise ValueError("SSE requires a GET operation")
        source = keys.parse({} if values is None else values)
        parsed = {}
        for name, schema in fields.items():
            parsed.update(schema.parse({name: source[name]} if name in source else {}))
        if any(not isinstance(parsed.get(name), dict) for name in ("params", "query", "headers")):
            raise ValueError("Dependency params, query and headers must be objects")
        if mode in ("stream", "sse", "subscribe") and any(key in parsed["query"] for key in ("_f", "_c")):
            raise ValueError("Data streams cannot select HTML renderers")
        selected = next(((variant, path) for variant in [view["path"], *view["pathVariants"]] if (path := _fill(variant, parsed["params"])) is not None), None)
        if selected is None: raise ValueError("Dependency route parameters do not select a path")
        return view, operation, parsed, selected[1], selected[0], output


class ServiceClients:
    """One lazy connection pool per service; shutdown cancels its pending calls."""
    def __init__(self, service: Service, *, limits: ClientLimits | None = None):
        if limits is not None and not isinstance(limits, ClientLimits):
            raise ValueError("Client limits require ClientLimits")
        self._limits = limits if limits is not None else ClientLimits()
        self._service = service
        self._http: httpx.AsyncClient | None = None
        self._pending: dict[asyncio.Task[Any], int] = {}
        self._closed = False

    def _release(self, task: asyncio.Task[Any]) -> None:
        if self._pending[task] == 1: del self._pending[task]
        else: self._pending[task] -= 1

    def scope(self, tenant_id: str, app_id: str) -> RequestClients:
        """Background callers may use declared service-mode dependencies only."""
        return RequestClients(self, tenant_id, app_id)

    def _prepare_request(self, client: Client, identifier: str, values: Any, mode: str):
        if self._closed: raise ClientError(503, "Dependency client is closed")
        view, operation, parsed, path, variant, output = client._contract._prepare(identifier, values, mode=mode)
        state, scope = client._context._current()
        origin, headers = client._authorize(state, scope, view, operation, variant)
        if any(not isinstance(value, (str, int, float, bool)) for value in parsed["headers"].values()):
            raise ValueError("Dependency header values must be strings, numbers or booleans")
        custom = {name: _scalar(value) for name, value in parsed["headers"].items()}
        RawResponse(headers=custom)
        forbidden = {"authorization", "cookie", "set-cookie", "host", "origin", "referer", "accept", "accept-encoding", "content-type", "content-encoding", "traceparent", "tracestate", "baggage"}
        if len({name.lower() for name in custom}) != len(custom) or any(name.lower() in forbidden or name.lower().startswith("x-bp-") for name in custom):
            raise ValueError("Dependency headers cannot replace framework credentials or routing")
        headers.update(custom)
        trace = current_trace()
        if trace is not None:
            headers["traceparent"] = trace.traceparent
            if trace.tracestate: headers["tracestate"] = trace.tracestate
            if trace.baggage: headers["baggage"] = trace.baggage
        pairs = []
        for name, value in parsed["query"].items():
            if value is None: continue
            for item in value if isinstance(value, list) else [value]:
                if item is None: continue
                pairs.append((name, _scalar(item)))
        if mode in ("sse", "subscribe"): path = path.rstrip("/") + "/__sse"
        address = origin + path + ("?" + urlencode(pairs) if pairs else "")
        data = json.dumps(parsed["body"], ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode() if "body" in parsed else None
        if len(address) > 8192 or data is not None and len(data) > self._limits.max_request_bytes:
            raise ValueError("Dependency request exceeds its size limit")
        if data is not None and operation["method"] in ("GET", "HEAD"):
            raise ValueError("Dependency GET/HEAD requests cannot carry a body")
        if data is not None: headers["content-type"] = "application/json"
        headers["accept"] = {"json": "application/json", "raw": "*/*", "stream": "application/x-ndjson", "sse": "text/event-stream", "subscribe": "text/event-stream"}[mode]
        headers["accept-encoding"] = "identity"
        if self._http is None:
            self._http = httpx.AsyncClient(follow_redirects=False, trust_env=False, timeout=30, cookies=CookieJar(policy=_NoCookies()))
        return state, operation, output, address, data, headers

    async def _send(self, client: Client, identifier: str, values: Any) -> Any:
        task = asyncio.current_task(); assert task is not None
        self._pending[task] = self._pending.get(task, 0) + 1
        try:
            state, operation, output, address, data, headers = self._prepare_request(client, identifier, values, "json")
            fallback: ClientError | None = None
            async def request():
                nonlocal fallback
                assert self._http is not None
                async with self._http.stream(operation["method"], address, content=data, headers=headers) as response:
                    if not 200 <= response.status_code < 300:
                        fallback = ClientError(response.status_code, "Dependency returned an unsuccessful status")
                        try:
                            failure = await asyncio.wait_for(_http_failure(response, self._limits.max_json_response_bytes), timeout=1)
                        except asyncio.TimeoutError:
                            failure = fallback
                        client._context._current(expected=state)
                        raise failure
                    if response.status_code not in (204, 205) and response.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
                        raise ClientError(502, "Dependency did not return JSON")
                    if response.headers.get("content-encoding", "identity").strip().lower() != "identity":
                        raise ClientError(502, "Dependency returned unsupported content encoding")
                    body = bytearray()
                    async for chunk in response.aiter_bytes(chunk_size=8192):
                        if len(body) + len(chunk) > self._limits.max_json_response_bytes: raise ClientError(502, "Dependency response exceeds its size limit")
                        body.extend(chunk)
                    client._context._current(expected=state)
                    return output.parse(None if response.status_code in (204, 205) and not body else loads(body.decode("utf-8")))
            pending = asyncio.create_task(request())
            watcher = asyncio.create_task(state.retired.wait())
            try:
                done, _ = await asyncio.wait((pending, watcher), timeout=30, return_when=asyncio.FIRST_COMPLETED)
                if not done:
                    # The overall deadline can expire before the optional body deadline.
                    if fallback is not None:
                        client._context._current(expected=state)
                        raise fallback
                    raise asyncio.TimeoutError
                if watcher in done: raise ClientError(503, "Dependency configuration is unavailable or changed")
                return await pending
            except ClientError: raise
            except Exception: raise ClientError(502, "Dependency request or response validation failed") from None
            finally:
                pending.cancel()
                watcher.cancel()
                await asyncio.gather(pending, watcher, return_exceptions=True)
        finally: self._release(task)

    @asynccontextmanager
    async def _open(self, client: Client, identifier: str, values: Any, mode: str):
        state, operation, _, address, data, headers = self._prepare_request(client, identifier, values, mode)
        task = asyncio.current_task(); assert task is not None
        self._pending[task] = self._pending.get(task, 0) + 1
        async def retire():
            await state.retired.wait()
            task.cancel()
        watcher = asyncio.create_task(retire())
        try:
            assert self._http is not None
            async with self._http.stream(operation["method"], address, content=data, headers=headers) as response:
                if not 200 <= response.status_code < 300:
                    raise ClientError(response.status_code, "Dependency returned an unsuccessful status")
                if response.headers.get("content-encoding", "identity").strip().lower() != "identity":
                    raise ClientError(502, "Dependency returned unsupported content encoding")
                expected_media = "application/x-ndjson" if mode == "stream" else "text/event-stream"
                if mode in ("stream", "sse", "subscribe") and response.headers.get("content-type", "").split(";", 1)[0].strip().lower() != expected_media:
                    raise ClientError(502, "Dependency returned an unexpected stream representation")
                client._context._current(expected=state)
                yield response, state, operation
        except httpx.HTTPError:
            raise ClientError(502, "Dependency transport failed") from None
        finally:
            watcher.cancel()
            await asyncio.gather(watcher, return_exceptions=True)
            self._release(task)

    async def aclose(self) -> None:
        self._closed = True
        tasks = tuple(self._pending.keys() - {asyncio.current_task()})
        for task in tasks: task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if self._http is not None: await self._http.aclose()


class RequestClients:
    """Opaque request binding; bearer credentials never enter render contexts."""
    def __init__(self, owner: ServiceClients, tenant_id: str, app_id: str, *, revision: _Snapshot | None = None, user_token: str | None = None):
        self._owner, self._tenant, self._app = owner, tenant_id, app_id
        self._revision, self._user_token = revision, user_token

    def _current(self, expected: _Snapshot | None = None) -> tuple[_Snapshot, ScopedContext]:
        service = self._owner._service
        state = service._state
        if not service.ready or state is None or self._revision is not None and state is not self._revision or expected is not None and state is not expected:
            raise ClientError(503, "Dependency configuration is unavailable or changed")
        if service._tenant_lock is not None and self._tenant != service._tenant_lock:
            raise ClientError(403, "Dependency tenant is not allowed")
        scope = state.snapshot.by_id(self._tenant, self._app)
        if scope is None: raise ClientError(403, "Dependency tenant/app is unavailable")
        return state, scope

    async def webhook(self, event_id: str, payload: Any, *, idempotency_key: str | None = None) -> str:
        publisher = self._owner._service._webhooks
        if publisher is None: raise ClientError(503, "Service webhook publisher is unavailable")
        return await publisher.emit(self, event_id, payload, idempotency_key=idempotency_key)

    def user(self, contract: ClientContract, service_id: str | None = None) -> Client:
        if self._revision is None: raise ValueError("User clients require a service request context")
        return Client(self, contract, service_id=service_id or contract.plugin_id)

    def m2m(self, request_id: str, contract: ClientContract) -> Client:
        return Client(self, contract, request_id=request_id)


class Client:
    def __init__(self, context: RequestClients, contract: ClientContract, *, service_id: str | None = None, request_id: str | None = None):
        self._context, self._contract = context, contract
        self._service_id, self._request_id = service_id, request_id

    async def request(self, operation_id: str, values: Any = None) -> Any:
        return await self._context._owner._send(self, operation_id, values)

    @asynccontextmanager
    async def raw(self, operation_id: str, values: Any = None, *, max_bytes: int = 16 * 1024 * 1024):
        """Consume a declared raw response inside an async with block."""
        if max_bytes < 1: raise ValueError("Invalid response size limit")
        async with self._context._owner._open(self, operation_id, values, "raw") as (response, state, _):
            async def chunks():
                size = 0
                async for chunk in response.aiter_bytes(chunk_size=8192):
                    self._context._current(expected=state)
                    size += len(chunk)
                    if size > max_bytes: raise ClientError(502, "Dependency response exceeds its size limit")
                    yield chunk
            iterator = chunks()
            try: yield RawClientResponse(response.status_code, tuple(response.headers.multi_items()), iterator)
            finally: await iterator.aclose()

    @asynccontextmanager
    async def stream(self, operation_id: str, values: Any = None, *, max_frame_bytes: int = 1024 * 1024, transport: str = "ndjson"):
        """Read finite data frames. SSE requires an unthemed upstream context."""
        if max_frame_bytes < 1 or transport not in ("ndjson", "sse"): raise ValueError("Invalid streaming options")
        mode = "stream" if transport == "ndjson" else "sse"
        async with self._context._owner._open(self, operation_id, values, mode) as (response, state, operation):
            metadata = operation["streaming"]
            item = av.import_schema(metadata["itemSchema"])
            summary = av.import_schema(metadata["summarySchema"]) if metadata.get("summarySchema") else None
            async def decoded():
                if transport == "ndjson":
                    async for line in ndjson_lines(response.aiter_bytes(), max_frame_bytes): yield None, loads(line)
                else:
                    async for message in sse_messages(response.aiter_bytes(), max_frame_bytes): yield message.event, loads(message.data)
            async def frames():
                count, summarized, ended = 0, False, False
                try:
                    async for event, frame in decoded():
                        self._context._current(expected=state)
                        if ended or not isinstance(frame, dict): raise ValueError()
                        kind = frame.get("kind")
                        if event is not None and event != kind: raise ValueError()
                        if kind == "item" and not summarized and set(frame) == {"kind", "data"}:
                            frame["data"] = item.parse(frame["data"]); count += 1
                        elif kind == "summary" and not summarized and summary is not None and set(frame) == {"kind", "data"}:
                            frame["data"] = summary.parse(frame["data"]); summarized = True
                        elif kind == "end":
                            if set(frame) != {"kind", "count"}: raise ValueError()
                            frame = parse("StreamEndFrameSchema", frame)
                            if frame["count"] != count: raise ValueError()
                            ended = True
                        elif kind == "error": raise ClientError(502, "Dependency stream failed")
                        else: raise ValueError()
                        yield frame
                    if not ended: raise ClientError(502, "Dependency stream is incomplete")
                except ClientError: raise
                except (av.ValidationError, ValueError, TypeError, UnicodeError, RecursionError): raise ClientError(502, "Dependency frame validation failed") from None
            iterator = frames()
            try: yield iterator
            finally: await iterator.aclose()

    @asynccontextmanager
    async def subscribe(self, operation_id: str, event_schema: av.BaseSchema[Any], values: Any = None, *,
                        max_frame_bytes: int = 1024 * 1024, text: bool = False):
        """Consume an owning GET's feed with an explicitly pinned event schema.

        Reconnection is caller-owned; no event history or automatic replay is implied.
        Use text=True for a producer whose event schema serializes strings directly.
        """
        if max_frame_bytes < 1: raise ValueError("Invalid frame limit")
        async with self._context._owner._open(self, operation_id, values, "subscribe") as (response, state, _):
            async def events():
                try:
                    async for message in sse_messages(response.aiter_bytes(), max_frame_bytes):
                        self._context._current(expected=state)
                        if message.event == "error": raise ClientError(502, "Dependency subscriber failed")
                        yield event_schema.parse(message.data if text else loads(message.data))
                except ClientError: raise
                except (av.ValidationError, ValueError, TypeError, UnicodeError, RecursionError): raise ClientError(502, "Dependency event validation failed") from None
            iterator = events()
            try: yield iterator
            finally: await iterator.aclose()

    def _authorize(self, state: _Snapshot, scope: ScopedContext, view: dict[str, Any], operation: dict[str, Any], path: str) -> tuple[str, dict[str, str]]:
        service = self._context._owner._service
        if self._request_id is None:
            assert self._service_id is not None
            reference = service.registry.dependencies.get(self._service_id, self._service_id)
            targets = [item for item in scope.tenant["services"] if item["enabled"] and reference in (item["id"], item.get("serviceId")) and item.get("serviceId") == self._contract.plugin_id]
            if len(targets) != 1: raise ClientError(403, "Dependency service is unavailable or ambiguous")
            target = targets[0]
            if "user" not in operation["auth"]["callers"]: raise ClientError(403, "Dependency operation does not allow user calls")
            app = {**scope.app, "routes": scope.app.get("appRoutes", scope.app["routes"])}
            access = AppAccess(ScopedContext(scope.tenant, app, scope.origin_policy), [target["id"]])
            if not access.allows_operation(view["viewId"], operation["operationId"], operation["method"], path, service_id=target["id"]):
                raise ClientError(403, "Dependency operation is not mounted")
            origins = [origin for hostname in scope.app["hostnames"] for origin in _origins(hostname)]
            if not origins: raise ClientError(503, "Dependency app origin is unavailable")
            headers = {"origin": origins[0]}
            if self._context._user_token: headers["authorization"] = "Bearer " + self._context._user_token
            elif operation["auth"]["required"]: raise ClientError(401, "Dependency requires a BP user")
        else:
            requests = [item for item in service.manifest["m2mRequests"] if item["id"] == self._request_id]
            if len(requests) != 1: raise ClientError(403, "Dependency request is not uniquely declared")
            request = requests[0]; mode = request["mode"]
            if mode not in operation["auth"]["callers"] or operation["method"] not in request["methods"]:
                raise ClientError(403, "Dependency caller mode or method is not allowed")
            policy = state.config.get("m2m", {})
            bindings = [item for item in policy.get("bindings", []) if item["enabled"] and item["requestId"] == self._request_id
                and item["sourceServiceId"] in policy["localServiceIds"] and item["tenantId"] == scope.tenant_id
                and item.get("appId", scope.app_id) == scope.app_id and item["mode"] == mode
                and item["contractId"] == request["contractId"] and item["targetViewId"] == view["viewId"]]
            if len(bindings) != 1: raise ClientError(403, "Dependency binding is unavailable or ambiguous")
            binding = bindings[0]
            contracts = [item for item in self._contract._schema["manifest"]["apiContracts"] if item["id"] == binding["contractId"] and item["viewId"] == view["viewId"]
                         and operation["method"] in item["methods"] and mode in item["modes"]]
            if len(contracts) != 1 or binding["contractId"] not in [item["id"] for item in operation["apiContracts"]]:
                raise ClientError(403, "Dependency contract does not cover the operation")
            if not set(request["requiredCapabilities"]).issubset(contracts[0]["capabilities"]):
                raise ClientError(403, "Dependency contract capabilities are insufficient")
            required = {*request["permissions"], *contracts[0]["permissions"], *(permission for item in operation["auth"]["permissions"] for permission in item["permissions"])}
            grants = [item for item in policy.get("grants", []) if item["enabled"] and item["bindingId"] == binding["id"] and item["tenantId"] == scope.tenant_id
                and item.get("appId", scope.app_id) == scope.app_id and operation["method"] in item["methods"] and required.issubset(item["permissions"])]
            if not grants: raise ClientError(403, "Dependency grant is unavailable or insufficient")
            targets = [item for item in policy["services"] if item["id"] == binding["targetServiceId"] and item["serviceId"] == self._contract.plugin_id]
            if len(targets) != 1: raise ClientError(403, "Dependency target is unavailable or ambiguous")
            target = targets[0]
            key, identity = service._signing_key, state.config.get("serviceIdentity", {})
            if key is None or identity.get("keyId") != key.kid or "".join(identity.get("publicKeyPem", "").split()) != "".join(key.public_key_pem.split()):
                raise ClientError(503, "Dependency signing identity is not registered")
            headers = {"x-bp-service-id": binding["sourceServiceId"], "x-bp-tenant-id": scope.tenant_id, "x-bp-app-id": scope.app_id}
            now = int(time.time())
            token = sign_token(key, {"iss": binding["sourceServiceId"], "sub": binding["sourceServiceId"], "aud": target["id"],
                "tenantId": scope.tenant_id, "appId": scope.app_id, "bindingId": binding["id"], "iat": now, "exp": now + 60, "jti": uuid7(), "tokenType": "service"}, TokenPurpose.SERVICE)
            if mode == "delegated":
                if not self._context._user_token or self._context._revision is None: raise ClientError(401, "Delegated dependency calls require a BP user")
                headers.update(authorization="Bearer " + self._context._user_token)
                headers["x-bp-service-authorization"] = "Bearer " + token
            else: headers["authorization"] = "Bearer " + token
        endpoint = secure_endpoint(target["hostname"])
        return http_base_url(endpoint), headers
