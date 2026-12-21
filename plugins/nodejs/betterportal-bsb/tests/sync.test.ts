import { PluginManifestSchema, ServiceManifestCacheEntrySchema, ScopedServiceConfigSchema, uuidv7 } from "@betterportal/framework";
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { BPService } from "../src/service.js";

function serviceFixture() {
  const service = Object.create(BPService.prototype) as any;
  Object.assign(service, {
    resolvedCpUrl: "https://config.test", resolvedApiKey: "test-key",
    requireBetterPortalConfigSource: true,
    manifest: { pluginId: "org.example.test", views: [] },
    scopedConfigCache: { write() {} }, seoProbeCache: new Map(), server: { listening: false },
    applyPreviewConfig() {}, updateS2SIdentityState() {}, logScopedConfigDebug() {}
  });
  return service;
}
const obs = { log: { debug() {}, info() {}, warn() {} } };

test("shared catalog service IDs pass client sanity checks and permit sync readiness", async t => {
  const service = serviceFixture();
  t.after(() => service.dispose());
  const id = "org.betterportal.auth.default";
  let writes = 0;
  service.scopedConfigCache.write = () => { writes++; };
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "POST") return Response.json({ managementOrigins: [], tenants: [], apps: [],
      serviceIdentity: { id }, m2m: { localServiceIds: [id], services: [{ id, hostname: "https://service.example" }], bindings: [], grants: [] } });
    return new Response(new ReadableStream({ start(controller) {
      init.signal?.addEventListener("abort", () => controller.error(new DOMException("Disposed", "AbortError")), { once: true });
    } }));
  });
  assert.equal(await service.connectToControlPlane(obs), true);
  assert.equal(service.scopedConfig.serviceIdentity.id, id);
  assert.deepEqual(service.scopedConfig.m2m.localServiceIds, [id]);
  assert.equal(service.renderHealth().status, 200);
  assert.equal(writes, 1);
  // A damage-triggered reconnect receives an identical configuration.
  // The sync digest is connection-local, so this must repair disk state.
  assert.equal(await service.connectToControlPlane(obs), true);
  assert.equal(writes, 2);
});

test("authoritative mounts recognize the authenticated catalog alias and reject unrelated or disabled services", () => {
  const service = serviceFixture();
  const tenantId = uuidv7(), appId = uuidv7(), activationId = uuidv7();
  const catalogId = "shared-auth-primary";
  const config = ScopedServiceConfigSchema.parse({
    serviceIdentity: { id: catalogId }, managementOrigins: [],
    tenants: [{ id: tenantId, slug: "tenant", title: "Tenant", services: [{
      id: activationId, hostname: "https://auth.test", createdAt: new Date().toISOString(),
      serviceId: catalogId, sharedServiceId: catalogId, source: "shared"
    }] }],
    apps: [{ id: appId, tenantId, slug: "app", title: "App", hostnames: ["app.test"],
      auth: { serviceId: activationId, expectedIssuer: "https://auth.test", expectedAudience: "app", jwksUri: "https://auth.test/jwks" },
      shell: { serviceId: activationId, service: "shell", renderer: "bootstrap5" }
    }]
  });
  service.scopedConfig = config;
  for (const kind of ["auth", "shell"]) assert.equal(service.isAuthoritativeService(tenantId, appId, kind), true);
  config.serviceIdentity!.id = "another-catalog-entry";
  assert.equal(service.isAuthoritativeService(tenantId, appId, "auth"), false);
  delete config.serviceIdentity;
  assert.equal(service.isAuthoritativeService(tenantId, appId, "auth"), false);
  config.serviceIdentity = { id: activationId };
  assert.equal(service.isAuthoritativeService(tenantId, appId, "auth"), true);
  config.tenants[0].services[0].enabled = false;
  assert.equal(service.isAuthoritativeService(tenantId, appId, "auth"), false);
  config.tenants[0].services[0].enabled = true;
  config.apps[0].auth!.serviceId = uuidv7();
  assert.equal(service.isAuthoritativeService(tenantId, appId, "auth"), false);
});

