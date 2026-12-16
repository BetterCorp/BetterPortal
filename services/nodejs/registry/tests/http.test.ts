import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BpSchemaOutputSchema } from "@betterportal/framework";
import { Plugin } from "../src/plugins/service-betterportal-registry/index.js";
import { ContractRegistryStore } from "../src/plugins/service-betterportal-registry/store.js";

for (const [label, chunks, status, message] of [
  ["invalid JSON", ["{"], 400, "Invalid contract."],
  ["invalid schema at the byte limit", ["{}"], 400, "Invalid contract."],
  ["oversized body", ["{}", " "], 413, "request_too_large"]
] as const) {
  test(`registry publish returns a fixed response for ${label}`, async () => {
    const plugin = Object.create(Plugin.prototype);
    Object.defineProperty(plugin, "config", { value: {
      maxBodyBytes: 2,
      publishers: { example: { token: "fixture" } }
    } });
    const request = {
      method: "POST",
      url: "/v1/packages/example/service",
      headers: { authorization: "Bearer fixture" },
      async *[Symbol.asyncIterator]() { yield* chunks; }
    };
    let code = 0;
    let payload = "";
    await plugin.handle(request, {
      writeHead(value: number) { code = value; },
      end(body: string) { payload = body; }
    });
    assert.equal(code, status);
    assert.deepEqual(JSON.parse(payload), { error: "invalid_contract", message });
  });
}

test("registry rejects unauthorized publishers before reading their body and honors ETags", async () => {
  const plugin = Object.create(Plugin.prototype) as any;
  Object.defineProperty(plugin, "config", { value: { publishers: { example: { token: "publisher-secret", pluginIdPrefixes: ["org.example."] } } } });
  plugin.body = () => { throw new Error("Body must not be read"); };
  let status = 0;
  let payload: string | undefined;
  let headers: Record<string, string> = {};
  const reply = { writeHead(code: number, values: Record<string, string>) { status = code; headers = values; }, end(body?: string) { payload = body; } };
  await plugin.handle({ method: "POST", url: "/v1/packages/example/service", headers: {} }, reply);
  assert.equal(status, 403);
  plugin.store = { get: () => ({ digest: "digest", registryRef: "example/service", contract: {} }) };
  await plugin.handle({ method: "GET", url: "/v1/packages/example/service/latest/schema.json", headers: { "if-none-match": '"other", W/"digest"' } }, reply);
  assert.equal(status, 304);
  assert.equal(payload, undefined);
  assert.equal(headers.ETag, '"digest"');
  assert.equal(headers["BP-Registry-Ref"], "example/service");
  assert.equal(headers["cache-control"], "public, no-cache");
  plugin.body = async () => ({
    manifest: { protocolVersion: 2, pluginId: "org.other.service", title: "Test", description: "Test", version: "1.0.0", category: "service", deploymentModes: ["self-hosted"], views: [] },
    routes: []
  });
  plugin.store.publish = () => { assert.fail("Wrong-prefix contract must not be published"); };
  await plugin.handle({ method: "POST", url: "/v1/packages/example/service", headers: { authorization: "Bearer publisher-secret" } }, reply);
  assert.equal(status, 403);
  assert.match(payload!, /Publisher cannot publish/);
});

test("encoded version traversal cannot disclose a neighboring registry JSON file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bp-registry-http-traversal-"));
  try {
    const store = new ContractRegistryStore(dir);
    store.publish("betterportal/test", BpSchemaOutputSchema.parse({
      manifest: { protocolVersion: 2, pluginId: "org.betterportal.test", title: "Test", description: "Test", version: "1.0.0", category: "service", deploymentModes: ["self-hosted"], views: [] },
      routes: []
    }));
    const secret = "private-contract-canary";
    writeFileSync(join(dir, "private.json"), JSON.stringify({ digest: "private", registryRef: "private", contract: { secret } }));
    const plugin = Object.create(Plugin.prototype) as any;
    plugin.store = store;
    let status = 0;
    let payload = "";
    const reply = { writeHead(code: number) { status = code; }, end(body?: string) { payload = body ?? ""; } };
    for (const route of [
      "/v1/packages/betterportal/test/..%2F..%2F..%2Fprivate/schema.json",
      "/v1/plugin-ids/org.betterportal.test/..%2F..%2F..%2Fprivate/schema.json"
    ]) {
      await plugin.handle({ method: "GET", url: route, headers: {} }, reply);
      assert.equal(status, 404, route);
      assert.doesNotMatch(payload, /private-contract-canary/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("public registry failures do not expose internal file paths", async () => {
  const plugin = Object.create(Plugin.prototype) as any;
  plugin.store = { get: () => { throw new Error("/mnt/private/registry/index.json"); } };
  let status = 0;
  let payload = "";
  const reply = { writeHead(code: number) { status = code; }, end(body?: string) { payload = body ?? ""; } };
  await plugin.handle({ method: "GET", url: "/v1/packages/example/service/latest/schema.json", headers: {} }, reply);
  assert.equal(status, 500);
  assert.deepEqual(JSON.parse(payload), { error: "internal_error" });
});
