import assert from "node:assert/strict";
import { test } from "node:test";
import { BetterPortalConfigSchema, createBetterPortalApp, uuidv7, type BetterPortalConfig } from "@betterportal/framework";
import deleteSource from "../src/plugins/service-betterportal-config-manager/bp-routes/tenants/DELETE.js";
import { setConfigManagerRouteContext } from "../src/plugins/service-betterportal-config-manager/routeContext.js";
import { BaseStorage, ConfigRevisionConflictError } from "../src/plugins/service-betterportal-config-manager/storage/core.js";
import { createPreviewGroup } from "../src/plugins/service-betterportal-config-manager/previewEnvironments.js";
import { registerPreviewDeploymentApi } from "../src/plugins/service-betterportal-config-manager/previewApi.js";
import { configManagerInstance } from "../src/plugins/service-betterportal-config-manager/credentialDiagnostics.js";
import { apiRoutePath } from "../src/plugins/service-betterportal-config-manager/routeMounts.js";
import { registerSyncEndpoint } from "../src/plugins/service-betterportal-config-manager/syncApi.js";

class ConflictStorage extends BaseStorage {
  cached?: BetterPortalConfig;
  saves = 0;
  invalidations = 0;
  conflict?: (candidate: BetterPortalConfig) => void;
  constructor(public current: BetterPortalConfig) { super(); }
  async loadConfig() { return structuredClone(this.cached ??= structuredClone(this.current)); }
  async saveConfig(candidate: BetterPortalConfig) {
    this.saves++;
    if (this.conflict) {
      this.conflict(candidate);
      throw new ConfigRevisionConflictError(1, 2);
    }
    this.current = structuredClone(candidate);
    this.cached = undefined;
  }
  override invalidate() { this.invalidations++; this.cached = undefined; super.invalidate(); }
}

function fixture() {
  const tenantId = uuidv7();
  const appId = uuidv7();
  const instanceId = uuidv7();
  const config = BetterPortalConfigSchema.parse({
    tenants: [{
      id: tenantId,
      slug: "source",
      title: "Source",
      branding: {},
      services: [{
        id: instanceId,
        hostname: "https://source-service.example",
        apiKeyHash: "source-hash",
        serviceId: "org.example.service",
        title: "Example service",
        createdAt: new Date().toISOString()
      }]
    }],
    apps: [{
      id: appId,
      tenantId,
      slug: "source-app",
      title: "Source app",
      hostnames: ["source.example"],
      themeConfig: { mode: "system", bootstrap: {}, light: {}, dark: {} },
      routes: [{ id: uuidv7(), kind: "page", path: "/", serviceId: instanceId, viewId: "home", enabled: true, operations: ["home.view"] }]
    }]
  });
  const { group, apiKey } = createPreviewGroup(config, {
    name: "Pull requests",
    sourceTenantId: tenantId,
    sourceAppId: appId,
    expiresInDays: 30
  });
  const storage = new ConflictStorage(config);
  const logs: Array<{ message: string; fields: Record<string, unknown> }> = [];
  const handlers = new Map<string, (event: never) => Promise<Response>>();
  registerPreviewDeploymentApi({
    app: Object.fromEntries(["get", "post", "delete"].map(method => [method,
      (_path: string, handler: (event: never) => Promise<Response>) => handlers.set(method, handler)
    ])) as never,
    storage, controlPlaneUrl: "https://config.example", replayEncryptionKey: "test-key"
  });
  const call = (method = "post", services = { "org.example.service": "https://service-pr.example" }, expectedRevision?: string | null, credential = apiKey, groupId = group.id) => handlers.get(method)!({
    __bpObservedEvent: { currentObservability: { logger: {
      info(message: string, fields: Record<string, unknown>) { logs.push({ message, fields }); }
    } } },
    req: new Request("https://config.example/preview", {
      method: method.toUpperCase(), headers: { authorization: `Bearer ${credential}` },
      ...(method === "post" ? { body: JSON.stringify({ hostname: "pr.example", services,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}) }) } : {})
    }),
    context: { params: { groupId, key: "123" } }
  } as never);
  return { storage, call, logs, apiKey, group };
}

