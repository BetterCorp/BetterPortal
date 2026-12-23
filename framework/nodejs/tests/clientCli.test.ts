import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stripTypeScriptTypes } from "node:module";
import { BpSchemaOutputSchema, type BpSchemaOutput } from "../src/contracts/manifest.js";
import { PluginIdSchema } from "../src/contracts/common.js";
import { emitTypeScriptClient, installClient, syncClients } from "../src/cli/client.js";
import { parseDependencySelector, readLock, readProjectConfig } from "../src/cli/project.js";
import { contractDigest } from "../src/runtime/contract.js";

function contract(responseField = "message"): BpSchemaOutput {
  return BpSchemaOutputSchema.parse({
    manifest: {
      protocolVersion: 2,
      pluginId: "org.betterportal.config",
      title: "Config",
      description: "Config service",
      version: "1.2.3",
      category: "service",
      deploymentModes: ["self-hosted"],
      views: [{
        viewId: "config.index",
        title: "Config",
        description: "Read config",
        path: "/",
        paramsSchema: {},
        operations: [{
          operationId: "config.read",
          method: "GET",
          title: "Read config",
          description: "Read config",
          querySchema: {},
          headersSchema: {},
          bodySchema: {},
          jsonResponseSchema: {
            root: { kind: "object", properties: { [responseField]: { kind: "string" } }, required: [responseField] }
          },
          metadataResponseSchema: {},
          html: { renderers: {} },
          auth: { required: false, permissions: [] },
          demoScenarios: [],
          cacheHints: { ttlSeconds: 0, varyBy: [] }
        }]
      }]
    },
    routes: [{ viewId: "config.index", path: "/", operations: [{ operationId: "config.read", method: "GET" }], paramNames: [], renderers: [], hasFragments: false, fragments: [], components: [] }]
  });
}

test("dependency selectors accept plugin IDs, registry refs, and defaulted short names", () => {
  assert.equal(parseDependencySelector("org.betterportal.config").pluginId, "org.betterportal.config");
  assert.equal(parseDependencySelector("betterportal/config@1.2.3").registryRef, "betterportal/config");
  assert.equal(parseDependencySelector("config", "betterportal").registryRef, "betterportal/config");
});

