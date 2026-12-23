"""Service-local delivery, independent recipient policies, restart and retries."""
import asyncio
import json
from pathlib import Path
import sys
import tempfile
import time
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
import anyvali as av
import httpx
from betterportal import permission
from betterportal.permissions import public_fields, filtered
from betterportal.clients import ClientError
from betterportal.context import ScopedConfig
from betterportal.contracts import export
from betterportal.service import Service
from betterportal.webhooks import Webhooks, _transport
from hosting_cases import fixture
from python_registry import build_registry
from betterportal.asgi import create_app
from betterportal.config_api import ConfigApi
from betterportal.security import TokenPurpose, sign_token
from python_security import KEY
from security_cases import TENANT, APP, TARGET, SOURCE, BINDING, fixtures, ISSUER, AUDIENCE


def projected_defaults():
    ref = {"kind": "ref", "ref": "#/definitions/Credit"}
    protected = {"kind": "ref", "ref": "#/definitions/Private"}
    fields = {
        "credit": {"kind": "optional", "inner": {**ref, "metadata": {"bpPermission": "private"}}},
        "direct": protected,
        "nullable": {"kind": "nullable", "inner": protected},
        "union": {"kind": "union", "variants": [protected, {"kind": "string"}]},
        "both": {"kind": "intersection", "allOf": [protected, {"kind": "int"}]},
        "normal": {"kind": "optional", "inner": dict(ref)},
    }
    doc = export(av.object_({}))
    doc["definitions"] = {"Private": {**ref, "metadata": {"bpPermission": "private"}},
                          "Credit": {"kind": "int", "default": 42}}
    doc["root"].update(properties=fields, required=["direct", "nullable", "union", "both"])
    before = json.dumps(doc)
    projected = public_fields(doc)
    assert json.dumps(doc) == before and not projected["root"]["required"]
    assert av.import_schema(projected).parse({}) == {}
    alias = projected["root"]["properties"]["credit"]["inner"]["ref"].split("/")[-1]
    assert "default" not in projected["definitions"][alias]
    assert projected["definitions"]["Credit"]["default"] == 42
    values = {key: 42 for key in fields}
    values["nullable"] = None
    assert filtered(doc, values, set()) == {"normal": 42}
    assert filtered(doc, values, {"private"}) == values


async def retry_limits(service, publisher, admin, user, data, now):
    snapshot = service.snapshot()
    snapshot["apps"][0]["userWebhooksEnabled"] = True
    targets = snapshot["webhookTargets"] = [
        {**admin, "maxAttempts": 1}, user,
        {**admin, "id": APP, "url": "https://receiver.test/capped", "maxAttempts": 20},
    ]
    await service.apply_snapshot(snapshot)
    calls, grants = [], ["webhook"]
    async def fail(url, headers, body):
        calls.append(url)
        return 503
    async def check(*args): return {"active": True, "permissions": grants, "maxAge": 0}
    publisher._transport, publisher._check = fail, check
    publisher.queue.now = lambda: now
    scope = service.clients.scope(TENANT, APP)
    await scope.webhook("changed", data, idempotency_key="limits")
    for attempt, gap in enumerate((0, 1, 5, 10, 15, 30, 60, 360, 720, 1440), 1):
        if gap:
            now += gap * 60 - 1
            await publisher.queue.drain()
            assert len(calls) == 1 + 2 * (attempt - 1)
            now += 1
        await publisher.queue.drain()
        for target in targets:
            limit = min(target.get("maxAttempts", 10), 10)
            status = await publisher.queue.status(target["id"])
            assert calls.count(target["url"]) == status["lastAttempt"]["attempt"] == min(attempt, limit)
            if attempt >= limit:
                assert status["lastAttempt"]["state"] == "failed"
                assert status["pending"] == 0 and status["nextAttemptAt"] is None
            else:
                assert status["pending"] == 1 and status["lastAttempt"]["state"] == "retrying"

    # Existing retries respect a reduced budget and revoked access before HTTP.
    calls.clear()
    await scope.webhook("changed", data, idempotency_key="lowered")
    await publisher.queue.drain()
    assert len(calls) == 3
    targets[2]["maxAttempts"] = 1
    await service.apply_snapshot(snapshot)
    grants.clear()
    now += 60
    await publisher.queue.drain()
    assert len(calls) == 3
    assert (await publisher.queue.status(APP))["lastAttempt"]["state"] == "failed"
    assert (await publisher.queue.status(BINDING))["lastAttempt"]["state"] == "cancelled"

    grants.append("webhook")
    await scope.webhook("changed", data, idempotency_key="disabled-service")
    next(s for s in snapshot["tenants"][0]["services"] if s["id"] == TARGET)["enabled"] = False
    await service.apply_snapshot(snapshot)
    await publisher.queue.drain()
    assert len(calls) == 3
    assert (await publisher.queue.status(SOURCE))["lastAttempt"]["state"] == "cancelled"