for (const entity of ["tenant", "app"]) {
  test(`deleting a preview source ${entity} returns 409 without disclosing group details`, async () => {
    const { storage, group } = fixture();
    const before = structuredClone(storage.current);
    const serviceBaseUrl = "https://config.example";
    setConfigManagerRouteContext({ storage, serviceBaseUrl, cpState: {} as never });
    const app = createBetterPortalApp();
    app.delete("/tenants", event => deleteSource({
      rawEvent: event, query: Object.fromEntries(event.url.searchParams)
    } as Parameters<typeof deleteSource>[0]));
    const id = entity === "tenant" ? group.sourceTenantId : group.sourceAppId;
    const remove = (accept: string) => app.fetch(new Request(`${serviceBaseUrl}/tenants?entity=${entity}&id=${id}`, {
      method: "DELETE", headers: { accept }
    }));

    const json = await remove("application/json");
    assert.equal(json.status, 409);
    assert.deepEqual(await json.json(), { error: "Conflict" });
    const html = await remove("text/html; mode=fragment");
    assert.equal(html.status, 409);
    assert.equal(await html.text(), "Conflict");
    assert.equal(storage.saves, 0);
    assert.deepEqual(storage.current, before);

    storage.current.previewEnvironmentGroups = [];
    storage.invalidate();
    assert.equal((await remove("application/json")).status, 200);
    assert.equal(storage.saves, 1);
    assert.equal(storage.current.apps.length, 0);
    assert.equal(storage.current.tenants.length, entity === "tenant" ? 0 : 1);
  });
}

test("preview group key cannot submit an oversized streamed deployment", async () => {
  const { storage, apiKey, group } = fixture();
  const handlers = new Map<string, (event: never) => Promise<Response>>();
  registerPreviewDeploymentApi({
    app: Object.fromEntries(["get", "post", "delete"].map(method => [method,
      (_path: string, handler: (event: never) => Promise<Response>) => handlers.set(method, handler)
    ])) as never,
    storage, controlPlaneUrl: "https://config.example", replayEncryptionKey: "test-key"
  });
  const payload = new TextEncoder().encode(JSON.stringify({
    hostname: "pr.example", services: { "org.example.service": "https://service-pr.example" },
    name: "x".repeat(2 * 1024 * 1024)
  }));
  const request = new Request("https://config.example/preview", {
    method: "POST", headers: { authorization: `Bearer ${apiKey}` },
    body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(payload); controller.close(); } }),
    duplex: "half"
  } as RequestInit & { duplex: "half" });
  assert.equal(request.headers.get("content-length"), null);
  const response = await handlers.get("post")!({ req: request, context: { params: { groupId: group.id, key: "big" } } } as never);
  assert.equal(response.status, 413);
  assert.equal(storage.saves, 0);
});

test("service sync key cannot submit an oversized streamed manifest", async () => {
  const { storage } = fixture();
  storage.validateApiKey = async () => ({
    scope: "tenant" as const,
    tenantId: storage.current.tenants[0].id,
    serviceId: storage.current.tenants[0].services[0].id
  });
  const handlers = new Map<string, (event: never) => Promise<Response>>();
  registerSyncEndpoint(Object.fromEntries(["get", "post"].map(method => [method,
    (_path: string, handler: (event: never) => Promise<Response>) => handlers.set(method, handler)
  ])) as never, storage);
  const payload = new TextEncoder().encode(JSON.stringify({ title: "x".repeat(5 * 1024 * 1024) }));
  const request = new Request("https://config.example/.well-known/bp/sync/poll", {
    method: "POST", headers: { authorization: "Bearer valid-service-key" },
    body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(payload); controller.close(); } }),
    duplex: "half"
  } as RequestInit & { duplex: "half" });
  assert.equal(request.headers.get("content-length"), null);
  const response = await handlers.get("post")!({ req: request } as never);
  assert.equal(response.status, 413);
});