test("control-plane credentials require HTTPS or exact HTTP loopback and reject unsafe URLs before fetch", async t => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected request"); });
  for (const url of ["http://config.test", "http://localhost.attacker.test", "http://127.0.0.1.attacker.test", "ftp://localhost", "https://user:pass@config.test", "https://config.test?key=secret", "https://config.test#fragment", "//config.test", "bad-url"]) {
    const service = serviceFixture();
    service.resolvedCpUrl = url;
    assert.throws(() => service.connectToControlPlane(obs), /Control-plane URL/);
    assert.throws(() => service.controlPlaneCredentials(), /Control-plane URL/);
    await service.dispose();
  }
  assert.equal(fetchMock.mock.callCount(), 0);
  for (const url of ["https://config.test", "https://config.test:443/prefix", "http://localhost:8080", "http://127.0.0.1:8080", "http://[::1]:8080"]) {
    const service = serviceFixture();
    service.resolvedCpUrl = url;
    assert.deepEqual(service.controlPlaneCredentials(), { url, apiKey: "test-key" });
  }
});

test("manifest failures retry without opening SSE or claiming readiness; disposal cancels retries", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const service = serviceFixture();
  t.after(() => service.dispose());
  let posts = 0;
  let streams = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.redirect, "error", "neither poll nor SSE may follow redirects");
    if (init.method === "POST") {
      posts++;
      return posts === 1 ? new Response("Conflict", { status: 409 })
        : Response.json({ tenants: [], apps: [], managementOrigins: [] });
    }
    streams++;
    return new Response(new ReadableStream({ start(controller) {
      init.signal?.addEventListener("abort", () => controller.error(new DOMException("Disposed", "AbortError")), { once: true });
    } }));
  });
  assert.equal(await service.connectToControlPlane(obs), false);
  assert.equal(streams, 0);
  assert.equal(service.manifestSync.state, "retrying");
  assert.equal(service.renderHealth().status, 503);
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.equal(posts, 2);
  assert.equal(streams, 1);
  assert.equal(service.manifestSync.state, "synced");
  assert.equal(service.renderHealth().status, 200);
  await service.dispose();
  t.mock.timers.tick(10000);
  await setImmediate();
  assert.equal(posts, 2);
});

test("disposal while a manifest submission is pending cannot open a stream", async t => {
  const service = serviceFixture();
  let finish!: (response: Response) => void;
  let requests = 0;
  t.mock.method(globalThis, "fetch", () => {
    requests++;
    return new Promise<Response>(resolve => { finish = resolve; });
  });
  const pending = service.connectToControlPlane(obs);
  await service.dispose();
  finish(Response.json({ tenants: [], apps: [] }));
  assert.equal(await pending, false);
  assert.equal(requests, 1);
  assert.equal(service.scopedConfig, undefined);
});