test("project and lock files enforce their canonical contracts before use", () => {
  const root = mkdtempSync(join(tmpdir(), "bp-client-files-"));
  try {
    writeFileSync(join(root, "betterportal.json"), JSON.stringify({ dependencies: { config: 42 } }));
    assert.throws(() => readProjectConfig(root));
    writeFileSync(join(root, "betterportal.lock.json"), JSON.stringify({ dependencies: { config: {
      registryRef: "betterportal/config", pluginId: "org.betterportal.config", version: "invalid-version", digest: `sha256:${"a".repeat(64)}`
    } } }));
    assert.throws(() => readLock(root));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("plugin IDs use reverse-domain identity", () => {
  assert.equal(PluginIdSchema.parse("org.betterportal.config"), "org.betterportal.config");
  assert.throws(() => PluginIdSchema.parse("service.config"));
  assert.throws(() => PluginIdSchema.parse("org.betterportal.bad-"));
});

test("client install prefers an explicit local contract and syncs changed types", async () => {
  const root = mkdtempSync(join(tmpdir(), "bp-client-"));
  const consumer = join(root, "consumer");
  const producer = join(root, "external", "producer");
  const previousCwd = process.cwd();
  try {
    mkdirSync(join(producer, "lib", "bp-contracts"), { recursive: true });
    mkdirSync(consumer, { recursive: true });
    writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "consumer", version: "1.0.0" }));
    writeFileSync(join(consumer, "betterportal.json"), JSON.stringify({ defaultNamespace: "betterportal", dependencies: {} }));
    writeFileSync(join(producer, "betterportal.json"), JSON.stringify({ registryRef: "betterportal/config" }));
    const contractFile = join(producer, "lib", "bp-contracts", "org.betterportal.config.json");
    writeFileSync(contractFile, JSON.stringify(contract()));

    process.chdir(consumer);
    const installed = await installClient("config", { path: "../external/producer" });
    assert.equal(installed.pluginId, "org.betterportal.config");
    const clientFile = join(consumer, "src", ".bp-generated", "clients", "config.ts");
    assert.match(readFileSync(clientFile, "utf8"), /"message": string/);

    writeFileSync(contractFile, JSON.stringify(contract("updated")));
    await syncClients();
    assert.match(readFileSync(clientFile, "utf8"), /"updated": string/);
  } finally {
    process.chdir(previousCwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test("local discovery selects the requested version when identities match", async () => {
  const root = mkdtempSync(join(tmpdir(), "bp-client-version-"));
  const consumer = join(root, "consumer");
  const producer = join(root, "producer");
  const previousCwd = process.cwd();
  try {
    mkdirSync(join(producer, "lib", "bp-contracts"), { recursive: true });
    mkdirSync(consumer, { recursive: true });
    writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "consumer", version: "1.0.0" }));
    writeFileSync(join(consumer, "betterportal.json"), JSON.stringify({ defaultNamespace: "betterportal", dependencies: {} }));
    writeFileSync(join(producer, "betterportal.json"), JSON.stringify({ registryRef: "betterportal/config" }));
    const first = contract();
    first.manifest.version = "1.0.0";
    const second = contract();
    second.manifest.version = "2.0.0";
    writeFileSync(join(producer, "lib", "bp-contracts", "first.json"), JSON.stringify(first));
    writeFileSync(join(producer, "lib", "bp-contracts", "second.json"), JSON.stringify(second));

    process.chdir(consumer);
    const installed = await installClient("config@2.0.0", { path: "../producer" });
    assert.equal(installed.version, "2.0.0");
  } finally {
    process.chdir(previousCwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test("local discovery skips invalid unrelated project configurations", async () => {
  const root = mkdtempSync(join(tmpdir(), "bp-client-invalid-sibling-"));
  const consumer = join(root, "consumer");
  const invalid = join(root, "invalid");
  const producer = join(root, "producer");
  const previousCwd = process.cwd();
  try {
    mkdirSync(consumer, { recursive: true });
    mkdirSync(join(invalid, "lib", "bp-contracts"), { recursive: true });
    mkdirSync(join(producer, "lib", "bp-contracts"), { recursive: true });
    writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "consumer", version: "1.0.0" }));
    writeFileSync(join(consumer, "betterportal.json"), JSON.stringify({ dependencies: {} }));
    writeFileSync(join(invalid, "betterportal.json"), JSON.stringify({ dependencies: { broken: 42 } }));
    writeFileSync(join(invalid, "lib", "bp-contracts", "invalid.json"), JSON.stringify(contract()));
    writeFileSync(join(producer, "betterportal.json"), JSON.stringify({ registryRef: "betterportal/config" }));
    writeFileSync(join(producer, "lib", "bp-contracts", "config.json"), JSON.stringify(contract()));

    process.chdir(consumer);
    const installed = await installClient("config@1.2.3");
    assert.equal(installed.pluginId, "org.betterportal.config");
  } finally {
    process.chdir(previousCwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test("generated clients accept runtime S2S headers", () => {
  const output = emitTypeScriptClient("reports", contract());
  assert.ok(output.includes("// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial"));
  assert.match(output, /runtimeHeaders/);
  assert.match(output, /headers\?: Record<string, string>/);
});

test("generated clients enforce the configured service origin before resolving credentials", async () => {
  let credentials = 0;
  let requests = 0;
  for (const route of ["https://other.example/config", "//other.example/config", "/\\other.example/config"]) {
    const value = contract();
    value.manifest.views[0].path = route;
    const source = stripTypeScriptTypes(emitTypeScriptClient("config", value));
    const client = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
    await assert.rejects(client.configRead({
      baseUrl: "https://service.example",
      token: () => { credentials++; return "test-only"; },
      headers: () => { credentials++; return {}; },
      fetch: async () => { requests++; return Response.json({ message: "ok" }); }
    }), /configured service origin/);
  }
  assert.equal(credentials, 0);
  assert.equal(requests, 0);
});

test("generated clients keep same-origin requests and forbid redirects", async () => {
  const source = stripTypeScriptTypes(emitTypeScriptClient("config", contract()));
  const client = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
  let requests = 0;
  assert.deepEqual(await client.configRead({
    baseUrl: "https://service.example",
    fetch: async (url: URL, init: RequestInit) => {
      requests++;
      assert.equal(url.origin, "https://service.example");
      assert.equal(init.redirect, "error");
      return Response.json({ message: "ok" });
    }
  }), { message: "ok" });
  assert.equal(requests, 1);
});

test("generated clients keep GET and POST contracts separate for one view", () => {
  const value = contract();
  value.manifest.views[0].operations.push({
    operationId: "config.create",
    method: "POST",
    title: "Create config",
    description: "Create config",
    querySchema: {},
    headersSchema: {},
    bodySchema: { root: { kind: "object", properties: { name: { kind: "string" } }, required: ["name"] } },
    jsonResponseSchema: { root: { kind: "object", properties: { id: { kind: "string" } }, required: ["id"] } },
    metadataResponseSchema: {},
    renderable: true,
    html: { renderers: {} },
    auth: { required: false, permissions: [], callers: ["user"] },
    robots: [],
    dependencies: [],
    apiContracts: [],
    demoScenarios: [],
    cacheHints: { ttlSeconds: 0, varyBy: [] }
  });
  value.routes[0].operations.push({ operationId: "config.create", method: "POST" });
  const output = emitTypeScriptClient("config", value);
  assert.match(output, /export const configRead/);
  assert.match(output, /export const configCreate/);
  assert.match(output, /export type ConfigReadInput = never/);
  assert.match(output, /configRead = \(runtime: BPClientRuntime\) =>/);
  assert.match(output, /body: \{ "name": string \}/);
  assert.match(output, /configCreate = \(runtime: BPClientRuntime, input: ConfigCreateInput\) =>/);
  assert.doesNotMatch(output, /input as Parameters/);
  assert.match(output, /export type ConfigCreateResponse/);
});

test("generated clients preserve recursive JSON value contracts", () => {
  const value = contract();
  value.manifest.views[0].operations[0].jsonResponseSchema = {
    root: { kind: "record", valueSchema: { kind: "ref", ref: "#/definitions/BetterPortalJsonValue" } },
    definitions: {
      BetterPortalJsonValue: {
        kind: "union",
        variants: [
          { kind: "null" },
          { kind: "bool" },
          { kind: "string" },
          { kind: "number" },
          { kind: "array", items: { kind: "ref", ref: "#/definitions/BetterPortalJsonValue" } },
          { kind: "record", valueSchema: { kind: "ref", ref: "#/definitions/BetterPortalJsonValue" } }
        ]
      }
    }
  };

  const output = emitTypeScriptClient("config", value);
  assert.match(output, /export type JsonValue = string \| number/);
  assert.match(output, /export type ConfigReadResponse = Record<string, JsonValue>/);
});

test("generated clients retain canonical and legacy record value types", () => {
  for (const key of ["values", "valueSchema"]) {
    const value = contract();
    value.manifest.views[0].operations[0].jsonResponseSchema = { root: { kind: "record", [key]: { kind: "string" } } };
    assert.match(emitTypeScriptClient("config", value), /export type ConfigReadResponse = Record<string, string>/);
  }
});

test("generated clients require inferred path parameters", () => {
  const value = contract();
  value.manifest.views[0].path = "/config/:configId";
  value.routes[0].path = "/config/:configId";
  value.routes[0].paramNames = ["configId"];

  const output = emitTypeScriptClient("config", value);
  assert.match(output, /params: \{ "configId": string \}/);
  assert.match(output, /configRead = \(runtime: BPClientRuntime, input: ConfigReadInput\) =>/);
});

test("explicit registry installation and sync bypass adjacent local contracts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bp-client-registry-"));
  const consumer = join(root, "consumer");
  const producer = join(root, "producer");
  const previousCwd = process.cwd();
  let fetches = 0;
  try {
    mkdirSync(join(consumer, ".git"), { recursive: true });
    mkdirSync(producer);
    writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "consumer", version: "1.0.0" }));
    writeFileSync(join(consumer, "betterportal.json"), JSON.stringify({ defaultNamespace: "betterportal" }));
    writeFileSync(join(producer, "betterportal.json"), JSON.stringify({ registryRef: "betterportal/config" }));
    writeFileSync(join(producer, "bp-contract.json"), JSON.stringify(contract("local")));
    t.mock.method(globalThis, "fetch", async (url) => {
      assert.equal(new URL(String(url)).origin, "https://chosen-registry.test");
      fetches++;
      return Response.json(contract(fetches === 1 ? "registry" : "registryUpdated"));
    });
    process.chdir(consumer);
    await installClient("config", { registryUrl: "https://chosen-registry.test" });
    const clientFile = join(consumer, "src", ".bp-generated", "clients", "config.ts");
    assert.match(readFileSync(clientFile, "utf8"), /"registry": string/);
    await syncClients({ registryUrl: "https://chosen-registry.test" });
    assert.match(readFileSync(clientFile, "utf8"), /"registry": string/);
    assert.doesNotMatch(readFileSync(clientFile, "utf8"), /"local": string/);
    assert.equal(fetches, 1, "sync may reuse its locked registry contract");
  } finally {
    process.chdir(previousCwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test("registry installation rejects mismatched dependency responses before writing files", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bp-client-identity-"));
  const previousCwd = process.cwd();
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "consumer", version: "1.0.0" }));
    process.chdir(root);
    const cases = [
      { selector: "org.example.other", body: contract(), reference: "betterportal/config" },
      { selector: "betterportal/config@2.0.0", body: contract(), reference: "betterportal/config" },
      { selector: "betterportal/config", body: contract(), reference: "other/config" },
      { selector: "config", body: [{ registryRef: "betterportal/other", contract: contract(), versions: ["1.2.3"] }], reference: "betterportal/other" }
    ];
    for (const { selector, body, reference } of cases) {
      const mock = t.mock.method(globalThis, "fetch", async () => Response.json(body, { headers: { "BP-Registry-Ref": reference } }));
      await assert.rejects(installClient(selector, { registryUrl: "https://chosen-registry.test" }), /identity or version changed|different package reference/);
      mock.mock.restore();
      assert.equal(existsSync(join(root, "betterportal.json")), false);
      assert.equal(existsSync(join(root, "betterportal.lock.json")), false);
      assert.equal(existsSync(join(root, ".betterportal")), false);
      assert.equal(existsSync(join(root, "src")), false);
    }
  } finally {
    process.chdir(previousCwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test("registry installation accepts a matching plugin and exact version", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bp-client-matching-"));
  const previousCwd = process.cwd();
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "consumer", version: "1.0.0" }));
    t.mock.method(globalThis, "fetch", async () => Response.json(contract(), { headers: { "BP-Registry-Ref": "betterportal/config" } }));
    process.chdir(root);
    const locked = await installClient("org.betterportal.config@1.2.3", { registryUrl: "https://chosen-registry.test" });
    assert.equal(locked.pluginId, "org.betterportal.config");
    assert.equal(locked.version, "1.2.3");
    assert.equal(existsSync(join(root, "src", ".bp-generated", "clients", "config.ts")), true);
  } finally {
    process.chdir(previousCwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test("exact-version short-name resolution retains catalog plugin identity without a reference header", async (t) => {
  for (const pluginId of ["org.example.other", "org.example.settings"]) {
    const root = mkdtempSync(join(tmpdir(), "bp-client-catalog-"));
    const previousCwd = process.cwd();
    let restore: (() => void) | undefined;
    try {
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "consumer", version: "1.0.0" }));
      const catalog = contract();
      catalog.manifest.pluginId = "org.example.settings";
      catalog.manifest.version = "1.2.4";
      const exact = contract();
      exact.manifest.pluginId = pluginId;
      const urls: string[] = [];
      const mock = t.mock.method(globalThis, "fetch", async url => {
        urls.push(String(url));
        return urls.length === 1
          ? Response.json([{ registryRef: "betterportal/config", contract: catalog, versions: ["1.2.3", "1.2.4"] }])
          : Response.json(exact); // No BP-Registry-Ref: identity must come from the catalog.
      });
      restore = () => mock.mock.restore();
      process.chdir(root);
      if (pluginId === catalog.manifest.pluginId) {
        const installed = await installClient("config@1.2.3", { registryUrl: "https://chosen-registry.test" });
        assert.equal(installed.pluginId, pluginId);
      } else {
        await assert.rejects(installClient("config@1.2.3", { registryUrl: "https://chosen-registry.test" }), /identity or version changed/);
        for (const file of ["betterportal.json", "betterportal.lock.json", ".betterportal", "src"]) {
          assert.equal(existsSync(join(root, file)), false);
        }
      }
      assert.deepEqual(urls, ["https://chosen-registry.test/v1/packages?name=config",
        "https://chosen-registry.test/v1/packages/betterportal/config/1.2.3/schema.json"]);
    } finally {
      restore?.();
      process.chdir(previousCwd);
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("legacy frozen and non-frozen caches apply native short-name identity rules", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Cached sync must not fetch"); });
  for (const frozen of [false, true]) {
    for (const [registryRef, pluginId, lockedPluginId, valid] of [
      ["betterportal/reports", "org.example.reports", "org.example.reports", false],
      ["betterportal/config", "org.example.reports", "org.example.reports", true],
      ["betterportal/reports", "org.example.config", "org.example.config", true],
      ["betterportal/config", "org.example.other", "org.example.config", false]
    ] as const) {
      const root = mkdtempSync(join(tmpdir(), "bp-client-cache-identity-"));
      const previousCwd = process.cwd();
      try {
        writeFileSync(join(root, "package.json"), JSON.stringify({ name: "consumer", version: "1.0.0" }));
        writeFileSync(join(root, "betterportal.json"), JSON.stringify({ dependencies: { config: "config" } }));
        const value = contract();
        value.manifest.pluginId = pluginId;
        writeFileSync(join(root, "betterportal.lock.json"), JSON.stringify({ dependencies: { config: {
          registryRef, pluginId: lockedPluginId, version: value.manifest.version, digest: contractDigest(value)
        } } }));
        const cache = join(root, ".betterportal", "contracts", lockedPluginId);
        mkdirSync(cache, { recursive: true });
        writeFileSync(join(cache, `${value.manifest.version}.json`), JSON.stringify(value));
        process.chdir(root);
        if (valid) assert.equal((await syncClients({ frozen, registryOnly: true })).length, 1);
        else await assert.rejects(syncClients({ frozen, registryOnly: true }), /identity or version changed/);
        assert.equal(existsSync(join(root, "src", ".bp-generated", "clients", "config.ts")), valid);
      } finally {
        process.chdir(previousCwd);
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
});

test("frozen legacy locks enforce the configured pin even when cache and lock agree", async () => {
  const root = mkdtempSync(join(tmpdir(), "bp-client-frozen-"));
  const previousCwd = process.cwd();
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "consumer", version: "1.0.0" }));
    writeFileSync(join(root, "betterportal.json"), JSON.stringify({ dependencies: { config: "betterportal/config@1.2.3" } }));
    const value = contract();
    value.manifest.version = "1.2.4";
    writeFileSync(join(root, "betterportal.lock.json"), JSON.stringify({ dependencies: { config: {
      registryRef: "betterportal/config", pluginId: value.manifest.pluginId, version: "1.2.4", digest: contractDigest(value)
    } } }));
    const cache = join(root, ".betterportal", "contracts", value.manifest.pluginId);
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, "1.2.4.json"), JSON.stringify(value));
    process.chdir(root);
    await assert.rejects(syncClients({ frozen: true, registryOnly: true }), /identity or version changed/);
    assert.equal(existsSync(join(root, "src")), false);
    writeFileSync(join(root, "betterportal.json"), JSON.stringify({ dependencies: { config: "betterportal/config@1.2.4" } }));
    assert.equal((await syncClients({ frozen: true, registryOnly: true })).length, 1,
      "the same cache and lock must succeed when the configured pin agrees");
  } finally {
    process.chdir(previousCwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test("generated ordinary clients preserve only bounded explicit public errors", { timeout: 5000 }, async () => {
  const source = stripTypeScriptTypes(emitTypeScriptClient("config", contract()));
  const client = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
  const message = "Choose another name.";
  const code = "profile.name_taken";
  const body = { status: 500, error: message, publicError: { code, message } };
  const check = async (response: Response, approved = false) => {
    await assert.rejects(client.configRead({ baseUrl: "https://service.example", fetch: async () => response }),
      (error: unknown) => {
        assert.ok(error instanceof Error && error instanceof client.BPClientError);
        assert.equal(Reflect.get(error, "status"), 409);
        assert.equal(Reflect.get(error, "code"), approved ? code : undefined);
        assert.equal(Reflect.get(error, "publicMessage"), approved ? message : undefined);
        assert.equal(error.message, approved ? message : "BetterPortal request failed: 409");
        return true;
      });
  };
  const json = (value: unknown) => Response.json(value, { status: 409 });
  await check(json(body), true);
  const fixtures = new URL("../../conformance/public-error-members.json", import.meta.url);
  for (const { raw, approved } of JSON.parse(readFileSync(fixtures, "utf8"))) {
    await check(new Response(raw, { status: 409, headers: { "content-type": "application/json" } }), approved);
  }
  // A complete-looking prefix is not an approved response until EOF.
  let cancelled = false;
  const stalled = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify(body))); },
    cancel() { cancelled = true; }
  });
  await check(new Response(stalled, { status: 409, headers: { "content-type": "application/json" } }));
  assert.equal(cancelled, true);
  assert.equal(stalled.locked, false);
  await check(json({ error: message, code, message, issues: [] }));
  await check(json({ ...body, publicError: { code: "invalid", message } }));
  const long = "x".repeat(257);
  await check(json({ error: long, publicError: { code, message: long } }));
  await check(json({ ...body, error: "Different" }));
  await check(json({ ...body, padding: " ".repeat(4096) }));
  await check(new Response("{", { status: 409, headers: { "content-type": "application/json" } }));
  await check(new Response(JSON.stringify(body), { status: 409, headers: { "content-type": "text/html" } }));
});