test("preview logs correlate committed and replayed credentials without exposing secrets", async () => {
  const { storage, call, logs } = fixture();
  let rejectedKey = "";
  storage.conflict = candidate => {
    rejectedKey = candidate.tenants.at(-1)!.services[0].apiKeyHash!;
    assert.equal(logs.length, 0, "must not log issuance before commit");
    storage.conflict = undefined;
  };
  const payload = await (await call()).json();
  await call();
  const apiKey = payload.credentials[0].environment.BP_SERVICE_API_KEY;
  const credentialLogs = logs.filter(entry => entry.fields.serviceInstanceId);
  assert.equal(credentialLogs.length, 2);
  assert.deepEqual(credentialLogs.map(entry => entry.fields.action), ["created", "replayed"]);
  for (const entry of credentialLogs) {
    assert.equal(entry.fields.keyFingerprint, undefined);
    assert.equal(entry.fields.serviceInstanceId, payload.credentials[0].instanceId);
    assert.equal(entry.fields.configManagerInstance, configManagerInstance);
  }
  assert.equal(JSON.stringify(logs).includes(apiKey), false);
  assert.equal(JSON.stringify(logs).includes(rejectedKey.slice(0, 16)), false);
});

test("rejected sync polls correlate failures without exposing bearer tokens or fingerprints", async () => {
  const { storage } = fixture();
  const handlers = new Map<string, (event: never) => Promise<Response>>();
  registerSyncEndpoint(Object.fromEntries(["get", "post"].map(method => [method,
    (_path: string, handler: (event: never) => Promise<Response>) => handlers.set(method, handler)
  ])) as never, storage);
  const apiKey = "rejected-test-secret";
  for (const method of ["get", "post"]) {
    const logs: unknown[] = [];
    const response = await handlers.get(method)!({
      req: new Request("https://config.example/.well-known/bp/sync", {
        method: method.toUpperCase(), headers: { authorization: `Bearer ${apiKey}` }
      }),
      __bpObservedEvent: { currentObservability: { logger: {
        warn(message: string, fields: unknown) { logs.push({ message, fields }); }
      } } }
    } as never);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "Invalid API key" });
    assert.equal(logs.length, 1);
    assert.ok(JSON.stringify(logs).includes(response.headers.get("x-bp-sync-id")!));
    assert.doesNotMatch(JSON.stringify(logs), /keyFingerprint/);
    assert.equal(JSON.stringify(logs).includes(apiKey), false);
  }
});

test("preview retries discard stale cache and preserve unrelated writes and credential replay", async () => {
  const { storage, call } = fixture();
  storage.conflict = () => {
    storage.current.apps[0].title = "Concurrent edit";
    storage.conflict = undefined;
  };
  const response = await call();
  assert.equal(response.status, 201);
  const payload = await response.json();
  assert.equal(storage.saves, 2);
  assert.equal(storage.invalidations, 1);
  assert.equal(storage.current.apps[0].title, "Concurrent edit");
  assert.equal(storage.current.previewEnvironmentDeployments.length, 1);
  assert.deepEqual(await (await call()).json(), payload);
  assert.equal(storage.saves, 2, "replay must not rotate credentials or write again");
});

test("a competing identical preview request replays the winner's committed credentials", async () => {
  const { storage, call } = fixture();
  storage.conflict = candidate => {
    storage.current = structuredClone(candidate);
    storage.conflict = undefined;
  };
  const response = await call();
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), await (await call()).json());
  assert.equal(storage.saves, 1, "retry must find the winner's replay instead of saving");
});