test("reconnect revalidates registration, sanity-checks config, and syncs grants and revocations before opening SSE", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const service = serviceFixture();
  t.after(() => service.dispose());
  const serviceId = uuidv7();
  const current = ScopedServiceConfigSchema.parse({ managementOrigins: [], tenants: [], apps: [{
    id: uuidv7(), tenantId: uuidv7(), slug: "app", title: "App", hostnames: ["app.test"], routes: [],
    auth: { serviceId, expectedIssuer: "https://auth.test", expectedAudience: "app", jwksUri: "https://auth.test/jwks",
      roles: [{ id: "admin", title: "Admin", permissions: [] }] }
  }] });
  const calls: string[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  let invalid = false;
  let revoked = false;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer test-key");
    if (init.method === "POST") {
      assert.equal(url, "https://config.test/.well-known/bp/sync/poll");
      assert.deepEqual(JSON.parse(String(init.body)).viewIndex, {});
      calls.push("poll");
      return revoked ? new Response("Invalid API key", { status: 403 }) : Response.json(invalid ? { apps: "invalid" } : current);
    }
    calls.push("stream");
    assert.deepEqual(service.scopedConfig.apps[0].auth.roles, current.apps[0].auth!.roles, "apply fresh config before opening SSE");
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      streams.push(controller);
      init.signal?.addEventListener("abort", () => controller.error(new DOMException("Disposed", "AbortError")), { once: true });
    } }));
  });
  const reconnect = async () => {
    streams.at(-1)!.close();
    await setImmediate();
    t.mock.timers.tick(5000);
    await setImmediate();
  };
  assert.equal(await service.connectToControlPlane(obs), true);
  t.mock.timers.tick(65_000);
  await setImmediate();
  assert.deepEqual(calls, ["poll", "stream"], "services without publishers do not expire silent streams");
  invalid = true;
  await reconnect();
  assert.equal(streams.length, 1);
  assert.equal(service.manifestSync.state, "retrying");
  assert.deepEqual(service.scopedConfig.apps[0].auth.roles[0].permissions, []);
  invalid = false;
  current.apps[0].auth!.roles[0].permissions = [{ serviceId, viewId: "frame.layouts", permissions: ["read", "update"] }];
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.deepEqual(service.scopedConfig.apps[0].auth.roles[0].permissions, current.apps[0].auth!.roles[0].permissions);
  current.apps[0].auth!.roles[0].permissions = [];
  await reconnect();
  assert.deepEqual(service.scopedConfig.apps[0].auth.roles[0].permissions, []);
  assert.deepEqual(calls, ["poll", "stream", "poll", "poll", "stream", "poll", "stream"]);
  revoked = true;
  await reconnect();
  assert.equal(streams.length, 3, "revoked registration cannot open a new stream");
  assert.equal(service.webhookConfigFresh(), false);
  assert.equal(service.manifestSync.state, "retrying");
});

test("poll preserves menu policy and publishes only GET bootstrap5 component choices", async t => {
  const service = serviceFixture();
  service.registeredRoutes = [{ viewId: "menu", renderers: {
    bootstrap5: { components: [{ method: "GET", rendererId: "summary" }, { method: "POST", rendererId: "action" }] },
    other: { components: [{ method: "GET", rendererId: "unavailable" }] }
  } }];
  t.after(() => service.dispose());
  service.manifest = PluginManifestSchema.parse({ protocolVersion: 2, pluginId: "org.example.test", title: "Menu", description: "Menu", version: "1.0.0", category: "service", deploymentModes: ["self-hosted"], views: [{
    viewId: "menu", title: "Menu", description: "Menu", path: "/menu", paramsSchema: {}, operations: [false, true, undefined].map((menu, index) => ({
      operationId: `menu.${index}`, method: ["GET", "POST", "PUT"][index], title: "Menu", description: "Menu", querySchema: {}, headersSchema: {}, bodySchema: {}, jsonResponseSchema: {}, metadataResponseSchema: {}, html: {}, auth: {}, cacheHints: {}, ...(menu !== undefined ? { menu } : {})
    }))
  }] });
  let payload: any;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      payload = ServiceManifestCacheEntrySchema.parse({ ...JSON.parse(String(init.body)), serviceId: "org.example.test", fetchedAt: new Date().toISOString() });
      return Response.json({ tenants: [], apps: [], managementOrigins: [] });
    }
    return new Response(new ReadableStream({ start(controller) {
      init.signal?.addEventListener("abort", () => controller.error(new DOMException("Disposed", "AbortError")), { once: true });
    } }));
  });
  assert.equal(await service.connectToControlPlane(obs), true);
  assert.deepEqual(payload.viewIndex.menu.operations.map((operation: { menu?: boolean }) => operation.menu), [false, true, undefined]);
  assert.equal(Object.hasOwn(payload.viewIndex.menu.operations[2], "menu"), false);
  assert.deepEqual(payload.viewIndex.menu.components, ["summary"]);
});