async def independent_recipients(service, scope, data, admin_id, user_id):
    from betterportal.webhooks import WebhookError, WebhookCancelled

    with tempfile.TemporaryDirectory() as directory:
        publisher = Webhooks(service, None, {}, 2, directory=Path(directory))
        async def allowed(*args): return {"active": True, "permissions": ["webhook", "private"]}
        publisher._check = allowed
        enqueue = publisher.queue.enqueue
        async def unavailable(target, *args):
            if target["id"] == admin_id: raise ValueError("queue at capacity")
            return await enqueue(target, *args)
        publisher.queue.enqueue = unavailable
        try:
            await publisher.emit(scope, "changed", data, idempotency_key="partial")
        except WebhookError as error:
            assert error.idempotency_key == "partial" and error.status == 503
            assert str(error) == "Webhook enqueue failed for 1 target"
        else: raise AssertionError("Partial publication reported success")
        assert (await publisher.queue.status(user_id))["pending"] == 1
        assert (await publisher.queue.status(admin_id))["pending"] == 0
        publisher.queue.enqueue = enqueue
        assert await publisher.emit(scope, "changed", data, idempotency_key="partial") == "partial"
        assert (await publisher.queue.status(user_id))["pending"] == 1
        assert (await publisher.queue.status(admin_id))["pending"] == 1

        async def offline(*args): raise TimeoutError
        publisher._check = offline
        publisher._grants.clear()
        publisher.queue.enqueue = unavailable
        try: await publisher.emit(scope, "changed", data, idempotency_key="both")
        except WebhookError as error:
            assert str(error) == "Webhook enqueue failed for 2 targets"
        else: raise AssertionError("Owner lookup error was lost")
        publisher._check = allowed

        attempted = []
        async def cancel(target, *args):
            attempted.append(target["id"])
            raise asyncio.CancelledError
        publisher.queue.enqueue = cancel
        try: await publisher.emit(scope, "changed", data, idempotency_key="stopped")
        except WebhookCancelled as error: assert error.idempotency_key == "stopped"
        else: raise AssertionError("Cancellation lost")
        assert attempted == [admin_id]

        from unittest.mock import patch
        with patch.object(scope, "_current", side_effect=[scope._current(), ClientError(503, "retired")]):
            try: await publisher.emit(scope, "changed", data, idempotency_key="retired")
            except WebhookError as error:
                assert error.idempotency_key == "retired" and str(error) == "Webhook configuration unavailable"
            else: raise AssertionError("Stale publication accepted")
        assert attempted == [admin_id]
        await publisher.aclose()


async def buffered_permissions():
    from betterportal.authorization import AuthorizedCaller
    from betterportal.finite import FiniteHandler
    from betterportal.handler import RequestContext
    from betterportal.streaming import StreamHandler, Summary

    schema = av.object_({"name": av.string(), "detail": permission("private", av.string())})

    async def produce(context):
        yield {"name": "item", "detail": "a"}
        yield Summary({"name": "summary", "detail": "b"})

    stream = StreamHandler(schema, produce, schema)
    finite = FiniteHandler(schema, produce, summary=schema)
    scope = ScopedConfig(fixture()["snapshot"]).by_id(TENANT, APP)
    limited = {"items": [{"name": "item"}], "summary": {"name": "summary"}}
    full = {"items": [{"name": "item", "detail": "a"}], "summary": {"name": "summary", "detail": "b"}}
    assert await stream.buffered(None) == limited
    for grants, expected in [(frozenset(), limited), (frozenset({"private"}), full)]:
        request = RequestContext(scope, AuthorizedCaller(), "GET", "/", permissions=grants)
        prepared = finite.prepare(request, {})
        assert await stream.buffered(prepared) == expected
        assert await finite.invoke(request, {}) == expected
        frames = [frame async for frame in stream.frames(prepared)]
        assert [frame["data"] for frame in frames[:-1]] == [*expected["items"], expected["summary"]]