test("a stale preflight token cannot rotate preview credentials", async () => {
  const { storage, call } = fixture();
  await call();
  const lookup = await (await call("get")).json();
  const deployment = storage.current.previewEnvironmentDeployments[0];
  const unchangedTimestamp = deployment.updatedAt;
  deployment.services[0].url = "https://concurrent.example";
  deployment.updatedAt = unchangedTimestamp;
  storage.cached = undefined;
  const before = structuredClone(storage.current.tenants.at(-1)!.services[0]);
  const response = await call("post", { "org.example.service": "https://rotated.example" }, lookup.revision);
  assert.equal(response.status, 409);
  assert.deepEqual(storage.current.tenants.at(-1)!.services[0], before);
  assert.equal(storage.saves, 1);
});

test("expanded preview requests replay only the newly added BP plugin credentials", async () => {
  const { storage, call } = fixture();
  const initial = await (await call()).json();
  const original = structuredClone(storage.current.tenants.at(-1)!.services[0]);
  storage.conflict = candidate => {
    storage.current = structuredClone(candidate);
    storage.conflict = undefined;
  };
  const services = { "org.example.service": "https://service-pr.example", "org.example.new": "https://new-pr.example" };
  const response = await call("post", services);
  assert.equal(response.status, 200);
  const added = await response.json();
  assert.equal(added.created, false);
  assert.deepEqual(added.credentials.map((credential: { serviceId: string }) => credential.serviceId), ["org.example.new"]);
  assert.notEqual(added.credentials[0].environment.BP_SERVICE_API_KEY, initial.credentials[0].environment.BP_SERVICE_API_KEY);
  assert.deepEqual(await (await call("post", services)).json(), added);
  assert.deepEqual(storage.current.tenants.at(-1)!.services[0], original);
  assert.equal(storage.current.tenants.at(-1)!.services.length, 2);
  assert.equal(storage.saves, 2, "the competing commit is replayed without registering or rotating again");
  assert.equal((await call()).status, 409, "older service maps cannot drop the addition");
});

test("preview retries reauthenticate against the latest group credentials", async () => {
  const { storage, call } = fixture();
  storage.conflict = () => {
    storage.current.previewEnvironmentGroups[0].apiKeyHash = "revoked";
    storage.conflict = undefined;
  };
  assert.equal((await call()).status, 401);
  assert.equal(storage.saves, 1);
  assert.equal(storage.current.previewEnvironmentDeployments.length, 0);
});

test("persistent preview contention returns bounded retryable 503", async () => {
  const { storage, call } = fixture();
  storage.conflict = () => {};
  const response = await call();
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "1");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(storage.saves, 5);
  assert.equal(storage.current.previewEnvironmentDeployments.length, 0);
});

test("preview DELETE and GET expiry cleanup retry conflicts", async () => {
  for (const method of ["delete", "get"]) {
    const { storage, call } = fixture();
    assert.equal((await call()).status, 201);
    if (method === "get") storage.current.previewEnvironmentDeployments[0].expiresAt = "2000-01-01T00:00:00.000Z";
    storage.conflict = () => {
      storage.current.apps[0].title = "Concurrent edit";
      storage.conflict = undefined;
    };
    assert.equal((await call(method)).status, method === "get" ? 404 : 204);
    assert.equal(storage.saves, 3);
    assert.equal(storage.current.previewEnvironmentDeployments.length, 0);
    assert.equal(storage.current.apps[0].title, "Concurrent edit");
  }
});