test("invalid streamed configuration cancels the stream and repeats the registration and sync handshake", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const service = serviceFixture();
  t.after(() => service.dispose());
  let posts = 0;
  let cancelled = 0;
  service.webhookRuntime = { delivery: { start() {}, stop() {} } };
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      posts++;
      return Response.json({ tenants: [], apps: [], managementOrigins: [] });
    }
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        streams.push(controller);
        init.signal?.addEventListener("abort", () => controller.error(new DOMException("Disposed", "AbortError")), { once: true });
      },
      cancel() { cancelled++; }
    }));
  });
  assert.equal(await service.connectToControlPlane(obs), true);
  const accepted = service.scopedConfig;
  streams[0].enqueue(new TextEncoder().encode('event: config\ndata: {"apps":"invalid"}\n\n'));
  await setImmediate();
  assert.equal(cancelled, 1);
  assert.equal(service.webhookConfigFresh(), false);
  assert.equal(service.scopedConfig, accepted, "invalid data cannot replace the last accepted configuration");
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.equal(posts, 2);
  assert.equal(streams.length, 2);
  assert.equal(service.manifestSync.state, "synced");
  assert.equal(service.webhookConfigFresh(), true);
  service.lastSync = performance.now() - 61_000;
  streams[1].enqueue(new TextEncoder().encode("event: heartbeat\ndata: keepalive\n\n"));
  await setImmediate();
  assert.equal(cancelled, 2);
  assert.equal(service.webhookConfigFresh(), false);
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.equal(posts, 3);
  assert.equal(service.webhookConfigFresh(), true);
});

test("a rejected stream invalidates the publisher until the next successful poll", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const service = serviceFixture();
  service.webhookRuntime = { delivery: { start() {}, stop() {} } };
  t.after(() => service.dispose());
  let polls = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      polls++;
      return Response.json({ tenants: [], apps: [], managementOrigins: [] });
    }
    return polls === 1 ? new Response(null, { status: 401 }) : new Response(new ReadableStream());
  });
  assert.equal(await service.connectToControlPlane(obs), true);
  await setImmediate();
  assert.equal(service.webhookConfigFresh(), false);
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.equal(polls, 2);
  assert.equal(service.webhookConfigFresh(), true);
});

test("bootstrap honors Retry-After and exposes a sanitized correlated failure until recovery", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const service = serviceFixture();
  t.after(() => service.dispose());
  let attempts = 0;
  const ids: string[] = [];
  const records: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method !== "POST") return new Response(new ReadableStream());
    ids.push(new Headers(init.headers).get("x-bp-sync-id")!);
    return ++attempts === 1 ? new Response("private-response-marker", { status: 503, headers: { "retry-after": "12" } })
      : Response.json({ tenants: [], apps: [], managementOrigins: [] });
  });
  const logs = { log: { ...obs.log, warn: (...args: unknown[]) => records.push(args) } };
  assert.equal(await service.connectToControlPlane(logs), false);
  const failed = await service.renderHealth(true).json();
  assert.equal(failed.manifestSync.outcome, "server_busy");
  assert.equal(failed.manifestSync.correlationId, ids[0]);
  assert.equal(failed.manifestSync.lastSuccessAgeMs, null);
  assert.doesNotMatch(JSON.stringify(records), /private-response-marker|test-key/);
  t.mock.timers.tick(11999);
  await setImmediate();
  assert.equal(attempts, 1);
  t.mock.timers.tick(1001);
  await setImmediate();
  assert.equal(service.renderHealth().status, 200);
  assert.notEqual(ids[0], ids[1]);
});

test("publisher renews on keepalive and reconnects a silent stream without waiting for another frame", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const service = serviceFixture();
  service.webhookRuntime = { delivery: { start() {}, stop() {} } };
  t.after(() => service.dispose());
  let polls = 0;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let signal!: AbortSignal;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      polls++;
      return Response.json({ tenants: [], apps: [], managementOrigins: [] });
    }
    signal = init.signal!;
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      stream = controller;
      signal.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")), { once: true });
    } }));
  });
  assert.equal(await service.connectToControlPlane(obs), true);
  await setImmediate();
  t.mock.timers.tick(30_000);
  stream.enqueue(new TextEncoder().encode("event: heartbeat\ndata: keepalive\n\n"));
  await setImmediate();
  t.mock.timers.tick(45_000);
  assert.equal(signal.aborted, false);
  stream.enqueue(new TextEncoder().encode('event: config\ndata: {"tenants":[],"apps":[],"managementOrigins":[]}\n\n'));
  await setImmediate();
  t.mock.timers.tick(59_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  assert.equal(service.webhookConfigFresh(), false);
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.equal(polls, 2);
  assert.equal(service.webhookConfigFresh(), true);
});
