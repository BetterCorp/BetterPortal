import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScopedServiceConfig } from "@betterportal/framework";
import { ScopedConfigCache } from "../src/scopedConfigCache.js";

test("service state keeps only the routing index warm and groups registrations by scope and event", t => {
  const root = mkdtempSync(join(tmpdir(), "bp-sections-"));
  const filePath = join(root, "scoped.json");
  let time = 0;
  const cache = new ScopedConfigCache({ filePath, now: () => time, idleMs: 300_000 });
  t.after(() => { cache.clear(); rmSync(root, { force: true, recursive: true }); });
  const input = {
    managementOrigins: [], tenants: [{ id: "a", active: true, services: [] }],
    apps: Array.from({ length: 500 }, (_, id) => ({
      id: String(id), tenantId: "a", hostnames: [id + ".test"], auth: { serviceId: "auth-" + id, roles: [] }
    })),
    webhookTargets: [
      { id: "global", eventId: "x", tenantId: "a", url: "https://receiver.test" },
      { id: "specific", eventId: "x", tenantId: "a", appId: "1", secret: "placeholder" },
      { id: "other", eventId: "x", tenantId: "b" },
      { id: "unrelated", eventId: "y", tenantId: "a" }
    ]
  } as unknown as ScopedServiceConfig;
  writeFileSync(filePath, JSON.stringify(input));
  assert.equal(cache.read()?.apps.length, 500);
  cache.write(input);
  const index = readFileSync(filePath, "utf8");
  assert.doesNotMatch(index, /receiver\.test|placeholder|auth-498/);
  const state = cache.read()!;
  assert.equal(state.apps.find(row => row.hostnames.includes("45.test"))?.id, "45");
  assert.equal(cache.residentBytes, 0);
  assert.equal(state.apps[45].auth?.serviceId, "auth-45");
  assert.ok(cache.residentBytes < 128);
  assert.deepEqual(cache.forEvent("a", "1", "x").map(row => row.id), ["global", "specific"]);
  assert.deepEqual(cache.forEvent("a", "2", "x").map(row => row.id), ["global"]);
  time = 300_001;
  assert.equal(cache.residentBytes, 0);
  assert.equal(cache.target("specific")?.appId, "1");
  cache.write({ ...input, webhookTargets: [] });
  assert.equal(cache.target("specific"), undefined);
  assert.deepEqual(cache.forEvent("a", "1", "x"), []);
});

test("partial restores fail closed and the next sync repairs damaged sections", t => {
  const root = mkdtempSync(join(tmpdir(), "bp-recovery-"));
  const filePath = join(root, "scoped.json");
  let failures = 0;
  const cache = new ScopedConfigCache({ filePath, onDamage: () => failures++ });
  t.after(() => { cache.clear(); rmSync(root, { force: true, recursive: true }); });
  const input = { tenants: [], apps: [{ id: "app", auth: { serviceId: "auth" } }] } as unknown as ScopedServiceConfig;
  const live = cache.write(input);
  const { hash } = JSON.parse(readFileSync(filePath, "utf8")).apps[0];
  const section = join(filePath + ".sections", hash.slice(0, 2), hash + ".json");
  writeFileSync(section, "{}");
  assert.equal(cache.read(), null);
  assert.throws(() => live.apps[0].auth, /unavailable/);
  assert.equal(failures, 1);
  rmSync(section);
  assert.equal(cache.read(), null);
  assert.equal(cache.write(input).apps[0].auth?.serviceId, "auth");
});