test("deployment POST refresh migrates legacy API operation mounts without 409 and remains stable", async () => {
  const { storage, call } = fixture();
  const source = storage.current.apps[0];
  const sourceId = source.routes[0].serviceId;
  const viewId = "reports.owner.report", path = "/internal/reports/owner/reports/:reportId";
  const operations = ["GET", "PUT", "DELETE"].map(method => ({ operationId: `${viewId}.${method.toLowerCase()}`, method, title: method, renderable: false, renderModes: [], robots: [] }));
  source.routes = operations.map(operation => ({ id: uuidv7(), kind: "api", path: apiRoutePath(sourceId, path), targetPath: path,
    serviceId: sourceId, viewId, enabled: true, operations: [operation.operationId], query: "format=json" }));
  assert.equal((await call()).status, 201);
  const deployment = storage.current.previewEnvironmentDeployments[0];
  const instanceId = deployment.services[0].instanceId;
  const preview = storage.current.apps.find(app => app.id === deployment.appId)!;
  const firstId = preview.routes[0].id;
  storage.current.manifestCache.push({ serviceId: instanceId, manifestVersion: "11", fetchedAt: new Date().toISOString(), viewIndex: {
    [viewId]: { viewId, path, pathVariants: [], operations }
  } } as never);
  delete deployment.credentialReplay;
  storage.invalidate();
  assert.equal((await call()).status, 200, "cached-manifest refresh must not fail on equivalent mounts");
  const migrated = storage.current.apps.find(app => app.id === deployment.appId)!;
  assert.equal(migrated.routes.length, 1);
  assert.equal(migrated.routes[0].id, firstId);
  assert.equal(migrated.routes[0].path, apiRoutePath("org.example.service", path));
  assert.equal(migrated.routes[0].query, "format=json");
  assert.deepEqual(migrated.routes[0].operations, operations.map(operation => operation.operationId));
  const routes = structuredClone(migrated.routes);
  delete storage.current.previewEnvironmentDeployments[0].credentialReplay;
  storage.invalidate();
  assert.equal((await call()).status, 200);
  assert.deepEqual(storage.current.apps.find(app => app.id === deployment.appId)!.routes, routes);
  assert.deepEqual(storage.current.apps[0].routes, source.routes, "source mounts must remain untouched");
});


function provisioningFixture() {
  const fixtureValue = fixture();
  const { storage } = fixtureValue;
  const app = storage.current.apps[0];
  const sourceId = app.routes[0].serviceId;
  const views = [
    { viewId: "apps.connect", path: "/connect", method: "GET", operationId: "apps.connect.read", renderable: true, renderModes: ["page"] },
    { viewId: "apps.commands", path: "/commands", method: "POST", operationId: "apps.commands.execute", renderable: false, renderModes: [] }
  ];
  app.routes = views.map(view => ({ id: uuidv7(), kind: view.method === "GET" ? "page" as const : "api" as const,
    path: view.method === "GET" ? "/custom-consent" : "/custom-commands", targetPath: view.path,
    serviceId: sourceId, viewId: view.viewId, enabled: true, operations: [view.operationId] }));
  storage.current.manifestCache.push({ serviceId: sourceId, manifestVersion: "1", fetchedAt: new Date().toISOString(), viewIndex:
    Object.fromEntries(views.map(view => [view.viewId, { viewId: view.viewId, path: view.path, pathVariants: [],
      operations: [{ ...view, title: view.operationId, description: view.operationId, authRequired: true, robots: [] }] }]))
  } as never);
  return { ...fixtureValue, views, sourceId };
}

test("fresh preview GET exposes configured operation URLs before first preview manifest without changing readiness", async () => {
  const { storage, call, sourceId } = provisioningFixture();
  assert.equal((await call()).status, 201);
  const deployment = storage.current.previewEnvironmentDeployments[0];
  const preview = storage.current.apps.find(app => app.id === deployment.appId)!;
  assert.ok(preview.routes.every(route => !route.enabled), "creation must retain disabled mounts pending manifest acceptance");
  assert.ok(!storage.current.manifestCache.some(manifest => manifest.serviceId === deployment.services[0].instanceId));
  const before = structuredClone(storage.current);
  const response = await call("get");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.equal(body.tenantId, deployment.tenantId);
  assert.equal(body.appId, deployment.appId);
  assert.equal(body.provisioningRoutes.length, 2);
  const consent = body.provisioningRoutes.find((route: { method: string }) => route.method === "GET");
  assert.deepEqual(consent, { mountId: preview.routes[0].id, serviceId: "org.example.service", instanceId: deployment.services[0].instanceId,
    viewId: "apps.connect", operationId: "apps.connect.read", method: "GET", apiUrl: "https://service-pr.example/connect",
    uiUrl: "https://pr.example/custom-consent", enabled: false, manifestSource: "source" });
  const commands = body.provisioningRoutes.find((route: { method: string }) => route.method === "POST");
  assert.equal(commands.apiUrl, "https://service-pr.example/commands");
  assert.equal(commands.uiUrl, null);
  assert.deepEqual(storage.current, before, "metadata reads cannot enable mounts, grant access or mutate config");
  assert.ok(storage.current.manifestCache.some(manifest => manifest.serviceId === sourceId));
});