async def cancelled_queue_write(source):
    import threading
    from unittest.mock import patch
    from betterportal import webhook_queue

    started, release = asyncio.Event(), threading.Event()
    loop = asyncio.get_running_loop()
    original = webhook_queue._change
    def blocked(*args):
        loop.call_soon_threadsafe(started.set)
        assert release.wait(5)
        return original(*args)

    with tempfile.TemporaryDirectory() as directory, patch.object(webhook_queue, "_change", blocked):
        service = Service(build_registry(source), source["declaration"], ScopedConfig(source["snapshot"]))
        clients = service.clients
        publisher = service._webhooks = Webhooks(service, None, {}, 10, directory=Path(directory))
        queue = publisher.queue
        scope = {"tenantId": TENANT, "appId": APP, "serviceId": TARGET, "eventId": "changed"}
        write = publisher._worker = asyncio.create_task(queue.enqueue({"id": TARGET}, scope, {}, "example"))
        closing = None
        try:
            await asyncio.wait_for(started.wait(), 2)
            closing = asyncio.create_task(service.aclose())
            await asyncio.wait_for(service._state.retired.wait(), 2)
            assert clients._closed and not closing.done()
            for _ in range(2):
                write.cancel()
                await asyncio.sleep(0)
                assert not write.done(), "Shutdown returned before the queue write finished"
        finally:
            release.set()
            if closing is not None: await closing
            else: await service.aclose()
        assert write.cancelled()
        assert (await queue.status(TARGET))["pending"] == 1


