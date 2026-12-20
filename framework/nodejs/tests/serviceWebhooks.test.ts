import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as av from "anyvali";
import { ServiceWebhooks, permission, toJsonSchemaDocument, type ScopedServiceConfig, type WebhookTarget } from "../src/index.js";

test("each subscriber is scoped independently and queued data only loses permissions on retry", async t => {
  const directory = mkdtempSync(join(tmpdir(), "bp-publisher-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const common = { serviceId: "service", tenantId: "tenant", eventId: "client.changed", secret: "fixture",
    maxAttempts: 10, createdAt: new Date().toISOString(), enabled: true, revision: "v1" };
  const targets: WebhookTarget[] = [
    { ...common, id: "a", url: "https://a.test", ownerId: "a", appId: "app", permissions: [] },
    { ...common, id: "b", url: "https://b.test", ownerId: "b", appId: "app", permissions: ["finance"] },
    { ...common, id: "admin", url: "https://admin.test", permissions: ["finance"] },
    { ...common, id: "derived", url: "https://derived.test", ownerId: "derived", appId: "app", permissions: ["finance"] },
    { ...common, id: "skip", url: "https://skip.test", ownerId: "skip", appId: "app" }
  ];
  const payloadSchema = toJsonSchemaDocument(av.object({ name: av.string(), balance: permission("finance", av.int()) }));
  const app = { id: "app", tenantId: "tenant", userWebhooksEnabled: true, auth: { serviceId: "sso" } };
  const tenant = { id: "tenant", active: true, webhooksEnabled: true };
  const config = { tenants: [tenant], apps: [app] } as unknown as ScopedServiceConfig;
  let time = Date.now();
  let grants = ["webhook", "finance"];
  const sent = new Map<string, unknown[]>();
  const service = new ServiceWebhooks({
    directory, now: () => time, current: () => config, fresh: () => true,
    events: [{ id: common.eventId, title: "Test", payloadSchema,
      prepare: async (who, value) => who.userId === "skip" ? undefined
        : who.userId === "derived" && who.can("finance") ? { name: "Restricted", balance: 123 } : value }],
    forEvent: () => targets, target: id => targets.find(item => item.id === id),
    check: async () => ({ active: true, permissions: grants }),
    transport: async (url, init) => {
      const deliveries = sent.get(url) ?? [];
      deliveries.push(JSON.parse(String(init.body)).payload);
      sent.set(url, deliveries);
      return new Response(null, { status: deliveries.length === 1 ? 503 : 202 });
    }
  });
  const scope = { tenantId: "tenant", appId: "app" };
  const client = { name: "Test", balance: 123 };
  await assert.rejects(service.emit(common.eventId, { name: "Missing" }, scope));
  assert.equal((await service.emit(common.eventId, client, scope)).length, 4);
  await service.delivery.drain();
  grants = ["webhook"];
  time += 60_001;
  await service.delivery.drain();
  assert.deepEqual(sent.get("https://a.test"), [{ name: "Test" }, { name: "Test" }]);
  assert.deepEqual(sent.get("https://b.test"), [client, { name: "Test" }]);
  assert.deepEqual(sent.get("https://admin.test"), [client, client]);
  assert.equal(sent.has("https://skip.test"), false);
  assert.deepEqual(sent.get("https://derived.test"), [{ name: "Restricted", balance: 123 }]);
  app.userWebhooksEnabled = false;
  assert.equal((await service.emit(common.eventId, client, scope)).length, 1);
  tenant.webhooksEnabled = false;
  assert.equal((await service.emit(common.eventId, client, scope)).length, 0);
});