test("preview provisioning metadata uses accepted preview declarations and omits unpublished and unrelated destinations", async () => {
  const { storage, call, sourceId } = provisioningFixture();
  await call();
  const deployment = storage.current.previewEnvironmentDeployments[0];
  const instanceId = deployment.services[0].instanceId;
  const preview = storage.current.apps.find(app => app.id === deployment.appId)!;
  preview.routes.forEach(route => { route.enabled = true; });
  const manifest = structuredClone(storage.current.manifestCache.find(entry => entry.serviceId === sourceId)!);
  manifest.serviceId = instanceId;
  delete manifest.viewIndex["apps.commands"];
  storage.current.manifestCache.push(manifest);
  preview.routes.push({ ...preview.routes[0], id: uuidv7(), serviceId: sourceId, path: "/unrelated-source-instance" });
  storage.invalidate();
  const body = await (await call("get")).json();
  assert.equal(body.provisioningRoutes.length, 1);
  assert.equal(body.provisioningRoutes[0].manifestSource, "preview");
  assert.equal(body.provisioningRoutes[0].enabled, true);
  assert.equal(body.provisioningRoutes[0].instanceId, instanceId);
  const revision = body.revision;
  preview.routes[0].path = "/new-consent-alias";
  storage.invalidate();
  const updated = await (await call("get")).json();
  assert.equal(updated.provisioningRoutes[0].uiUrl, "https://pr.example/new-consent-alias");
  assert.equal(updated.revision, revision, "new metadata must preserve existing deployment revision semantics");
});

test("preview provisioning metadata does not expose secrets, queries, fixed parameters or unresolved routes", async () => {
  const { storage, call } = provisioningFixture();
  await call();
  const deployment = storage.current.previewEnvironmentDeployments[0];
  const preview = storage.current.apps.find(app => app.id === deployment.appId)!;
  preview.routes[0].query = "secret=route-query-secret";
  preview.routes[1].fixedParams = { secret: "route-fixed-secret" };
  storage.invalidate();
  let body = await (await call("get")).json();
  assert.deepEqual(body.provisioningRoutes, []);
  preview.routes[0].query = undefined;
  preview.routes[0].path = "/consent/:id";
  preview.routes[1].fixedParams = undefined;
  preview.routes[1].targetPath = "/unpublished-service-path";
  storage.invalidate();
  body = await (await call("get")).json();
  assert.deepEqual(body.provisioningRoutes, []);
  assert.doesNotMatch(JSON.stringify(body.provisioningRoutes), /source-hash|route-query-secret|route-fixed-secret|bp_sk_|apiKeyHash|credentialReplay/);
});

test("group authorization scopes provisioning metadata to the requested preview", async () => {
  const { storage, call } = provisioningFixture();
  await call();
  assert.equal((await call("get", undefined, undefined, "")).status, 401);
  const source = storage.current.apps[0];
  const other = createPreviewGroup(storage.current, { name: "Other", sourceTenantId: source.tenantId, sourceAppId: source.id, expiresInDays: 7 });
  storage.invalidate();
  assert.equal((await call("get", undefined, undefined, other.apiKey)).status, 401);
  assert.equal((await call("get", undefined, undefined, other.apiKey, other.group.id)).status, 404);
});
