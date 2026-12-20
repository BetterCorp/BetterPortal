"""Webhook endpoints exposed by the originating ASGI service."""
from __future__ import annotations

import re
import httpx
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from .authorization import AuthContext, _bearer, authorize_user
from .cors import Cors, CorsDenied
from .keys import secure_endpoint
from .permissions import grants
from .security import TokenError, uuid7
from .service import RequestError


def register(service, routes, paths, read_headers, read_body):
    base = "/.well-known/bp/webhooks/"
    def route(suffix, methods, operation):
        async def handler(request):
            output = {"cache-control": "no-store", "vary": "Origin"}
            def error(status): return JSONResponse({"error": "Webhook unavailable"}, status, headers=output)
            try:
                publisher, state = service._webhooks, service._state
                if not state or not publisher or not publisher.fresh(): return error(503)
                headers, query = read_headers(request), request.query_params
                identifier = request.path_params.get("targetId")
                if identifier and not re.fullmatch(r"[a-f0-9-]{36}", identifier): return error(404)
                target = next((item for item in state.config.get("webhookTargets", []) if item["id"] == identifier), None)
                ticket = headers.get("x-bp-webhook-ticket")
                diagnostics = operation in ("status", "deliveries", "test")
                if ticket or request.method == "OPTIONS" and "x-bp-webhook-ticket" in headers.get("access-control-request-headers", "").lower():
                    if not diagnostics or not target: return error(404)
                    preflight = request.method == "OPTIONS"
                    output.update(service.config_headers(headers, preflight=preflight))
                    if preflight: return Response(status_code=204, headers=output)
                    action = "webhook.test" if operation == "test" else "webhook.read"
                    claims = await service._config_api.authorize(target["serviceId"], {"authorization": "Bearer " + ticket}, action)
                    if claims["tenantId"] != target["tenantId"] or claims.get("bindingId") != identifier: return error(403)
                else:
                    app_id = query.get("appId") or headers.get("x-bp-app-id")
                    app = next((app for app in state.config["apps"] if app["id"] == app_id), None)
                    if not app or not app.get("auth"): return error(404)
                    context = state.snapshot.by_id(app["tenantId"], app_id)
                    if not context or service._tenant_lock and service._tenant_lock != context.tenant_id: return error(404)
                    cors = Cors(context.origin_policy, methods)
                    if request.method == "OPTIONS":
                        output.update(cors.preflight(headers.get("origin"), headers.get("access-control-request-method"),
                                                     headers.get("access-control-request-headers")))
                        return Response(status_code=204, headers=output)
                    output.update(cors.headers(headers.get("origin")))
                    identity = state.config.get("serviceIdentity", {}).get("id")
                    candidates = [s["id"] for s in context.tenant["services"] if s.get("enabled", True) and identity
                                  and (identity == s["id"] or identity == s.get("sharedServiceId"))]
                    source = query.get("serviceId") or (candidates[0] if len(candidates) == 1 else None)
                    if not source or source not in candidates: return error(404)
                    token = _bearer(headers.get("authorization"))
                    if not token or "x-bp-service-authorization" in headers: return error(401)
                    policy = app["auth"]
                    keys = state.keys[(policy["expectedIssuer"], secure_endpoint(policy["jwksUri"], allow_query=True))]
                    user = await authorize_user(token, {"required": True}, AuthContext(context.tenant_id, app_id, policy, keys.resolve))
                    if state.retired.is_set() or not publisher.fresh(): return error(503)
                    if not diagnostics:
                        if not publisher.origin: return error(503)
                        endpoint = publisher.origin + "/.well-known/bp/manage/webhooks/" + operation
                        if identifier: endpoint += "/" + identifier
                        body = await read_body(request, 65536) if request.method in ("POST", "PATCH") else None
                        async with httpx.AsyncClient(follow_redirects=False, trust_env=False, timeout=10) as client:
                            upstream = await client.request(request.method, endpoint, content=body,
                                headers={"authorization": "Bearer " + token, "content-type": "application/json"},
                                params={"appId": app_id, "serviceId": source})
                            return Response(upstream.content, status_code=upstream.status_code, media_type="application/json", headers=output)
                    if "webhook" not in grants(app, user["roles"], source): return error(403)
                    if not target or target.get("ownerAuthServiceId", policy["serviceId"]) != policy["serviceId"] or target.get("ownerId") != user["sub"] or target.get("appId") != app_id or target["serviceId"] != source or target["tenantId"] != context.tenant_id:
                        return error(404)
                if state.retired.is_set() or not publisher.fresh(): return error(503)
                if operation == "test":
                    if not target.get("enabled"): return error(403)
                    if target.get("appId"):
                        context = state.snapshot.by_id(target["tenantId"], target["appId"])
                        if not context or await publisher._permissions(state, context, target) is None: return error(403)
                    elif target.get("ownerId") or not any(t["id"] == target["tenantId"] and t["active"] and t.get("webhooksEnabled", True)
                                                          for t in state.config["tenants"]): return error(403)
                    if state.retired.is_set() or not publisher.fresh(): return error(503)
                    scope = {k: target[k] for k in ("tenantId", "appId", "serviceId", "eventId") if k in target}
                    status = await publisher.deliver(target, uuid7(), scope, {"test": True})
                    ok = 200 <= status < 300
                    return JSONResponse({"ok": ok, "status": status}, 202 if ok else 502, headers=output)
                result = await publisher.queue.status(identifier)
                history = result.pop("history")
                if operation == "deliveries":
                    result = history[:max(0, int(query.get("limit", 50)))]
                else:
                    result["enabled"] = target["enabled"]
                    if "disabledReason" in target: result["disabledReason"] = target["disabledReason"]
                return JSONResponse(result, headers=output)
            except RequestError as exc: return error(exc.status)
            except CorsDenied: return error(403)
            except TokenError: return error(401)
            except ValueError: return error(400)
            except Exception: return error(503)
        paths.append(base + suffix)
        routes.append(Route(paths[-1], handler, methods=[*methods, "OPTIONS"]))
    route("events", ["GET"], "events")
    route("targets", ["GET", "POST"], "targets")
    route("targets/{targetId}", ["PATCH", "DELETE"], "targets")
    for item in ("status", "deliveries", "test"):
        route("targets/{targetId}/" + item, ["POST" if item == "test" else "GET"], item)