async def main():
    projected_defaults()
    await buffered_permissions()
    source = fixture()
    schema = av.object_({"name": av.string(), "detail": permission("private", av.string())})
    source["declaration"]["webhooks"] = [{"id": "changed", "title": "Changed", "payloadSchema": export(schema)}]
    source["snapshot"]["apps"][0]["auth"] = {
        "serviceId": SOURCE, "expectedIssuer": ISSUER, "expectedAudience": AUDIENCE,
        "jwksUri": "https://auth.test/.well-known/jwks.json",
        "roles": [{"id": "reader", "title": "Reader",
                   "servicePermissions": [{"serviceId": TARGET, "permissions": ["webhook"]}]}]}
    admin = {"id": SOURCE, "tenantId": TENANT, "appId": APP, "serviceId": TARGET, "eventId": "changed",
             "url": "https://receiver.test/admin", "secret": "fixture", "createdAt": "2026-12-01T00:00:00Z",
             "permissions": ["private"]}
    user = {**admin, "id": BINDING, "url": "https://receiver.test/user", "ownerId": "recipient"}
    disabled = {**user, "id": APP, "enabled": False, "disabledReason": "app-disabled"}
    source["snapshot"]["webhookTargets"] = [admin, user, disabled]
    await cancelled_queue_write(source)
    with tempfile.TemporaryDirectory() as directory:
        async with Service(build_registry(source), source["declaration"], ScopedConfig(source["snapshot"]),
                           config_api=ConfigApi(issuer=ISSUER, jwks_uri="https://auth.test/jwks")) as service:
            assert service._webhooks._worker and not service._webhooks._worker.done()
            await service._webhooks.aclose()
            public = av.import_schema(service.manifest["webhooks"][0]["payloadSchema"])
            assert public.parse({"name": "a"}) == {"name": "a"}
            requests, granted = [], ["webhook", "private"]
            now = 1000000000
            async def transport(url, headers, body):
                assert "authorization" not in headers and "x-bp-webhook-envelope-signature" in headers
                requests.append((url, json.loads(body)))
                return 503 if len(requests) < 3 else 202
            async def check(*args): return {"active": True, "permissions": granted, "maxAge": 0}
            def worker():
                publisher = Webhooks(service, "https://cp.test", {}, 2, directory=Path(directory))
                publisher.queue.now = lambda: now
                publisher._transport, publisher._check = transport, check
                return publisher
            publisher = service._webhooks = worker()
            scope = service.clients.scope(TENANT, APP)
            data = {"name": "a", "detail": "protected"}
            await independent_recipients(service, scope, data, admin["id"], user["id"])
            from betterportal.handler import HandlerContext, RequestContext
            from betterportal.authorization import AuthorizedCaller
            from betterportal.sse import EventScope, LocalEvents, SseRoute
            bus = LocalEvents()
            route = SseRoute("changes", schema, schema, lambda value, _: value, transport=bus)
            for perms, expected in [(frozenset(), {"name": "a"}), (frozenset({"private"}), data)]:
                request = RequestContext(scope._current()[1], AuthorizedCaller(), "GET", "/changes", permissions=perms)
                context = HandlerContext(request, {}, {}, {}, {})
                async with route.subscribe(EventScope(TENANT, APP), context) as events:
                    for _ in range(2):
                        await route.publish(EventScope(TENANT, APP), data)
                        assert await anext(events) == expected
            await bus.aclose()
            for event, body, key in [("unknown", data, "event"), ("changed", {"name": "a"}, "event"), ("changed", data, "bad key")]:
                try: await scope.webhook(event, body, idempotency_key=key)
                except (ValueError, av.ValidationError): pass
                else: raise AssertionError("Invalid event accepted")
            assert await scope.webhook("changed", data, idempotency_key="event") == "event"
            await scope.webhook("changed", data, idempotency_key="event")
            await asyncio.gather(publisher.queue.drain(), worker().queue.drain())
            assert len(requests) == 2 and all(msg["payload"] == data for _, msg in requests)
            granted.remove("private")
            await publisher.aclose()
            publisher = service._webhooks = worker()
            await publisher.queue.drain()
            assert len(requests) == 2
            now += 60
            await publisher.queue.drain()
            assert len(requests) == 4 and len({msg["id"] for _, msg in requests}) == 2
            assert dict(requests[2:])[user["url"]]["payload"] == {"name": "a"}
            assert dict(requests[2:])[admin["url"]]["payload"] == data
            status = await publisher.queue.status(user["id"])
            assert status["pending"] == 0 and "protected" not in str(status)
            assert [entry["state"] for entry in status["history"]] == ["delivered", "retrying"]
            for keys in [next(iter(service._state.keys.values())), service._config_api._keys]:
                await keys._client.aclose()
                keys._client = httpx.AsyncClient(transport=httpx.MockTransport(lambda request:
                    httpx.Response(200, json={"keys": [KEY.public_jwk()]})))
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=create_app(service)), base_url="https://service.test") as client:
                path = "/.well-known/bp/webhooks/targets/" + BINDING + "/deliveries?appId=" + APP
                assert (await client.get(path)).status_code == 401
                revoked = sign_token(KEY, {**fixtures()["access"], "sub": "recipient", "roles": []}, TokenPurpose.ACCESS)
                for operation in ("status", "deliveries", "test"):
                    request = client.post if operation == "test" else client.get
                    denied = await request(path.replace("deliveries", operation), headers={"authorization": "Bearer " + revoked})
                    assert denied.status_code == 403
                token = sign_token(KEY, {**fixtures()["access"], "sub": "recipient"}, TokenPurpose.ACCESS)
                for target in (user, disabled):
                    endpoint = path.replace("deliveries", "status").replace(BINDING, target["id"])
                    view = await client.get(endpoint, headers={"authorization": "Bearer " + token})
                    assert view.status_code == 200 and view.json()["enabled"] == target.get("enabled", True)
                    assert view.json().get("disabledReason") == target.get("disabledReason")
                    assert view.json()["pending"] == 0 and "secret" not in view.json()
                result = await client.get(path, headers={"authorization": "Bearer " + token})
                assert result.status_code == 200 and result.json() == status["history"], result
                wrong = sign_token(KEY, fixtures()["access"], TokenPurpose.ACCESS)
                assert (await client.get(path, headers={"authorization": "Bearer " + wrong})).status_code == 404
                for binding, expected in [(BINDING, 200), (TARGET, 403)]:
                    ticket = sign_token(KEY, {**fixtures()["config-ticket"], "actions": ["webhook.read"],
                                              "bindingId": binding}, TokenPurpose.CONFIG_TICKET)
                    assert (await client.get(path, headers={"x-bp-webhook-ticket": ticket})).status_code == expected
            async def enrich(tenant, app, owner, permissions, value):
                if not owner: return None
                if "private" in permissions: value["name"] = value["detail"]
                return value
            service.webhook_handlers["changed"] = enrich
            granted.append("private")
            await scope.webhook("changed", data, idempotency_key="derived")
            granted.remove("private")
            await publisher.queue.drain()
            assert len(requests) == 4 and (await publisher.queue.status(user["id"]))["lastAttempt"]["state"] == "cancelled"
            await scope.webhook("changed", data, idempotency_key="old-schema")
            prior = publisher._policies["changed"]
            publisher._policies["changed"] = "changed"
            await publisher.queue.drain()
            publisher._policies["changed"] = prior
            assert len(requests) == 4 and (await publisher.queue.status(user["id"]))["lastAttempt"]["state"] == "cancelled"
            calls = []
            async def cached_check(*args):
                calls.append(args[-1])
                return {"active": True, "permissions": granted, "maxAge": 1800}
            publisher._check = cached_check
            granted.append("private")
            await scope.webhook("changed", data, idempotency_key="cached-before-config-change")
            assert "private" in await publisher._permissions(*scope._current(), service._state.config["webhookTargets"][1])
            assert calls == ["recipient"]
            granted.remove("private")
            await service.apply_snapshot(source["snapshot"])
            await publisher.queue.drain()
            assert calls == ["recipient", "recipient"] and len(requests) == 4
            assert (await publisher.queue.status(user["id"]))["lastAttempt"]["state"] == "cancelled"
            service.webhook_handlers.clear()
            await scope.webhook("changed", data, idempotency_key="second")
            source["snapshot"]["apps"][0]["userWebhooksEnabled"] = False
            await service.apply_snapshot(source["snapshot"])
            await publisher.queue.drain()
            assert len(requests) == 5 and requests[-1][0] == admin["url"]
            await retry_limits(service, publisher, admin, user, data, now)
            await publisher.aclose()
            try: await scope.webhook("changed", data)
            except ClientError as error: assert error.status == 503
            else: raise AssertionError("Closed publisher accepted")
    from betterportal.storage import FileStateStore
    with tempfile.TemporaryDirectory() as directory:
        async with Service(build_registry(source), source["declaration"], ScopedConfig(source["snapshot"]),
                           state_store=FileStateStore(Path(directory) / "snapshot.json")) as service:
            runtime = service._webhooks
            delivered = asyncio.Event()
            async def accept(*args):
                delivered.set()
                return 202
            runtime._transport = accept
            runtime.queue.directory.mkdir(parents=True, exist_ok=True)
            for index, content in enumerate(("{}", "not JSON", "[]")):
                (runtime.queue.directory / f"malformed-{index}.json").write_text(content)
            await service.clients.scope(TENANT, APP).webhook("changed", data)
            await asyncio.wait_for(delivered.wait(), 2)
            assert not runtime._worker.done()
        assert runtime._worker.done()
    for url in ("http://example.test", "https://127.0.0.1", "https://[::1]"):
        try: await _transport(url, {}, b"{}")
        except ValueError: pass
        else: raise AssertionError("Private or plaintext destination accepted")
    from betterportal.sync import ControlPlaneSync
    source["snapshot"]["apps"][0]["userWebhooksEnabled"] = True
    async with Service(build_registry(source), source['declaration'], managed=True) as service:
        await service.apply_snapshot(source['snapshot'], manifest_submitted=True)
        captured = service._state
        sync = ControlPlaneSync(service, 'https://cp.test', 'test-only')
        await sync._client.aclose()
        wire = 'event: config\ndata: ' + json.dumps(service.snapshot()) + '\n\n'
        sync._client = httpx.AsyncClient(transport=httpx.MockTransport(lambda request: httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=wire)))
        try:
            await sync._stream()
            assert service._state is captured and not captured.retired.is_set()
            assert sync.status['updates'] == 1 and not sync._webhooks._worker.done()
            await sync._client.aclose()
            sync._webhooks._last_sync -= 121
            assert not sync._webhooks.fresh()
            snapshot = service.snapshot()
            sync._client = httpx.AsyncClient(transport=httpx.MockTransport(lambda request: httpx.Response(200, json=snapshot)))
            async def long_check(*args): return {"active": True, "permissions": ["webhook", "private"], "maxAge": 86400}
            sync._webhooks._check = long_check
            async def cached_expiry():
                current = service._state
                allowed = await sync._webhooks._permissions(current, current.snapshot.by_id(TENANT, APP), current.config["webhookTargets"][1])
                assert allowed == {"private"}
                expiry, retired, _ = sync._webhooks._grants[(TENANT, APP, TARGET, "recipient")]
                assert retired is current.retired and 0 < expiry - time.monotonic() <= 1800
                return expiry
            expiry = await cached_expiry()
            for _ in range(2):
                await sync._poll()
                assert sync._webhooks.fresh() and service._state is captured and not captured.retired.is_set()
                assert await cached_expiry() == expiry
            snapshot["tenants"][0]["title"] = "Updated tenant"
            await sync._poll()
            assert captured.retired.is_set() and service.snapshot()["tenants"][0]["title"] == "Updated tenant"
            await cached_expiry()
            changed = service._state
            service._suspend_sync()
            await sync._poll()
            assert service.ready and changed.retired.is_set()
        finally: await sync.aclose()
        assert sync._webhooks._worker.done()
    print('Python webhooks: declaration/schema, scoped service queues, idempotency, permissions, retry and shutdown passed')

asyncio.run(main())
