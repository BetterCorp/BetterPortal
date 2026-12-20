import assert from "node:assert/strict";
import test from "node:test";
import {
  createBetterPortalApp, type ScopedServiceConfig, type ServiceWebhooks, type WebhookTarget, type JwtClaims
} from "@betterportal/framework";
import { registerServiceWebhooks } from "../src/webhookRoutes.js";

test("service verifies scope, limits registration forwarding and restricts local diagnostics to the owner", async t => {
  const app = createBetterPortalApp();
  const target = { id: "target", enabled: true, ownerId: "owner", serviceId: "publisher", tenantId: "tenant", appId: "app" } as WebhookTarget;
  const config = {
    tenants: [{ id: "tenant", active: true, services: [{ id: "publisher" }] }],
    apps: [{ id: "app", tenantId: "tenant", auth: { serviceId: "auth", roles: [{ id: "reader", servicePermissions: [{ serviceId: "publisher", permissions: ["webhook"] }] }] } }], serviceIdentity: { id: "publisher" }
  } as unknown as ScopedServiceConfig;
  let sub = "owner";
  let roles = ["reader"];
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    calls++;
    assert.equal(url.href, "https://manager.test/.well-known/bp/manage/webhooks/targets?appId=app&serviceId=publisher");
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer example");
    assert.deepEqual(JSON.parse(String(init.body)), { eventId: "demo" });
    return Response.json({ id: "target" }, { status: 201 });
  });
  registerServiceWebhooks(app, {
    runtime: { delivery: { status: async () => ({ pending: 2 }) } } as unknown as ServiceWebhooks,
    config: () => config, authority: () => ({}), origin: () => "https://manager.test",
    fresh: () => true, allowed: async () => true, target: () => target,
    verifier: () => ({ verify: async () => ({ sub, roles, tenantId: "tenant", appId: "app", tokenType: "access" }) as JwtClaims })
  });
  const request = (path: string, method = "GET", headers: Record<string, string> = { authorization: "Bearer example" }) =>
    app.fetch(new Request("https://publisher.test/.well-known/bp/webhooks/targets" + path + "?appId=app", {
      method, headers: { ...headers, "content-type": "application/json" }, body: method === "POST" ? JSON.stringify({ eventId: "demo" }) : undefined
    }));
  assert.equal((await request("", "GET", {})).status, 401);
  assert.equal((await request("", "POST")).status, 201);
  assert.deepEqual(await (await request("/target/status")).json(), { pending: 2, enabled: true, disabledReason: null });
  target.enabled = false;
  target.disabledReason = "app_disabled";
  assert.deepEqual(await (await request("/target/status")).json(), { pending: 2, enabled: false, disabledReason: "app_disabled" });
  roles = [];
  assert.equal((await request("/target/deliveries")).status, 403);
  roles = ["reader"];
  target.ownerAuthServiceId = "previous";
  assert.equal((await request("/target/status")).status, 404);
  target.ownerAuthServiceId = "auth";
  sub = "someone-else";
  assert.equal((await request("/target/status")).status, 404);
  assert.equal((await request("/target/status", "GET", { "x-bp-webhook-ticket": "invalid" })).status, 403);
  delete config.apps[0].auth!.serviceId;
  assert.equal((await request("")).status, 404);
  assert.equal(calls, 1);
});
