import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStorage } from "../src/plugins/service-betterportal-config-manager/storage/file.js";
import { editAppRows, readAppEditor, readAppPage, readRequestConfig, readCacheData, readDirectory, readTenantPage } from "../src/plugins/service-betterportal-config-manager/appQueries.js";
import { disableWebhookTargets } from "../src/plugins/service-betterportal-config-manager/webhooks.js";
import { deleteApp, deleteTenant } from "../src/plugins/service-betterportal-config-manager/tenantManagement.js";
import { setConfigManagerRouteContext } from "../src/plugins/service-betterportal-config-manager/routeContext.js";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { test, type TestContext } from "node:test";
import { Pool } from "pg";
import { BetterPortalConfigSchema, generateKeyPair, publicKeyToJwk, resolveEmbeddedRequestContext, uuidv7, type BetterPortalConfig } from "@betterportal/framework";
import { PluginEvents } from "@bsb/base";
import { H3 } from "h3";
import { Plugin as ConfigManagerPlugin } from "../src/plugins/service-betterportal-config-manager/index.js";
import BetterportalConfigManagerClient from "../src/.bsb/clients/service-betterportal-config-manager.js";
import { PostgresStorage, ConfigRevisionConflictError } from "../src/plugins/service-betterportal-config-manager/storage/postgres.js";
import { BaseStorage, hashApiKey } from "../src/plugins/service-betterportal-config-manager/storage/core.js";
import { entityKey, splitConfig } from "../src/plugins/service-betterportal-config-manager/storage/entities.js";
import { createPreviewGroup, provisionPreviewDeployment, reconcilePreviewService } from "../src/plugins/service-betterportal-config-manager/previewEnvironments.js";
import { collectServiceDeleteBlockers, purgeServiceReferences, registerAdminApiRoutes } from "../src/plugins/service-betterportal-config-manager/adminApi.js";
import { getCachedManifestForService, getManifestCache, registerSyncEndpoint, type CachedManifest } from "../src/plugins/service-betterportal-config-manager/syncApi.js";
import { reconcilePreviewConnections, revokeM2MConnection } from "../src/plugins/service-betterportal-config-manager/m2mConnections.js";

const connectionString = process.env.BP_CONFIG_TEST_POSTGRES;
const pgTest = (name: string, fn: (t: TestContext) => Promise<void>) => test(name, { skip: !connectionString, timeout: 20000 }, fn);
function fixture(): BetterPortalConfig {
  const tenants = [0, 1].map(index => ({ id: uuidv7(), slug: `tenant-${index}`, title: `Tenant ${index}`,
    services: [0, 1].map(service => ({ id: uuidv7(), serviceId: `org.example.service${service}`, hostname: `https://service${service}.tenant${index}.example`,
      apiKeyHash: `test-hash-${index}-${service}`, createdAt: new Date().toISOString() })) }));
  return BetterPortalConfigSchema.parse({ tenants, apps: tenants.flatMap(tenant => tenant.services.map((service, index) => ({
    id: uuidv7(), tenantId: tenant.id, slug: `app-${index}`, title: `App ${index}`, hostnames: [`app${index}.${tenant.slug}.example`],
    auth: { serviceId: service.id, expectedIssuer: "issuer", expectedAudience: "audience", jwksUri: "https://auth.example/jwks", roles: [] },
    routes: [{ id: uuidv7(), path: "/", serviceId: service.id, viewId: "home", operations: ["home.view"], enabled: true }]
  }))) });
}
async function database(t: TestContext, config = fixture()) {
  const admin = new Pool({ connectionString });
  const schema = `bp_test_${uuidv7().replaceAll("-", "")}`;
  await admin.query(`create schema ${schema}`);
  const url = new URL(connectionString!);
  url.searchParams.set("options", `-csearch_path=${schema} -cstatement_timeout=10000`);
  const scopedUrl = url.toString();
  const pool = new Pool({ connectionString: scopedUrl });
  const stores: PostgresStorage[] = [];
  t.after(async () => {
    await Promise.all(stores.map(store => store.close())); await pool.end();
    await admin.query(`drop schema ${schema} cascade`); await admin.end();
  });
  await pool.query("create table bp_platform_config (id text primary key, config jsonb not null, revision bigint not null default 0, updated_at timestamptz not null default now())");
  await pool.query("insert into bp_platform_config (id, config, revision) values ('default', $1, 4197)", [JSON.stringify(config)]);
  const makeStore = () => { const store = new PostgresStorage({ backend: "postgres", connectionString: scopedUrl }); stores.push(store); return store; };
  return { pool, makeStore, config };
}
function previewConnectionFixture(withAlternate = false) {
  const config = fixture(), sourceTenant = config.tenants[0], sourceApp = config.apps[0];
  sourceApp.routes.push({ id: uuidv7(), path: '/owner', serviceId: sourceTenant.services[1].id,
    viewId: 'home', operations: ['home.view'], enabled: true });
  if (withAlternate) {
    const alternate = { ...sourceTenant.services[1], id: uuidv7(), serviceId: 'org.example.alternate',
      hostname: 'https://alternate.tenant0.example', apiKeyHash: 'test-alternate' };
    sourceTenant.services.push(alternate);
    sourceApp.routes.push({ ...sourceApp.routes[1], id: uuidv7(), path: '/alternate', serviceId: alternate.id });
  }
  const { group } = createPreviewGroup(config, { name: 'Synthetic previews', sourceTenantId: sourceTenant.id,
    sourceAppId: sourceApp.id, expiresInDays: 7 });
  const { deployment } = provisionPreviewDeployment(config, group.id, { key: 'synthetic', hostname: 'preview.example',
    services: sourceTenant.services.map(service => ({ serviceId: service.serviceId!, url: service.hostname.replace('tenant0', 'preview') }))
  }, 'https://config.example');
  const source = deployment.services.find(service => service.serviceId.endsWith('service0'))!;
  const target = deployment.services.find(service => service.serviceId.endsWith('service1'))!;
  for (const service of deployment.services) config.manifestCache.push({
    serviceId: service.instanceId, manifestVersion: '1', fetchedAt: new Date().toISOString(), viewIndex: {},
    m2mRequests: service === source ? [{ id: 'example.read', title: 'Read example', contractId: 'example.read',
      methods: ['POST'], permissions: ['read'], mode: 'delegated' }] : [],
    apiContracts: service === target ? [{ id: 'example.read', title: 'Read example', version: '1', viewId: 'owner.read',
      methods: ['POST'], permissions: ['read'], capabilities: [], modes: ['delegated'] }] : []
  } as never);
  return { config, deployment, source, target };
}

pgTest("simultaneous first preview registrations converge after two ordinary sync requests", async t => {
  const { config, deployment, source, target } = previewConnectionFixture();
  const tenant = config.tenants.find(row => row.id === deployment.tenantId)!;
  const app = config.apps.find(row => row.id === deployment.appId)!;
  // No shared route/menu writes to accidentally serialize the two submissions.
  app.routes = [];
  app.menu = [];
  const manifests = config.manifestCache.splice(0);
  const services = [source, target];
  for (const service of services) {
    tenant.services.find(row => row.id === service.instanceId)!.apiKeyHash = hashApiKey("fixture-" + service.instanceId);
  }
  const { makeStore } = await database(t, config);
  const stores = services.map(() => makeStore());
  await stores[0].initialize();
  await stores[1].initialize();
  let loads = 0;
  let release!: () => void;
  const bothLoaded = new Promise<void>(resolve => { release = resolve; });
  const responses = await Promise.all(services.map(async ({ instanceId }, index) => {
    const router = new H3();
    const store = stores[index];
    registerSyncEndpoint(router as never, store, {
      loadMetadataConfig: async (id, budget) => {
        const snapshot = await store.loadMetadataConfig(id, budget);
        if (++loads <= 2) {
          assert.equal(snapshot.manifestCache.length, 0);
          if (loads === 2) release();
          await bothLoaded;
        }
        return snapshot;
      },
      onManifestUpdated: (snapshot, ids, manifest) => {
        for (const id of ids) reconcilePreviewService(snapshot, id, manifest);
      }
    });
    const { apiContracts, m2mRequests } = manifests.find(row => row.serviceId === instanceId)!;
    return router.fetch(new Request("https://config.example/.well-known/bp/sync/poll", {
      method: "POST", headers: { authorization: "Bearer fixture-" + instanceId, "content-type": "application/json" },
      body: JSON.stringify({ manifestVersion: "1", viewIndex: {}, apiContracts, m2mRequests })
    }));
  }));
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
  const reader = makeStore();
  const saved = await reader.loadConfig();
  assert.deepEqual(new Set(saved.manifestCache.map(row => row.serviceId)), new Set(services.map(row => row.instanceId)));
  assert.deepEqual(saved.m2m.bindings.map(row => [row.enabled, row.appId, row.sourceServiceId, row.targetServiceId]),
    [[true, deployment.appId, source.instanceId, target.instanceId]]);
  assert.equal(loads, 3, "one internal retry reads the first committed manifest");
  const bindingId = saved.m2m.bindings[0].id;
  assert.deepEqual(saved.m2m.grants.map(row => [row.enabled, row.bindingId, row.permissions]), [[true, bindingId, ["read"]]]);
  for (const service of services) {
    const scoped = await reader.getScopedConfig(service.instanceId, "tenant", tenant.id);
    assert.deepEqual(scoped.m2m?.bindings.map(row => row.id), [bindingId]);
  }
});

pgTest("concurrent automatic preview connections retry on a fresh policy revision and preserve revocation", async t => {
  const { config, deployment, source, target } = previewConnectionFixture();
  const { makeStore } = await database(t, config);
  const a = makeStore(), b = makeStore(); await Promise.all([a.initialize(), b.initialize()]);
  const first = await a.loadMetadataConfig(source.instanceId), stale = await b.loadMetadataConfig(target.instanceId);
  assert.equal(reconcilePreviewConnections(first, deployment.id), true);
  assert.equal(reconcilePreviewConnections(stale, deployment.id), true);
  await a.saveConfig(first);
  await assert.rejects(b.saveConfig(stale), ConfigRevisionConflictError,
    'Concurrent automatic approvals must take the existing metadata retry path');
  const fresh = await b.loadMetadataConfig(target.instanceId);
  assert.equal(reconcilePreviewConnections(fresh, deployment.id), false);
  await b.saveConfig(fresh);
  assert.equal(fresh.m2m.bindings.filter(binding => binding.enabled).length, 1);
  const binding = fresh.m2m.bindings.find(row => row.enabled)!;
  assert.equal(revokeM2MConnection(fresh, deployment.appId, binding.id), true);
  await b.saveConfig(fresh);
  const restored = await a.loadMetadataConfig(source.instanceId);
  assert.equal(restored.m2m.bindings.find(row => row.id === binding.id)?.enabled, false);
  assert.equal(reconcilePreviewConnections(restored, deployment.id), false);
  assert.equal(restored.m2m.grants.length, 0);
});

for (const missing of [false, true]) {
  pgTest(`preview approval retries when another provider manifest is ${missing ? "inserted" : "updated"}`, async t => {
    const { config, deployment, source, target } = previewConnectionFixture(true);
    const alternate = deployment.services.find(service => service.serviceId === "org.example.alternate")!;
    if (missing) config.manifestCache = config.manifestCache.filter(row => row.serviceId !== alternate.instanceId);
    const { makeStore } = await database(t, config);
    const a = makeStore(), b = makeStore();
    const stale = await a.loadMetadataConfig(source.instanceId);
    assert.equal(reconcilePreviewConnections(stale, deployment.id), true);
    const update = await b.loadMetadataConfig(alternate.instanceId);
    const provider = update.manifestCache.find(row => row.serviceId === target.instanceId)!;
    update.manifestCache = update.manifestCache.filter(row => row.serviceId !== alternate.instanceId);
    update.manifestCache.push({ ...structuredClone(provider), serviceId: alternate.instanceId });
    await b.saveConfig(update);
    await assert.rejects(a.saveConfig(stale), ConfigRevisionConflictError);
    const fresh = await a.loadMetadataConfig(source.instanceId);
    assert.equal(reconcilePreviewConnections(fresh, deployment.id), false);
    assert.equal(fresh.m2m.bindings.length, 0);
    assert.equal(fresh.m2m.grants.length, 0);
  });
}

for (const removed of ["source request", "target contract"] as const) {
  pgTest(`automatic preview approval retries when its ${removed} changes before save`, async t => {
    const { config, deployment, source, target } = previewConnectionFixture();
    const { makeStore } = await database(t, config);
    const a = makeStore(), b = makeStore();
    const stale = await a.loadMetadataConfig(source.instanceId);
    const update = await b.loadMetadataConfig(target.instanceId);
    assert.equal(reconcilePreviewConnections(stale, deployment.id), true);
    const serviceId = removed === "source request" ? source.instanceId : target.instanceId;
    const manifest = update.manifestCache.find(row => row.serviceId === serviceId)!;
    if (removed === "source request") manifest.m2mRequests = [];
    else manifest.apiContracts = [];
    await b.saveConfig(update);
    await assert.rejects(a.saveConfig(stale), ConfigRevisionConflictError,
      'An approval must fence both concrete manifests used to validate it');
    const fresh = await a.loadMetadataConfig(source.instanceId);
    assert.equal(reconcilePreviewConnections(fresh, deployment.id), false);
    assert.equal(fresh.m2m.bindings.filter(row => row.enabled).length, 0);

    // Read dependencies must not become persistent foreign keys: cache eviction
    // during credential rotation remains valid after a successful approval.
    const restored = await b.loadMetadataConfig(target.instanceId);
    const original = config.manifestCache.find(row => row.serviceId === serviceId)!;
    Object.assign(restored.manifestCache.find(row => row.serviceId === serviceId)!, structuredClone(original));
    await b.saveConfig(restored);
    const approved = await a.loadMetadataConfig(source.instanceId);
    assert.equal(reconcilePreviewConnections(approved, deployment.id), true);
    await a.saveConfig(approved);
    const evicted = await b.loadMetadataConfig(target.instanceId);
    evicted.manifestCache = evicted.manifestCache.filter(row => row.serviceId !== serviceId);
    await b.saveConfig(evicted);
    assert.equal((await a.loadMetadataConfig(source.instanceId)).m2m.bindings.filter(row => row.enabled).length, 1);
  });
}

pgTest("migration preserves independent records, fences legacy writers and resumes without reimporting", async t => {
  const { pool, makeStore, config } = await database(t);
  const a = makeStore(), b = makeStore(); await Promise.all([a.initialize(), b.initialize()]);
  const loaded = await a.loadConfig(); assert.deepEqual([...splitConfig(loaded).keys()], [...splitConfig(config).keys()]);
  assert.deepEqual(loaded.tenants, config.tenants);
  assert.deepEqual(loaded.apps.map(app => [app.id, app.title, app.auth?.roles, app.routes.map(route => [route.id, route.path, route.serviceId])]),
    config.apps.map(app => [app.id, app.title, app.auth?.roles, app.routes.map(route => [route.id, route.path, route.serviceId])]));
  assert.equal((await pool.query("select count(*)::int as count from bp_platform_config_entities where kind = 'apps'")).rows[0].count, 4);
  await assert.rejects(pool.query("update bp_platform_config set revision = revision + 1"), /upgrade all config-manager replicas/);
  await assert.rejects(pool.query("delete from bp_platform_config"), /upgrade all config-manager replicas/);
  loaded.apps[0].title = "After migration"; await a.saveConfig(loaded);
  assert.equal((await makeStore().loadConfig()).apps[0].title, "After migration");
  assert.equal((await pool.query("select revision from bp_platform_config")).rows[0].revision, "4197");
  assert.deepEqual((await pool.query("select version from bp_platform_config_migrations order by version")).rows.map(row => row.version), [1, 2, 3]);
  await assert.rejects(a.saveConfig(structuredClone(loaded)), /must be loaded/);
});
pgTest("stale snapshots of apps in the same and different tenants save without lost updates", async t => {
  const { makeStore, pool } = await database(t);
  const stores = [makeStore(), makeStore(), makeStore()];
  const snapshots = await Promise.all(stores.map(store => store.loadConfig()));
  snapshots.forEach((snapshot, i) => { snapshot.apps[i].title = `Changed ${i}`; });
  await Promise.all(stores.map((store, i) => store.saveConfig(snapshots[i])));
  assert.deepEqual((await makeStore().loadConfig()).apps.slice(0, 3).map(app => app.title), ["Changed 0", "Changed 1", "Changed 2"]);
  assert.equal((await pool.query("select count(*)::int as count from bp_platform_config_outbox")).rows[0].count, 3);
  await stores[0].saveConfig(snapshots[0]);
  assert.equal((await pool.query("select count(*)::int as count from bp_platform_config_outbox")).rows[0].count, 3);
});
pgTest("locking one app does not block adding a role in another app of the same tenant", async t => {
  const { makeStore, pool, config } = await database(t); const store = makeStore(); await store.initialize();
  const blocker = await pool.connect(); await blocker.query("begin");
  await blocker.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["bp_platform_config", "default", entityKey("apps", config.apps[0].id)])]);
  try {
    const handlers = new Map<string, (event: never) => Promise<Response>>();
    registerAdminApiRoutes(Object.fromEntries(["use", "get", "post", "put", "delete"].map(method => [method,
      (path: string, handler: (event: never) => Promise<Response>) => handlers.set(`${method} ${path}`, handler)
    ])) as never, store, {} as never, store.database);
    const response = await handlers.get("post /.well-known/bp/admin/apps/:appId/auth/roles")!({
      context: { params: { appId: config.apps[1].id } }, req: new Request("https://config.example/roles", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "editor", title: "Editor" })
      })
    } as never);
    assert.equal(response.status, 201); assert.equal((await makeStore().loadConfig()).apps[1].auth?.roles[0].id, "editor");
  } finally { await blocker.query("rollback"); blocker.release(); }
});
pgTest("same-app conflicts and delete/recreate cannot overwrite an accepted mutation", async t => {
  const { makeStore } = await database(t); const a = makeStore(), b = makeStore();
  const first = await a.loadConfig(), stale = await b.loadConfig();
  first.apps[0].title = "Winner"; stale.apps[0].title = "Loser"; await a.saveConfig(first);
  await assert.rejects(b.saveConfig(stale), ConfigRevisionConflictError);
  assert.equal((await b.loadConfig()).apps[0].title, "Winner");
  const original = structuredClone(first.apps[0]); first.apps.splice(0, 1); await a.saveConfig(first);
  first.apps.push(original); await a.saveConfig(first); await assert.rejects(b.saveConfig(stale), ConfigRevisionConflictError);
});
pgTest("tenant, service and manifest writes do not conflict with unrelated apps", async t => {
  const { makeStore } = await database(t); const a = makeStore(), b = makeStore();
  const first = await a.loadConfig(), second = await b.loadConfig();
  first.tenants[0].title = "Tenant update"; second.tenants[1].title = "Other tenant update";
  await Promise.all([a.saveConfig(first), b.saveConfig(second)]);
  const serviceEdit = await a.loadConfig(), appEdit = await b.loadConfig();
  serviceEdit.tenants[0].services[0].title = "Service metadata update"; appEdit.apps[1].title = "Other app still saves";
  await a.saveConfig(serviceEdit); await b.saveConfig(appEdit);
  const manifest = await a.loadConfig(), role = await b.loadConfig();
  manifest.manifestCache.push({ serviceId: "org.example.service0", manifestVersion: "1", fetchedAt: new Date().toISOString(), viewIndex: {} } as never);
  role.apps[1].auth!.roles.push({ id: "reader", title: "Reader", permissions: [] });
  await Promise.all([a.saveConfig(manifest), b.saveConfig(role)]);
  assert.equal((await makeStore().loadConfig()).apps[1].auth!.roles[0].id, "reader");
});

pgTest("route pages and writes use app-scoped persisted manifests with a cold replica cache", async t => {
  const config = fixture();
  const app = config.apps[0];
  const service = config.tenants[0].services[0];
  config.manifestCache.push({ serviceId: service.serviceId, manifestVersion: "2", fetchedAt: new Date().toISOString(), viewIndex: {
    "frame.kiosks": { viewId: "frame.kiosks", title: "Kiosks", path: "/kiosks", pathVariants: [], operations: [{
      operationId: "frame.kiosks.read", method: "GET", title: "Kiosks", description: "List kiosks", authRequired: true,
      renderable: true, renderModes: ["page"], dependencies: []
    }] }
  } } as never, { serviceId: config.tenants[1].services[0].id, manifestVersion: "1", fetchedAt: new Date().toISOString(), viewIndex: {} } as never);
  const { makeStore } = await database(t, config);
  const store = makeStore();
  await store.initialize();
  store.loadConfig = async () => { throw new Error("Unexpected whole-platform read"); };
  const cache = getManifestCache() as Map<string, CachedManifest>;
  const original = new Map(cache);
  cache.clear();
  t.after(() => { cache.clear(); for (const [key, value] of original) cache.set(key, value); });

  const page = await readAppPage(store.database, app.id, false, true);
  assert.deepEqual(page.manifestCache?.map(manifest => manifest.serviceId), [service.serviceId]);
  assert.equal(getCachedManifestForService(page, service.id)?.viewIndex["frame.kiosks"].operations[0].renderModes.includes("page"), true);
  const client = await store.database.pool.connect();
  try {
    assert.equal((await readAppEditor(client, store.database, app.id)).manifestCache, undefined);
  } finally { client.release(); }

  const handlers = new Map<string, (event: never) => Promise<Response>>();
  registerAdminApiRoutes(Object.fromEntries(["use", "get", "post", "put", "delete"].map(method => [method,
    (path: string, handler: (event: never) => Promise<Response>) => handlers.set(`${method} ${path}`, handler)
  ])) as never, store, {} as never, store.database);
  const response = await handlers.get("post /.well-known/bp/admin/apps/:appId/routes")!({
    context: { params: { appId: app.id } }, req: new Request("https://config.example/routes", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        serviceId: service.id, viewId: "frame.kiosks", operationId: "frame.kiosks.read", path: "/frame/kiosks", servicePathVariant: "/kiosks", title: "Kiosks"
      })
    })
  } as never);
  assert.equal(response.status, 201, await response.text());
  const saved = await readAppPage(store.database, app.id, false, true);
  const route = saved.apps[0].routes.find(route => route.path === "/frame/kiosks");
  assert.equal(route?.kind, "page");
  assert.equal(route?.targetPath, "/kiosks");
  assert.equal(cache.size, 0);
});

pgTest("shared activation persists API mounts from a previously accepted manifest without another sync", async t => {
  const config = fixture();
  const selected = config.apps[0], sharedId = "cloud.betterportal.frame";
  config.sharedServiceCatalog.push({ id: sharedId, serviceId: sharedId, title: "BetterFrame", baseUrl: "https://frame.example", enabled: true,
    apiKeyHash: "test-only", supportedDeploymentModes: ["self-hosted"], tags: [] });
  config.manifestCache.push({ serviceId: sharedId, manifestVersion: "1", fetchedAt: new Date().toISOString(), viewIndex: {
    "frame.kiosks.pair": { viewId: "frame.kiosks.pair", title: "Pair kiosk", description: "Pair kiosk", path: "/kiosks/pair", pathVariants: [], operations: [{
      operationId: "frame.kiosks.pair.post", method: "POST", title: "Pair kiosk", description: "Pair kiosk", authRequired: true,
      renderable: true, renderModes: ["page"], dependencies: []
    }] }
  } } as never);
  const { makeStore } = await database(t, config);
  const store = makeStore();
  await store.initialize();
  const handlers = new Map<string, (event: never) => Promise<Response>>();
  registerAdminApiRoutes(Object.fromEntries(["use", "get", "post", "put", "delete"].map(method => [method,
    (path: string, handler: (event: never) => Promise<Response>) => handlers.set(`${method} ${path}`, handler)
  ])) as never, store, {} as never, store.database);
  const response = await handlers.get("post /.well-known/bp/admin/shared-services/:sharedServiceId/activations")!({
    context: { params: { sharedServiceId: sharedId } }, req: new Request("https://config.example/activations", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tenantId: selected.tenantId, appId: selected.id })
    })
  } as never);
  assert.equal(response.status, 200, await response.text());
  const fresh = await makeStore().loadConfig();
  const activation = fresh.sharedServiceActivations[0];
  const mounted = fresh.apps[0].routes.find(route => route.serviceId === activation.id);
  assert.equal(mounted?.kind, "api");
  assert.deepEqual(mounted?.operations, ["frame.kiosks.pair.post"]);
  assert.equal(mounted?.enabled, false);
  assert.equal(fresh.apps[1].routes.length, config.apps[1].routes.length);
});
pgTest("cross-entity writes roll back on conflict and foreign keys protect referenced parents", async t => {
  const { makeStore, pool } = await database(t); const a = makeStore(), b = makeStore();
  const first = await a.loadConfig(), stale = await b.loadConfig(); first.apps[0].title = "Accepted"; await a.saveConfig(first);
  stale.apps[0].title = "Rejected"; stale.apps[1].title = "Must roll back";
  await assert.rejects(b.saveConfig(stale), ConfigRevisionConflictError);
  assert.equal((await b.loadConfig()).apps[1].title, "App 1");
  await assert.rejects(pool.query("delete from bp_platform_config_entities where kind = 'tenants'"), /foreign key/);
  const invalid = await b.loadConfig(); invalid.tenants.splice(0, 1);
  await assert.rejects(b.saveConfig(invalid), /missing tenant/);
  assert.equal((await makeStore().loadConfig()).tenants.length, 2);
});
pgTest("concurrent hostname claims cannot create ambiguous frontend routing", async t => {
  const { makeStore } = await database(t); const a = makeStore(), b = makeStore();
  const first = await a.loadConfig(), second = await b.loadConfig();
  first.apps.push({ ...structuredClone(first.apps[0]), id: uuidv7(), slug: "one", hostnames: ["claimed.example"] });
  second.apps.push({ ...structuredClone(second.apps[0]), id: uuidv7(), slug: "two", hostnames: ["claimed.example"] });
  const results = await Promise.allSettled([a.saveConfig(first), b.saveConfig(second)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal((await makeStore().loadConfig()).apps.filter(app => app.hostnames.includes("claimed.example")).length, 1);
});
pgTest("PVE migration freezes effective settings and app edits are independent of source and template", async t => {
  const config = fixture();
  const { group } = createPreviewGroup(config, { name: "PRs", sourceTenantId: config.tenants[0].id, sourceAppId: config.apps[0].id, expiresInDays: 30 });
  group.services.push({ serviceId: "org.example.service0", config: { tenant: { key: "original" }, app: {} } });
  const provision = (key: string) => provisionPreviewDeployment(config, group.id, { key, hostname: `${key}.example`,
    services: [{ serviceId: "org.example.service0", url: `https://service.${key}.example` }] }, "https://config.example").deployment;
  const pveA = provision("pve-a"), pveB = provision("pve-b"); delete pveA.effectiveConfig;
  const { makeStore, pool } = await database(t, config); const a = makeStore(), b = makeStore();
  const original = await a.loadConfig(), sibling = await b.loadConfig();
  const previousRevision = (await b.getScopedConfig(pveA.services[0].instanceId, "tenant", pveA.tenantId)).previewConfig?.revision;
  assert.equal(original.previewEnvironmentDeployments[0].effectiveConfig?.services[0].config.tenant.key, "original");
  original.previewEnvironmentGroups[0].services[0].config.tenant.key = "template changed"; original.apps[0].title = "Source changed";
  await a.saveConfig(original);
  sibling.apps.find(app => app.id === pveA.appId)!.title = "Own PVE app";
  sibling.previewEnvironmentDeployments.find(deployment => deployment.id === pveA.id)!.effectiveConfig!.services[0].config.tenant.key = "own setting";
  await b.saveConfig(sibling);
  const latest = await makeStore().loadConfig();
  assert.equal(latest.previewEnvironmentDeployments.find(deployment => deployment.id === pveA.id)!.effectiveConfig!.services[0].config.tenant.key, "own setting");
  assert.equal(latest.previewEnvironmentDeployments.find(deployment => deployment.id === pveB.id)!.effectiveConfig!.services[0].config.tenant.key, "original");
  const scoped = await b.getScopedConfig(pveA.services[0].instanceId, "tenant", pveA.tenantId);
  assert.equal(scoped.previewConfig?.tenant.key, "own setting");
  assert.notEqual(scoped.previewConfig?.revision, previousRevision);
  await pool.query("delete from bp_platform_config_references where kind = 'previewConfigs' and entity_id = $1", [pveA.id]);
  await pool.query("delete from bp_platform_config_entities where kind = 'previewConfigs' and entity_id = $1", [pveA.id]);
  // A lost/corrupt snapshot must never silently revert to inheriting the template.
  await assert.rejects(makeStore().loadConfig(), /missing its effective configuration/);
});

pgTest("pending action completion rolls back with a stale entity and requires its live lease", async t => {
  const { makeStore, pool } = await database(t); const a = makeStore(), b = makeStore();
  const input = { kind: "setup" as const, key: "setup-test", secretHash: "test-hash", owner: "owner" };
  await a.createPendingAction({ ...input, payload: {}, expiresAt: new Date(Date.now() + 60000).toISOString() });
  assert.equal((await a.claimPendingAction(input)).state, "claimed");
  const original = await a.loadConfig(), stale = await b.loadConfig();
  original.apps[0].title = "Accepted"; stale.apps[0].title = "Rejected"; await a.saveConfig(original);
  const completion = { ...input, result: { ok: true } };
  await assert.rejects(b.completePendingAction(completion, stale), ConfigRevisionConflictError);
  assert.equal((await pool.query("select status from bp_platform_config_actions")).rows[0].status, "processing");
  const fresh = await b.loadConfig(); fresh.apps[0].title = "Completed";
  await b.completePendingAction(completion, fresh);
  assert.equal((await pool.query("select status from bp_platform_config_actions")).rows[0].status, "completed");
  fresh.apps[0].title = "Cannot reuse lease";
  await assert.rejects(b.completePendingAction(completion, fresh), /lease was lost/);
  assert.equal((await makeStore().loadConfig()).apps[0].title, "Completed");
});

pgTest("presence is independent, rotation clears it, and manifests use the PostgreSQL clock", async t => {
  const { makeStore, pool } = await database(t); const a = makeStore(), b = makeStore();
  const initial = await a.loadConfig(); const serviceId = initial.tenants[0].services[0].id;
  await a.touchServiceActivity(serviceId, "lastSeenAt"); await a.touchServiceActivity(serviceId, "lastSyncAt");
  const before = (await pool.query("select revision from bp_platform_config_entities where kind = 'tenantServices' and entity_id = $1", [serviceId])).rows[0].revision;
  assert.ok((await b.loadConfig()).tenants[0].services[0].lastSeenAt);
  const old = await a.loadConfig(); old.manifestCache.push({ serviceId, manifestVersion: "1", fetchedAt: "2099-01-01T00:00:00.000Z", viewIndex: {} } as never);
  await a.saveConfig(old);
  const clock = (await pool.query("select clock_timestamp() as now")).rows[0].now as Date;
  assert.ok(Math.abs(Date.parse(old.manifestCache[0].fetchedAt) - clock.getTime()) < 5000);
  assert.equal((await pool.query("select revision from bp_platform_config_entities where kind = 'tenantServices' and entity_id = $1", [serviceId])).rows[0].revision, before);
  const rotated = await a.loadConfig(); rotated.tenants[0].services[0].apiKeyHash = "rotated";
  await a.saveConfig(rotated); b.invalidate();
  assert.equal((await b.loadConfig()).tenants[0].services[0].lastSyncAt, undefined);
  assert.equal((await pool.query("select count(*)::int as count from bp_platform_config_activity")).rows[0].count, 0);
});

pgTest("migration failure rolls back the cutover and preserves the original config", async t => {
  const invalid = fixture(); invalid.apps[0].tenantId = uuidv7();
  const { makeStore, pool } = await database(t, invalid);
  await assert.rejects(makeStore().initialize(), /missing tenant/);
  assert.deepEqual((await pool.query("select config from bp_platform_config")).rows[0].config, JSON.parse(JSON.stringify(invalid)));
  assert.equal((await pool.query("select to_regclass('bp_platform_config_entities') as name")).rows[0].name, null);
  await pool.query("update bp_platform_config set revision = revision + 1");
});


for (const firstWriter of ["target", "purge"] as const) pgTest(`webhook creation versus service purge preserves references when ${firstWriter} commits first`, async t => {
  const { makeStore, pool } = await database(t);
  const targetStore = makeStore(), purgeStore = makeStore();
  const targetConfig = await targetStore.loadConfig(), purgeConfig = await purgeStore.loadConfig();
  const tenantId = targetConfig.tenants[0].id, serviceId = targetConfig.tenants[0].services[0].id;
  targetConfig.webhooks.targets.push({ id: uuidv7(), tenantId, serviceId, eventId: "changed",
    url: "https://receiver.example/events", secret: "test-only", createdAt: new Date().toISOString(), enabled: true, maxAttempts: 3 });
  purgeServiceReferences(purgeConfig, tenantId, serviceId);
  purgeConfig.tenants[0].services = purgeConfig.tenants[0].services.filter(service => service.id !== serviceId);
  if (firstWriter === "target") {
    await targetStore.saveConfig(targetConfig);
    const refs = await pool.query("select target_kind, target_id from bp_platform_config_references where kind = 'webhookTargets'");
    assert.ok(refs.rows.some(row => row.target_kind === "tenantServices" && row.target_id === serviceId));
    await assert.rejects(purgeStore.saveConfig(purgeConfig), /references missing service/);
    // Reloading and purging again removes both target and service atomically.
    purgeStore.invalidate();
    const retry = await purgeStore.loadConfig();
    purgeServiceReferences(retry, tenantId, serviceId);
    retry.tenants[0].services = retry.tenants[0].services.filter(service => service.id !== serviceId);
    await purgeStore.saveConfig(retry);
  } else {
    await purgeStore.saveConfig(purgeConfig);
    await assert.rejects(targetStore.saveConfig(targetConfig), ConfigRevisionConflictError);
    const retry = await targetStore.loadConfig();
    retry.webhooks.targets.push(targetConfig.webhooks.targets[0]);
    await assert.rejects(targetStore.saveConfig(retry), /references missing service/);
  }
  const latest = await makeStore().loadConfig();
  assert.equal(latest.webhooks.targets.length, 0);
  assert.equal(latest.tenants[0].services.some(service => service.id === serviceId), false);
});


for (const firstWriter of ["manifest", "purge"] as const) pgTest(`manifest-only sync versus service purge is fenced when ${firstWriter} commits first`, async t => {
  const { makeStore, pool } = await database(t);
  const syncStore = makeStore(), purgeStore = makeStore();
  const syncConfig = await syncStore.loadConfig(), purgeConfig = await purgeStore.loadConfig();
  const tenantId = syncConfig.tenants[0].id, serviceId = syncConfig.tenants[0].services[0].id;
  syncConfig.manifestCache.push({ serviceId, manifestVersion: "1", fetchedAt: new Date().toISOString(), viewIndex: {} } as never);
  purgeServiceReferences(purgeConfig, tenantId, serviceId);
  purgeConfig.tenants[0].services = purgeConfig.tenants[0].services.filter(service => service.id !== serviceId);
  if (firstWriter === "manifest") {
    await syncStore.saveConfig(syncConfig);
    const refs = await pool.query("select target_kind, target_id from bp_platform_config_references where kind = 'manifestCache'");
    assert.ok(refs.rows.some(row => row.target_kind === "tenantServices" && row.target_id === serviceId));
    await assert.rejects(purgeStore.saveConfig(purgeConfig), ConfigRevisionConflictError);
    const retry = await purgeStore.loadConfig();
    purgeServiceReferences(retry, tenantId, serviceId);
    retry.tenants[0].services = retry.tenants[0].services.filter(service => service.id !== serviceId);
    await purgeStore.saveConfig(retry);
  } else {
    await purgeStore.saveConfig(purgeConfig);
    await assert.rejects(syncStore.saveConfig(syncConfig), ConfigRevisionConflictError);
  }
  const latest = await makeStore().loadConfig();
  assert.equal(latest.manifestCache.some(entry => entry.serviceId === serviceId), false);
  assert.equal(latest.tenants[0].services.some(service => service.id === serviceId), false);
});

pgTest("service purge removes shell fragment dependencies while preserving unrelated settings", async t => {
  const config = fixture();
  const app = config.apps[0];
  const [removed, retained] = config.tenants[0].services;
  const removedItem = { source: "service" as const, serviceId: removed.id, fragmentId: "removed", targetPath: "/" };
  const retainedItem = { source: "service" as const, serviceId: retained.id, fragmentId: "retained", targetPath: "/" };
  app.shellFragments = {
    [removed.id]: { owned: { mode: "none" } },
    [retained.id]: {
      override: { mode: "override", item: removedItem },
      list: { mode: "items", items: [removedItem, retainedItem, { source: "shell", fragmentId: "local" }] },
      empty: { mode: "items", items: [removedItem] },
      disabled: { mode: "none" },
      kept: { mode: "override", item: retainedItem }
    }
  };
  const { makeStore } = await database(t, config);
  const store = makeStore();
  const loaded = await store.loadConfig();
  const blockers = collectServiceDeleteBlockers(loaded, app.tenantId, removed.id);
  assert.ok(blockers.some(value => value.includes(`shell fragments ${removed.id}`)));
  for (const name of ["override", "list", "empty"]) {
    assert.ok(blockers.some(value => value.includes(`shell fragment ${retained.id}.${name}`)));
  }
  purgeServiceReferences(loaded, app.tenantId, removed.id);
  assert.deepEqual(collectServiceDeleteBlockers(loaded, app.tenantId, removed.id), []);
  loaded.tenants[0].services = loaded.tenants[0].services.filter(service => service.id !== removed.id);
  await store.saveConfig(loaded);
  assert.deepEqual((await makeStore().loadConfig()).apps[0].shellFragments, {
    [retained.id]: {
      list: { mode: "items", items: [retainedItem, { source: "shell", fragmentId: "local" }] },
      empty: { mode: "items", items: [] }, disabled: { mode: "none" },
      kept: { mode: "override", item: retainedItem }
    }
  });
});

for (const entity of ["app", "tenant"] as const) pgTest(`deleting a preview source ${entity} is explicitly blocked before saving`, async t => {
  const config = fixture();
  const source = config.apps[0];
  const { group } = createPreviewGroup(config, { name: "Dependent previews", expiresInDays: 7, sourceTenantId: source.tenantId, sourceAppId: source.id });
  const { makeStore } = await database(t, config);
  const store = makeStore();
  let saves = 0;
  setConfigManagerRouteContext({
    storage: { loadConfig: () => store.loadConfig(), saveConfig: async value => { saves++; await store.saveConfig(value); } },
    serviceBaseUrl: "https://config.example"
  } as Parameters<typeof setConfigManagerRouteContext>[0]);
  const remove = entity === "app" ? deleteApp : deleteTenant;
  const id = entity === "app" ? source.id : source.tenantId;
  await assert.rejects(remove(id), error => {
    assert.equal((error as { statusCode: number }).statusCode, 409);
    assert.match((error as Error).message, /Dependent previews.*Delete those preview groups first/);
    return true;
  });
  assert.equal(saves, 0);
  const unchanged = await store.loadConfig();
  assert.ok(unchanged.apps.some(app => app.id === source.id));
  assert.ok(unchanged.tenants.some(tenant => tenant.id === source.tenantId));
  assert.ok(unchanged.previewEnvironmentGroups.some(candidate => candidate.id === group.id));
  unchanged.previewEnvironmentGroups = [];
  await store.saveConfig(unchanged);
  await remove(id);
  const latest = await store.loadConfig();
  assert.equal(latest.apps.some(app => app.id === source.id), false);
  if (entity === "tenant") assert.equal(latest.tenants.some(tenant => tenant.id === source.tenantId), false);
});

pgTest("relational app data migrates losslessly and old app-document writes are fenced", async t => {
  const config = fixture(); const app = config.apps[0];
  app.auth!.roles = [{ id: "user-pbx-archiver", title: "PBX Archiver User", description: "",
    permissions: [
      { serviceId: app.routes[0].serviceId, viewId: "home", permissions: ["read", "read"] },
      { serviceId: app.routes[0].serviceId, viewId: "home", permissions: ["update"] },
      { serviceId: app.routes[0].serviceId, viewId: "home", permissions: ["read"] }
    ] }];
  app.menu = [{ id: uuidv7(), type: "group", title: "Group", enabled: true, serviceStatus: "show", authStatus: "auto",
    children: [{ id: uuidv7(), type: "link", title: "Home", routeId: app.routes[0].id,
      enabled: true, serviceStatus: "show", authStatus: "auto", children: [] }] }];
  // Existing schema-2 canonicalization already adds these legacy route/auth defaults.
  Object.assign(app.auth!, { loginViewId: "login.index", logoutViewId: "logout.index", refreshViewId: "refresh.index" });
  Object.assign(app.routes[0], { enablement: "enabled", resolvedServicePath: undefined, servicePathVariant: undefined, targetPath: undefined });
  const { makeStore, pool } = await database(t, config);
  const store = makeStore(); await store.initialize();
  const loaded = await store.loadConfig();
  assert.deepEqual(loaded.apps[0], app);
  const row = (await pool.query("select value from bp_platform_config_entities where kind='apps' and entity_id=$1", [app.id])).rows[0].value;
  assert.equal(row.routes, undefined); assert.equal(row.menu, undefined); assert.equal(row.auth.roles, undefined);
  assert.equal((await pool.query("select count(*)::int as n from bp_platform_config_role_grants")).rows[0].n, 3);
  assert.deepEqual((await pool.query("select value from bp_platform_config_app_data_backup where app_id=$1", [app.id])).rows[0].value, JSON.parse(JSON.stringify(app)));
  await assert.rejects(pool.query("update bp_platform_config_entities set value=value where kind='apps'"), /upgrade all config-manager replicas/);
  await makeStore().initialize();
  assert.deepEqual((await makeStore().loadConfig()).apps[0], app);
});

pgTest("replicas read committed roles and grants without broadcasts, and unrelated edits survive", async t => {
  const { makeStore, pool, config } = await database(t);
  const a = makeStore(), b = makeStore(); await Promise.all([a.initialize(), b.initialize()]);
  const appId = config.apps[0].id;
  await b.loadConfig();
  const revision = (await pool.query("select revision from bp_platform_config_entities where kind='apps' and entity_id=$1", [appId])).rows[0].revision;
  await Promise.all([
    a.mutateApp(appId, async data => { data.apps[0].auth!.roles.push({ id: "reader", title: "Reader",
      permissions: [{ serviceId: data.apps[0].routes[0].serviceId, viewId: "home", permissions: ["read"] }] }); }),
    b.mutateApp(appId, async data => { data.apps[0].routes[0].title = "Updated route"; })
  ]);
  for (const store of [a, b, makeStore(), a, b]) {
    const app = (await store.loadConfig()).apps[0];
    assert.equal(app.auth!.roles[0].id, "reader");
    assert.deepEqual(app.auth!.roles[0].permissions[0].permissions, ["read"]);
    assert.equal(app.routes[0].title, "Updated route");
  }
  assert.equal((await pool.query("select revision from bp_platform_config_entities where kind='apps' and entity_id=$1", [appId])).rows[0].revision, revision);
  const stale = await a.loadConfig();
  await b.mutateApp(appId, async data => { data.apps[0].auth!.roles[0].permissions[0].permissions.push("update"); });
  stale.apps[0].routes[0].title = "Background route sync";
  await a.saveConfig(stale);
  assert.deepEqual((await b.loadConfig()).apps[0].auth!.roles[0].permissions[0].permissions, ["read", "update"]);
});

pgTest("one outbox worker broadcasts grants and revocations to four replica caches and service streams", async t => {
  const config = fixture();
  const appId = config.apps[0].id;
  const tenantId = config.apps[0].tenantId;
  const serviceId = config.tenants[0].services[0].id;
  const apiKey = "local-replica-sync-test-key";
  config.tenants[0].services[0].apiKeyHash = hashApiKey(apiKey);
  const pair = generateKeyPair();
  config.apps[0].auth!.publicKeys = { keys: [publicKeyToJwk(pair.publicKeyPem, pair.kid)] };
  const { pool, makeStore } = await database(t, config);
  const stores = [makeStore(), makeStore(), makeStore(), makeStore()];
  await Promise.all(stores.map(store => store.initialize()));
  const errors: unknown[] = [];
  const obs = { trace: {}, log: { warn(message: string) { errors.push(message); }, debug() {} } };
  const plugins: any[] = [];
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  try {
    for (const [index, store] of stores.entries()) {
      // Real deployments have separate process-local BSB transports.
      const listeners = new Map<string, Array<(obs: unknown, input: unknown) => Promise<void>>>();
      const bus = {
        async onBroadcast(_context: unknown, _trace: unknown, plugin: string, event: string, listener: (obs: unknown, input: unknown) => Promise<void>) {
          const key = `${plugin}:${event}`;
          const handlers = listeners.get(key) ?? [];
          handlers.push(listener);
          listeners.set(key, handlers);
        },
        async emitBroadcast(_trace: unknown, plugin: string, event: string, ...args: unknown[]) {
          await Promise.all((listeners.get(`${plugin}:${event}`) ?? []).map(listener => (listener as any)(obs, ...args)));
        }
      };
      const plugin = Object.create(ConfigManagerPlugin.prototype) as any;
      const client = new BetterportalConfigManagerClient({ _clients: [] } as never);
      Object.assign(client, { events: new PluginEvents("development", bus as never, client as never, client.__clientEventSchemas!, undefined as never) });
      Object.assign(plugin, {
        storage: store, postgresStorage: store, selfClient: client, workerId: `worker-${index}`,
        authCacheGeneration: 0, authConfigCache: new Map(),
        events: new PluginEvents("development", bus as never, { pluginName: client.pluginName } as never, ConfigManagerPlugin.EventSchemas, undefined as never)
      });
      plugins.push(plugin);
      await plugin.subscribeConfigChanges(obs);
      const app = new H3();
      registerSyncEndpoint(app, store);
      const response = await app.request("/.well-known/bp/sync", { headers: { authorization: `Bearer ${apiKey}` } });
      assert.equal(response.status, 200);
      readers.push(response.body!.getReader());
    }
    const readRoles = async (reader: ReadableStreamDefaultReader<Uint8Array>, expected: unknown) => {
      for (let frame = 0; frame < 10; frame++) {
        const chunk = new TextDecoder().decode((await reader.read()).value);
        assert.match(chunk, /event: config/);
        const scoped = JSON.parse(chunk.split("data: ")[1]);
        const roles = scoped.apps.find((app: { id: string }) => app.id === appId).auth.roles;
        if (isDeepStrictEqual(roles, expected)) return roles;
      }
      assert.fail("expected role update was not delivered");
    };
    const defaults = [{ id: "default", title: "Default", permissions: [] }];
    assert.deepEqual(await Promise.all(readers.map(reader => readRoles(reader, defaults))), stores.map(() => defaults));
    const grant = { id: "admin", title: "Admin", permissions: [{ serviceId, viewId: "frame.layouts", permissions: ["read", "create", "update", "delete"] }] };
    for (const [index, roles] of [[0, [grant]], [1, []]] as const) {
      await stores[index].mutateApp(appId, async data => { data.apps[0].auth!.roles = structuredClone([...roles]); });
      const worker = plugins[index];
      worker.startOutbox(obs);
      await worker.outboxDrain;
      clearInterval(worker.outboxTimer);
      assert.deepEqual(errors, []);
      const expectedRoles = [...defaults, ...roles];
      assert.deepEqual(await Promise.all(readers.map(reader => readRoles(reader, expectedRoles))), stores.map(() => expectedRoles));
      const deadline = Date.now() + 5000;
      while (plugins.some(plugin => !isDeepStrictEqual(plugin.authConfigCache.get(`${tenantId}::${appId}`).auth.roles, expectedRoles))) {
        assert.ok(Date.now() < deadline, "replica verifier caches did not converge");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal((await pool.query("select count(*)::int as count from bp_platform_config_outbox")).rows[0].count, 0);
    }
    assert.deepEqual(errors, []);
  } finally {
    await Promise.all(readers.map(reader => reader.cancel().catch(() => {})));
    for (const plugin of plugins) {
      clearInterval(plugin.outboxTimer);
      await plugin.outboxDrain;
      await plugin.configChanges.close();
    }
  }
});

pgTest("role POST transactions preserve concurrent roles and reject duplicates", async t => {
  const { makeStore, config } = await database(t);
  const stores = [makeStore(), makeStore()];
  await Promise.all(stores.map(store => store.initialize()));
  const handlers = stores.map(store => {
    const routes = new Map<string, (event: never) => Promise<Response>>();
    registerAdminApiRoutes(Object.fromEntries(["use", "get", "post", "put", "delete"].map(method => [method,
      (path: string, handler: (event: never) => Promise<Response>) => routes.set(method + " " + path, handler)
    ])) as never, store, {} as never, store.database);
    return routes.get("post /.well-known/bp/admin/apps/:appId/auth/roles")!;
  });
  const call = (index: number, id: string) => handlers[index]({
    context: { params: { appId: config.apps[0].id } },
    req: new Request("https://config.example/roles", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ id, title: "PBX Archiver User", description: "" }) })
  } as never);
  const responses = await Promise.all([call(0, "user-pbx-archiver"), call(1, "reader")]);
  assert.deepEqual(responses.map(response => response.status), [201, 201]);
  assert.equal((await call(1, "user-pbx-archiver")).status, 409);
  assert.deepEqual((await makeStore().loadConfig()).apps[0].auth!.roles.map(role => role.id).sort(), ["reader", "user-pbx-archiver"]);
});

pgTest("menu foreign keys prevent dangling routes and failed app transactions roll back", async t => {
  const { makeStore, config } = await database(t); const store = makeStore(); await store.initialize();
  const appId = config.apps[0].id;
  await store.mutateApp(appId, async data => { data.apps[0].menu.push({ id: uuidv7(), type: "link", routeId: data.apps[0].routes[0].id,
    enabled: true, serviceStatus: "show", authStatus: "auto", children: [] }); });
  await assert.rejects(store.mutateApp(appId, async data => { data.apps[0].routes = []; }));
  assert.equal((await store.loadConfig()).apps[0].routes.length, 1);
  await assert.rejects(store.mutateApp(appId, async data => {
    data.apps[0].auth!.roles.push({ id: "never-committed", title: "No", permissions: [] });
    throw new Error("cancel");
  }), /cancel/);
  assert.equal((await store.loadConfig()).apps[0].auth!.roles.length, 0);
});

pgTest("stale snapshot replacement cannot delete newly committed app data", async t => {
  const source = fixture(); source.apps[0].routes = [];
  const { makeStore, config } = await database(t, source); const a = makeStore(), b = makeStore();
  const stale = await a.loadConfig();
  await b.mutateApp(config.apps[0].id, async data => {
    data.apps[0].auth!.roles.push({ id: "new-role", title: "New", permissions: [] });
  });
  stale.apps.shift();
  await assert.rejects(a.saveConfig(stale), /App data changed concurrently/);
  assert.equal((await b.loadConfig()).apps[0].auth!.roles[0].id, "new-role");
});

pgTest("failed relational constraints roll back all app row changes", async t => {
  const { makeStore, config } = await database(t); const store = makeStore();
  await store.initialize();
  await assert.rejects(store.mutateApp(config.apps[0].id, async data => {
    data.apps[0].auth!.roles.push({ id: "not-saved", title: "No", permissions: [] });
    data.apps[0].routes.push({ ...data.apps[0].routes[0], id: uuidv7() });
  }));
  const app = (await store.loadConfig()).apps[0];
  assert.equal(app.auth!.roles.length, 0);
  assert.equal(app.routes.length, 1);
});

pgTest("operational transactions cannot bypass versioned settings", async t => {
  const { makeStore, config } = await database(t); const store = makeStore();
  await assert.rejects(store.mutateApp(config.apps[0].id, async data => { data.apps[0].hostnames = ["other.example"]; }),
    /cannot change versioned app settings/);
  assert.deepEqual((await store.loadConfig()).apps[0].hostnames, config.apps[0].hostnames);
});

pgTest("stale role deletion cannot cascade away newly committed grants", async t => {
  const source = fixture();
  source.apps[0].auth!.roles.push({ id: "reader", title: "Reader", permissions: [] });
  const { makeStore, config } = await database(t, source); const a = makeStore(), b = makeStore();
  const stale = await a.loadConfig();
  await b.mutateApp(config.apps[0].id, async data => {
    data.apps[0].auth!.roles[0].permissions.push({ serviceId: data.apps[0].routes[0].serviceId, viewId: "home", permissions: ["read"] });
  });
  stale.apps[0].auth!.roles = [];
  await assert.rejects(a.saveConfig(stale), /App data changed concurrently/);
  assert.deepEqual((await b.loadConfig()).apps[0].auth!.roles[0].permissions[0].permissions, ["read"]);
});

pgTest("credential lookup reads only services and sees rotation, disablement and tenant state across replicas", async t => {
  const config = fixture();
  config.apps = []; // Credential disablement must not leave mounted app dependencies.
  config.tenants[0].services[0].apiKeyHash = hashApiKey("tenant-key");
  config.platformServices.push({ id: uuidv7(), title: "Platform", hostname: "https://platform.example",
    createdAt: new Date().toISOString(), enabled: true, capabilities: [], apiKeyHash: hashApiKey("platform-key") });
  config.sharedServiceCatalog.push({ id: uuidv7(), title: "Shared", baseUrl: "https://shared.example",
    supportedDeploymentModes: [], owner: "bp", tags: [], enabled: true, apiKeyHash: hashApiKey("shared-key") });
  const { makeStore } = await database(t, config);
  const reader = makeStore(), writer = makeStore();
  await Promise.all([reader.initialize(), writer.initialize()]);
  reader.loadConfig = async () => { throw new Error("Credential lookup must not load the full config"); };
  assert.equal((await reader.validateApiKey("tenant-key"))?.tenantId, config.tenants[0].id);
  assert.equal((await reader.validateApiKey("platform-key"))?.serviceId, config.platformServices[0].id);
  assert.equal((await reader.validateApiKey("shared-key"))?.serviceId, config.sharedServiceCatalog[0].id);
  assert.equal(await reader.validateApiKey("unknown-key"), null);
  let current = await writer.loadConfig();
  current.tenants[0].services[0].apiKeyHash = hashApiKey("rotated-key");
  current.platformServices[0].enabled = false;
  current.sharedServiceCatalog[0].enabled = false;
  await writer.saveConfig(current);
  assert.equal(await reader.validateApiKey("tenant-key"), null);
  assert.equal(await reader.validateApiKey("platform-key"), null);
  assert.equal(await reader.validateApiKey("shared-key"), null);
  assert.equal((await reader.validateApiKey("rotated-key"))?.serviceId, config.tenants[0].services[0].id);
  current = await writer.loadConfig(); current.tenants[0].active = false; await writer.saveConfig(current);
  assert.equal(await reader.validateApiKey("rotated-key"), null);
  current = await writer.loadConfig(); current.tenants[0].active = true;
  current.tenants[0].services[0].enabled = false; await writer.saveConfig(current);
  assert.equal(await reader.validateApiKey("rotated-key"), null);
});

pgTest("app edits revalidate service enablement after taking dependency locks", async t => {
  const config = fixture();
  const serviceId = uuidv7(), routeId = uuidv7(), appId = config.apps[0].id;
  config.tenants[0].services.push({ ...config.tenants[0].services[0], id: serviceId, hostname: "https://new.example" });
  const { makeStore, pool } = await database(t, config);
  const editor = makeStore(), disabler = makeStore();
  await Promise.all([editor.initialize(), disabler.initialize()]);
  const disabled = await disabler.loadConfig();
  disabled.tenants[0].services[2].enabled = false;
  const reached = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const edit = editor.mutateApp(appId, async data => {
    data.apps[0].routes.push({ ...data.apps[0].routes[0], id: routeId, path: "/new", serviceId });
    reached.resolve();
    await resume.promise;
  });
  const rejected = assert.rejects(edit, /unavailable service instance/);
  try {
    await reached.promise;
    await disabler.saveConfig(disabled);
  } finally { resume.resolve(); }
  await rejected;
  assert.equal((await editor.loadConfig()).apps[0].routes.some(route => route.id === routeId), false);
  assert.equal((await pool.query("select count(*)::int as n from bp_platform_config_outbox")).rows[0].n, 1);
  const enabled = await disabler.loadConfig(); enabled.tenants[0].services[2].enabled = true;
  await disabler.saveConfig(enabled);
  await editor.mutateApp(appId, async data => {
    data.apps[0].routes.push({ ...data.apps[0].routes[0], id: routeId, path: "/new", serviceId });
  });
  assert.equal((await editor.loadConfig()).apps[0].routes.some(route => route.id === routeId), true);
});

pgTest("API routes sharing a path migrate without losing operations and survive restart", async t => {
  const config = fixture(), app = config.apps[0];
  const path = "/_bp/service/org.betterportal.config-manager/tenants";
  app.routes.push(...(["api", "page"] as const).map((kind, i) => ({ ...app.routes[0],
    id: uuidv7(), kind, path, viewId: `tenants-${i}`, operations: [i ? "tenants.create" : "tenants.list"] })));
  const { makeStore, pool } = await database(t, config);
  const store = makeStore(); await store.initialize();
  const loaded = (await store.loadConfig()).apps[0];
  assert.deepEqual(loaded.routes.map(({ id, kind, path, viewId, operations }) => ({ id, kind, path, viewId, operations })),
    app.routes.map(({ id, kind, path, viewId, operations }) => ({ id, kind, path, viewId, operations })));
  const backup = (await pool.query("select value from bp_platform_config_app_data_backup where app_id=$1", [app.id])).rows[0].value;
  assert.deepEqual(JSON.parse(JSON.stringify(loaded.routes)), backup.routes);
  await makeStore().initialize();
  assert.deepEqual((await makeStore().loadConfig()).apps[0].routes, loaded.routes);
  await store.mutateApp(app.id, async data => {
    data.apps[0].routes.push({ ...data.apps[0].routes[1], id: uuidv7(), operations: ["tenants.delete"] });
  });
  assert.equal((await store.loadConfig()).apps[0].routes.length, 4);
});

pgTest("existing schema 3 drops API path uniqueness while preserving page uniqueness", async t => {
  const config = fixture(), app = config.apps[0];
  app.routes.push({ ...app.routes[0], id: uuidv7(), kind: "api", path: "/api/tenants", operations: ["tenants.list"] });
  const { makeStore, pool } = await database(t, config);
  await makeStore().initialize();
  // Reproduce the 10.6.29 schema after a successful migration without duplicate API paths.
  await pool.query("update bp_platform_config_routes set path_key=path where path_key is null");
  await pool.query("alter table bp_platform_config_routes alter column path_key set not null");
  const store = makeStore(); await store.initialize();
  await store.mutateApp(app.id, async data => {
    data.apps[0].routes.push({ ...data.apps[0].routes[1], id: uuidv7(), operations: ["tenants.create"] });
  });
  assert.equal((await store.loadConfig()).apps[0].routes.length, 3);
  await assert.rejects(store.mutateApp(app.id, async data => {
    data.apps[0].routes.push({ ...data.apps[0].routes[0], id: uuidv7() });
  }), /unique constraint/);
});

pgTest("read-only page snapshots stay fresh and cannot be submitted as writable snapshots", async t => {
  const { makeStore, config } = await database(t);
  const reader = makeStore(), writer = makeStore();
  const original = await reader.loadConfig({ readOnly: true });
  assert.deepEqual(original, await reader.loadConfig());
  await assert.rejects(reader.saveConfig(original), /must be loaded/);
  await writer.mutateApp(config.apps[0].id, async current => {
    current.apps[0].auth!.roles.push({ id: "fresh-role", title: "Fresh role", permissions: [] });
  });
  const current = await reader.loadConfig({ readOnly: true });
  assert.equal(current.apps[0].auth!.roles[0].id, "fresh-role");
  assert.equal(original.apps[0].auth!.roles.length, 0);
});

pgTest("scoped sync reads see grants and revocations committed by another replica without mutating earlier snapshots", async t => {
  const { makeStore, config } = await database(t);
  const reader = makeStore(), writer = makeStore();
  const tenantId = config.tenants[0].id, serviceId = config.tenants[0].services[0].id, appId = config.apps[0].id;
  const read = () => reader.getScopedConfig(serviceId, "tenant", tenantId);
  const roles = (snapshot: Awaited<ReturnType<typeof read>>) => snapshot.apps.find(app => app.id === appId)!.auth!.roles;
  const defaults = [{ id: "default", title: "Default", permissions: [] }];
  const original = await read();
  await writer.mutateApp(appId, async current => {
    current.apps[0].auth!.roles.push({ id: "reader", title: "Reader", permissions: [{ serviceId, viewId: "home", permissions: ["read"] }] });
  });
  const granted = await read();
  assert.deepEqual(roles(granted).find(role => role.id === "reader")?.permissions[0].permissions, ["read"]);
  await writer.mutateApp(appId, async current => { current.apps[0].auth!.roles = []; });
  const revoked = await read();
  assert.deepEqual(roles(revoked), defaults);
  assert.deepEqual(roles(original), defaults);
  assert.equal(roles(granted).length, 2);
});

pgTest("direct app operations isolate rows, roll back invalid references and never load a platform snapshot", async t => {
  const { pool, makeStore, config } = await database(t);
  const databaseOwner = makeStore();
  await databaseOwner.initialize();
  databaseOwner.loadConfig = async () => { throw new Error("Unexpected whole-platform read"); };
  databaseOwner.saveConfig = async () => { throw new Error("Unexpected whole-platform write"); };
  const db = databaseOwner.database;
  const [first, second] = config.apps;
  const menuId = uuidv7();
  await Promise.all([
    editAppRows(db, first.id, undefined, async data => {
      assert.deepEqual(data.apps.map(app => app.id), [first.id]);
      assert.equal(data.tenants.length, 1);
      data.apps[0].menu.push({ id: menuId, type: "link", routeId: first.routes[0].id,
        enabled: true, authStatus: "auto", serviceStatus: "show", children: [] });
    }),
    editAppRows(db, second.id, undefined, async data => {
      data.apps[0].auth!.roles.push({ id: "reader", title: "Reader", permissions: [] });
    })
  ]);
  const client = await db.pool.connect();
  try {
    assert.equal((await readAppEditor(client, db, first.id)).apps[0].menu[0].id, menuId);
    assert.equal((await readAppEditor(client, db, second.id)).apps[0].auth!.roles[0].id, "reader");
  } finally { client.release(); }
  const count = async () => (await pool.query("select count(*)::int as n from bp_platform_config_outbox")).rows[0].n;
  const notified = await count();
  await assert.rejects(editAppRows(db, first.id, undefined, async data => {
    data.apps[0].menu[0].routeId = second.routes[0].id;
  }), /foreign key/i);
  assert.equal(await count(), notified, "rollback must not notify");
  await editAppRows(db, first.id, undefined, async data => { data.apps[0].menu[0].title = "Renamed"; });
  const result = await pool.query("select title,route_id from bp_platform_config_menu_items where app_id=$1 and id=$2", [first.id, menuId]);
  assert.equal(result.rows[0].title, "Renamed");
  assert.equal(result.rows[0].route_id, first.routes[0].id);
});

pgTest("request resolution and auth cache reads exclude unrelated operational collections", async t => {
  const config = fixture();
  const selected = config.apps[0];
  config.configManagement.adminTenantId = selected.tenantId;
  config.configManagement.managementAppId = selected.id;
  const { makeStore } = await database(t, config);
  const owner = makeStore(); await owner.initialize();
  owner.loadConfig = async () => { throw new Error("Unexpected full snapshot"); };
  const request = await readRequestConfig(owner.database, new Headers({ host: selected.hostnames[0] }));
  assert.deepEqual(request.apps.map(app => app.id), [selected.id]);
  assert.equal(request.apps[0].routes[0].id, selected.routes[0].id);
  assert.equal(request.apps[0].auth!.roles.some(role => role.id === "*"), true);
  assert.equal(request.previewEnvironmentDeployments.length, 0);
  const directory = await readDirectory(owner.database);
  assert.equal(directory.apps.length, config.apps.length);
  assert.equal(directory.apps.every(app => !app.routes.length && !app.menu.length), true);
  assert.equal(directory.tenants[0].services.length, config.tenants[0].services.length);
  const tenantPage = await readTenantPage(owner.database);
  assert.equal(tenantPage.apps[0].routes.length, selected.routes.length);
  assert.equal(tenantPage.apps[0].routes[0].path, selected.routes[0].path);
  assert.equal(tenantPage.apps.every(app => !app.menu.length && !app.auth?.roles.length), true);
  const cache = await readCacheData(owner.database);
  assert.equal(cache.apps.length, config.apps.length);
  assert.equal(cache.apps.every(app => !app.routes.length && !app.menu.length), true);
  assert.equal(cache.apps[0].auth!.roles.some(role => role.id === "*"), true);
});

pgTest("tenant setup list reads only compatible persisted shell summaries", async t => {
  const config = fixture();
  const [shell, content] = config.tenants[0].services;
  config.apps[0].shell = { serviceId: shell.id };
  const manifest = { manifestVersion: "1", fetchedAt: new Date().toISOString(), viewIndex: {} };
  const { makeStore } = await database(t, BetterPortalConfigSchema.parse({ ...config, manifestCache: [
    { ...manifest, serviceId: shell.id, capabilities: ["theme.setup.embedded.v1"],
      shell: { service: "embedded", renderer: "bootstrap5" } },
    { ...manifest, serviceId: content.id }
  ] }));
  const owner = makeStore();
  await owner.initialize();
  const { manifestCache } = await readTenantPage(owner.database);
  assert.deepEqual(manifestCache.map(entry => entry.serviceId), [shell.id]);
  assert.deepEqual(manifestCache[0].capabilities, ["theme.setup.embedded.v1"]);
  assert.equal(manifestCache[0].shell?.renderer, "bootstrap5");
  assert.deepEqual(manifestCache[0].viewIndex, {});
});

pgTest("request resolution retains shared shell catalog and plugin manifest aliases", async t => {
  for (const manifestAlias of ["catalog", "plugin"]) {
    const config = fixture();
    const app = config.apps[0], sharedId = uuidv7(), activationId = uuidv7();
    config.configManagement.adminTenantId = app.tenantId;
    config.configManagement.managementAppId = app.id;
    config.sharedServiceCatalog.push({ id: sharedId, serviceId: "org.example.shell", title: "Shared shell",
      baseUrl: "https://shell.example", apiKeyHash: "test-only", enabled: true, tags: [] });
    config.sharedServiceActivations.push({ id: activationId, sharedServiceId: sharedId, tenantId: app.tenantId,
      appId: app.id, enabled: true, activatedAt: new Date().toISOString() });
    app.shell = { serviceId: activationId };
    config.manifestCache.push({ serviceId: manifestAlias === "catalog" ? sharedId : "org.example.shell",
      manifestVersion: "1", fetchedAt: new Date().toISOString(), viewIndex: {},
      shell: { service: "org.example.shell", renderer: "bootstrap1" } } as never);
    const { makeStore } = await database(t, BetterPortalConfigSchema.parse(config));
    const owner = makeStore(); await owner.initialize();
    owner.loadConfig = async () => { throw new Error("Unexpected full snapshot"); };
    const headers = new Headers({ host: app.hostnames[0] });
    const data = await readRequestConfig(owner.database, headers);
    assert.deepEqual(resolveEmbeddedRequestContext(data, headers)?.app.shell,
      { serviceId: activationId, service: "org.example.shell", renderer: "bootstrap1" });
  }
});

pgTest("an allocation added during an app edit cannot bypass dependency locks", async t => {
  const { makeStore, config, pool } = await database(t);
  const editor = makeStore(), registry = makeStore();
  await editor.initialize(); await registry.initialize();
  const appId = config.apps[0].id, serviceId = uuidv7();
  await assert.rejects(editAppRows(editor.database, appId, undefined, async data => {
    const registration = await registry.loadConfig();
    registration.tenants[0].services.push({ ...registration.tenants[0].services[0], id: serviceId,
      serviceId: "org.example.new", hostname: "https://new.example", apiKeyHash: "new-test-only" });
    await registry.saveConfig(registration);
    data.apps[0].routes.push({ ...data.apps[0].routes[0], id: uuidv7(), serviceId, path: "/new" });
  }), /App data changed concurrently/);
  assert.equal((await pool.query("select count(*)::int as count from bp_platform_config_routes where service_id=$1", [serviceId])).rows[0].count, 0);
  await editAppRows(editor.database, appId, undefined, async data => {
    data.apps[0].routes.push({ ...data.apps[0].routes[0], id: uuidv7(), serviceId, path: "/new" });
  });
  assert.equal((await pool.query(`select count(*)::int as count from bp_platform_config_references
    where kind='apps' and entity_id=$1 and target_kind='tenantServices' and target_id=$2`, [appId, serviceId])).rows[0].count, 1);
});

pgTest("menu edits preserve unavailable auth and shell dependency protections", async t => {
  for (const dependency of ["auth", "shell"] as const) {
    const config = fixture(), app = config.apps[0], serviceId = config.tenants[0].services[1].id;
    if (dependency === "auth") app.auth!.serviceId = serviceId;
    else app.shell = { serviceId };
    const { makeStore, pool } = await database(t, config);
    const editor = makeStore(); await editor.initialize();
    await pool.query(`update bp_platform_config_entities set value=jsonb_set(value,'{enabled}','false')
      where kind='tenantServices' and entity_id=$1`, [serviceId]);
    await assert.rejects(editAppRows(editor.database, app.id, undefined, async data => {
      data.apps[0].menu.push({ id: uuidv7(), type: "group", title: "Menu", enabled: true,
        serviceStatus: "show", authStatus: "auto", children: [] });
    }), /App references an unavailable service/);
    assert.equal((await pool.query("select count(*)::int as count from bp_platform_config_menu_items where app_id=$1", [app.id])).rows[0].count, 0);
    assert.equal((await pool.query(`select count(*)::int as count from bp_platform_config_references
      where kind='apps' and entity_id=$1 and target_kind='tenantServices' and target_id=$2`, [app.id, serviceId])).rows[0].count, 1);
  }
});

pgTest("config notifications retry failed reads and reconnect with a fresh snapshot", async t => {
  const { makeStore, pool, config } = await database(t);
  const reader = makeStore(), writer = makeStore();
  await Promise.all([reader.initialize(), writer.initialize()]);
  let roles: string[] = [], fail = false;
  const errors: unknown[] = [];
  const subscription = await reader.subscribeChanges(async () => {
    if (fail) { fail = false; throw new Error("temporary projection failure"); }
    roles = (await reader.loadConfig()).apps[0].auth!.roles.map(role => role.id);
  }, error => errors.push(error));
  t.after(() => subscription.close());
  const waitFor = async (predicate: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, "notification recovery timed out");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  fail = true;
  await writer.mutateApp(config.apps[0].id, async data => {
    data.apps[0].auth!.roles = [{ id: "admin", title: "Admin", permissions: [] }];
  });
  await writer.publishChange();
  await waitFor(() => roles.includes("admin"));
  assert.match(String(errors[0]), /temporary projection failure/);
  const oldClient = (subscription as any).client;
  await pool.query("select pg_terminate_backend($1)", [oldClient.processID]);
  await writer.mutateApp(config.apps[0].id, async data => { data.apps[0].auth!.roles = []; });
  // No notification: the reconnect itself must catch a commit made while offline.
  await waitFor(() => roles.length === 0);
  assert.notEqual((subscription as any).client, oldClient);
  await subscription.close();
  assert.equal((subscription as any).client, undefined);
});

pgTest("a blocked sync transaction expires without delaying unrelated writes or committing after its deadline", async t => {
  const { pool, makeStore } = await database(t);
  const a = makeStore(), b = makeStore();
  const [first, second] = await Promise.all([a.loadConfig(), b.loadConfig()]);
  const blocker = await pool.connect();
  await blocker.query("begin");
  await blocker.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
    JSON.stringify(["bp_platform_config", "default", entityKey("tenants", first.tenants[0].id)])
  ]);
  first.tenants[0].title = "Expired edit";
  second.tenants[1].title = "Independent edit";
  try {
    const started = Date.now();
    const results = await Promise.allSettled([
      a.saveConfig(first, { budget: { deadline: started + 250, signal: AbortSignal.timeout(250) } }),
      b.saveConfig(second)
    ]);
    t.diagnostic('Concurrent writes completed in ' + (Date.now() - started) + ' ms');
    assert.ok(Date.now() - started < 2000, "database work must release the writer within its request budget");
    assert.equal(results[0].status, "rejected");
    assert.equal(results[1].status, "fulfilled");
  } finally { await blocker.query("rollback"); blocker.release(); }
  const saved = await a.loadConfig();
  assert.equal(saved.tenants[0].title, "Tenant 0");
  assert.equal(saved.tenants[1].title, "Independent edit");
});

pgTest("concurrent bootstrap recovers while a cancelled writer's PostgreSQL lock is still held", async t => {
  const config = fixture();
  const services = config.tenants.flatMap(tenant => tenant.services);
  services.forEach((service, i) => { service.apiKeyHash = hashApiKey("bootstrap-" + i); });
  const { pool, makeStore } = await database(t, config);
  const store = makeStore();
  await store.initialize();
  const app = new H3();
  const plugin = Object.create(ConfigManagerPlugin.prototype);
  const decorated = plugin.withChangeBroadcasts(store, {}, { backend: "postgres" });
  for (const method of ["loadConfig", "getScopedConfig", "validateApiKey"] as const) {
    const spy = t.mock.method(store, method);
    // Bind after installing the spy, just as plugin initialization binds the store.
    const facade = plugin.withChangeBroadcasts(store, {}, { backend: "postgres" });
    const budget = { signal: AbortSignal.timeout(1000), deadline: Date.now() + 1000 };
    if (method === "loadConfig") await facade.loadConfig({ budget });
    else if (method === "getScopedConfig") await facade.getScopedConfig(services[0].id, "tenant", config.tenants[0].id, budget);
    else await facade.validateApiKey("bootstrap-0", budget);
    assert.equal(method === "loadConfig" ? spy.mock.calls[0].arguments[0].budget : spy.mock.calls[0].arguments.at(-1), budget);
    spy.mock.restore();
  }
  registerSyncEndpoint(app as never, decorated);
  const submit = (index: number, signal?: AbortSignal) => app.fetch(new Request("https://config.example/.well-known/bp/sync/poll", {
    method: "POST", signal, headers: { authorization: "Bearer bootstrap-" + index, "content-type": "application/json" },
    body: JSON.stringify({ viewIndex: {}, manifestVersion: "1" })
  }));
  const blocker = await pool.connect();
  await blocker.query("begin");
  const pid = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
  await blocker.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
    JSON.stringify(["bp_platform_config", "default", entityKey("manifestCache", services[0].id)])
  ]);
  try {
    const controller = new AbortController();
    const stalled = submit(0, controller.signal);
    const waitUntil = Date.now() + 3000;
    while (!(await pool.query("select exists(select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as blocked", [pid])).rows[0].blocked) {
      assert.ok(Date.now() < waitUntil, "the first submission must reach the database lock");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const started = Date.now();
    const others = services.slice(1).map((_, i) => submit(i + 1));
    controller.abort();
    const expired = await stalled;
    assert.equal(expired.status, 503);
    const recovered = await Promise.all(others);
    t.diagnostic("Three cold services bootstrapped in " + (Date.now() - started) + " ms while the original lock remained held");
    assert.ok(Date.now() - started < 5000);
    assert.equal((await expired.json()).reason, "processing_timeout");
    assert.ok(expired.headers.get("x-bp-sync-id"));
    assert.deepEqual(recovered.map(response => response.status), [200, 200, 200]);
    assert.equal((await store.loadConfig()).manifestCache.length, 3);
  } finally { await blocker.query("rollback"); blocker.release(); }
  assert.equal((await submit(0)).status, 200);
  const revision = await pool.query("select last_value from bp_platform_config_entity_revision");
  const activityVersions = () => pool.query("select service_id, xmin::text from bp_platform_config_activity order by service_id");
  const activity = await activityVersions();
  const repeats = await Promise.all(services.map((_, i) => submit(i)));
  assert.ok(repeats.every(response => response.status === 200));
  assert.deepEqual((await pool.query("select last_value from bp_platform_config_entity_revision")).rows, revision.rows);
  assert.deepEqual((await activityVersions()).rows, activity.rows, "unchanged polls must not generate dead activity tuples");
});

pgTest("scoped sync hydrates audience apps and preserves management, shared shell and M2M dependencies", async t => {
  const config = fixture();
  const [tenant, adminTenant] = config.tenants;
  const [app, siblingApp, managementApp, otherAdminApp] = config.apps;
  config.configManagement.adminTenantId = adminTenant.id;
  config.configManagement.managementAppId = managementApp.id;
  const service = tenant.services[0];
  const createdAt = new Date().toISOString();
  const platformId = uuidv7(), catalogId = uuidv7(), activationId = uuidv7();
  config.platformServices.push({ id: platformId, title: "Platform", hostname: "https://platform.example",
    createdAt, enabled: true, capabilities: [], apiKeyHash: "platform-key" });
  tenant.activatedPlatformServices.push(platformId);
  config.sharedServiceCatalog.push({ id: catalogId, serviceId: "org.example.shared-shell", title: "Shell",
    baseUrl: "https://shell.example", tags: [], enabled: true, apiKeyHash: "shell-key" });
  config.sharedServiceActivations.push({ id: activationId, sharedServiceId: catalogId, tenantId: tenant.id,
    appId: app.id, enabled: true, activatedAt: createdAt });
  app.shell = { serviceId: activationId };
  config.manifestCache.push({ serviceId: "org.example.shared-shell", manifestVersion: "1", fetchedAt: createdAt, viewIndex: {},
    shell: { service: "org.example.shared-shell", renderer: "bootstrap1" } } as never);
  const bindingId = uuidv7();
  config.m2m.bindings.push({ id: bindingId, tenantId: tenant.id, appId: app.id, sourceServiceId: service.id,
    requestId: "shell", contractId: "shell", targetServiceId: activationId, targetViewId: "layout",
    mode: "service", enabled: true, createdAt });
  config.m2m.grants.push({ id: uuidv7(), tenantId: tenant.id, appId: app.id, bindingId,
    methods: ["GET"], permissions: ["read"], enabled: true, createdAt });
  const managementShellId = adminTenant.services[0].id;
  managementApp.shell = { serviceId: managementShellId };
  app.routes.push({ ...app.routes[0], id: uuidv7(), path: "/platform", serviceId: platformId } as never);
  const { makeStore } = await database(t, config);
  const read = makeStore(), baseline = makeStore();
  await read.initialize();
  await read.touchServiceActivity(service.id, "lastSeenAt");
  const readChildren = read.database.appData.readChildren.bind(read.database.appData);
  const hydrated: string[][] = [];
  read.database.appData.readChildren = async (client, appIds) => {
    hydrated.push(appIds);
    return readChildren(client, appIds);
  };
  read.database.appData.read = async () => { throw new Error("Unexpected full snapshot read"); };
  const callers = [
    [service.id, "tenant", tenant.id], [platformId, "platform", undefined], [catalogId, "platform", undefined],
    [managementShellId, "tenant", adminTenant.id]
  ] as const;
  for (const [id, scope, tenantId] of callers) {
    const expected = await BaseStorage.prototype.getScopedConfig.call(baseline, id, scope, tenantId);
    assert.deepEqual(await read.getScopedConfig(id, scope, tenantId), expected);
  }
  assert.equal(hydrated.length, callers.length);
  for (const appIds of hydrated.slice(0, 3)) {
    assert.ok(appIds.includes(app.id) && appIds.includes(managementApp.id));
    assert.ok(!appIds.includes(otherAdminApp.id));
  }
  assert.ok(hydrated[0].includes(siblingApp.id));
  assert.ok(!hydrated[2].includes(siblingApp.id));
  assert.deepEqual(hydrated[3], [managementApp.id]);
  const management = await read.getScopedConfig(managementShellId, "tenant", adminTenant.id);
  assert.equal(management.apps[0].managementAuthServiceOrigins?.[service.id], new URL(service.hostname).origin);
});

pgTest("admin preview guard looks up candidate IDs without loading deployment payloads", async t => {
  const config = fixture();
  const source = config.apps[0];
  const { group } = createPreviewGroup(config, { name: "Guard", sourceTenantId: source.tenantId, sourceAppId: source.id, expiresInDays: 7 });
  const { deployment } = provisionPreviewDeployment(config, group.id, { key: "guard", hostname: "guard.example",
    services: [{ serviceId: "org.example.service0", url: "https://service.guard.example" }] }, "https://config.example");
  const { makeStore } = await database(t, config);
  const store = makeStore();
  await store.initialize();
  store.loadConfig = async () => { throw new Error("Unexpected full snapshot read"); };
  const handlers = new Map<string, (event: never) => Promise<Response | undefined>>();
  registerAdminApiRoutes(Object.fromEntries(["use", "get", "post", "put", "delete"].map(method => [method,
    (path: string, handler: (event: never) => Promise<Response | undefined>) => handlers.set(`${method} ${path}`, handler)
  ])) as never, store, {} as never, store.database);
  const guard = (req: Request) => handlers.get("use /.well-known/bp/admin/**")!({ req } as never);
  const admin = "https://config.example/.well-known/bp/admin";
  assert.equal(await guard(new Request(`${admin}/tenants`)), undefined);
  assert.equal(await guard(new Request(`${admin}/apps/${source.id}`)), undefined);
  assert.equal((await guard(new Request(`${admin}/apps/${deployment.appId}`)))?.status, 404);
  assert.equal((await guard(new Request(`${admin}/apps?filter=prefix${deployment.tenantId}suffix`)))?.status, 404);
  assert.equal((await guard(new Request(`${admin}/apps`, { headers: { "x-bp-app-id": deployment.appId } })))?.status, 404);
});

pgTest("management authorization reads only target grants and observes cross-replica revocation", async t => {
  const { readManagementAccess } = await import("../src/plugins/service-betterportal-config-manager/appQueries.js");
  const config = fixture();
  const target = config.apps[0];
  target.auth!.roles = [{ id: "editor", title: "Editor", permissions: [
    { serviceId: config.tenants[0].services[0].id, viewId: "routes.index", permissions: ["update"] }
  ] }];
  const { makeStore } = await database(t, config);
  const store = makeStore(), writer = makeStore();
  await store.initialize();
  store.database.appData.read = async () => { throw new Error("Unexpected platform snapshot"); };
  const selected = () => readManagementAccess(store.database, current => current.apps.find(app => app.id === target.id));
  const first = await selected();
  assert.deepEqual(first.apps[0].auth?.roles, target.auth!.roles);
  assert.deepEqual(first.apps[0].routes, []);
  assert.ok(first.apps.slice(1).every(app => app.auth?.roles.length === 0));
  const changed = await writer.loadConfig();
  changed.apps[0].auth!.roles[0].permissions = [];
  await writer.saveConfig(changed);
  assert.deepEqual((await selected()).apps[0].auth!.roles[0].permissions, []);
  assert.equal(first.apps[0].auth!.roles[0].permissions.length, 1);
});

pgTest("metadata snapshots hydrate affected apps and preserve unrelated concurrent routes on save", async t => {
  const { makeStore, config } = await database(t);
  const reader = makeStore(), writer = makeStore();
  await reader.initialize();
  const hydrated: string[][] = [];
  const readChildren = reader.database.appData.readChildren.bind(reader.database.appData);
  reader.database.appData.readChildren = async (client, appIds) => {
    hydrated.push(appIds);
    return readChildren(client, appIds);
  };
  const serviceId = config.tenants[0].services[0].id;
  const partial = await reader.loadMetadataConfig(serviceId);
  assert.deepEqual(hydrated, [config.apps.slice(0, 2).map(app => app.id)]);
  assert.deepEqual(partial.apps[2].routes, []);
  const concurrent = await writer.loadConfig();
  concurrent.apps[2].routes[0].title = "Concurrent route";
  await writer.saveConfig(concurrent);
  partial.tenants[0].services[0].title = "New service metadata";
  partial.apps[0].routes[0].title = "Synced route";
  await reader.saveConfig(partial);
  const persisted = await writer.loadConfig();
  assert.equal(persisted.apps[0].routes[0].title, "Synced route");
  assert.equal(persisted.apps[2].routes[0].title, "Concurrent route");
  assert.equal(persisted.apps[2].routes.length, 1);
});

pgTest("lightweight collections and tenant listings exclude operational app data and retain activity", async t => {
  const { readConfigCollections, readTenantServices } = await import("../src/plugins/service-betterportal-config-manager/appQueries.js");
  const { makeStore, config } = await database(t);
  const store = makeStore(); await store.initialize();
  await store.touchServiceActivity(config.tenants[0].services[0].id, "lastSeenAt");
  store.database.appData.read = async () => { throw new Error("Unexpected platform snapshot"); };
  const directory = await readTenantServices(store.database, config.tenants[0].id);
  assert.equal(directory.tenants.length, 1);
  assert.equal(directory.tenants[0].services.length, 2);
  assert.ok(directory.tenants[0].services[0].lastSeenAt);
  assert.deepEqual(directory.apps, []);
  assert.deepEqual((await readConfigCollections(store.database, ["platformServices"])).apps, []);
  assert.deepEqual((await readTenantServices(store.database, uuidv7())).tenants, []);
});

pgTest("large-platform authorization and metadata reads stay scoped with measured latency", async t => {
  const { readManagementAccess } = await import("../src/plugins/service-betterportal-config-manager/appQueries.js");
  const config = fixture();
  for (let i = 2; i < 32; i++) {
    const tenant = structuredClone(config.tenants[1]);
    tenant.id = uuidv7(); tenant.slug = `tenant-${i}`;
    tenant.services = tenant.services.map(service => ({ ...service, id: uuidv7() }));
    config.tenants.push(tenant);
    for (let a = 0; a < 2; a++) {
      const app = structuredClone(config.apps[2]);
      app.id = uuidv7(); app.tenantId = tenant.id;
      app.slug = `app-${a}`; app.hostnames = [`app${a}.tenant${i}.example`];
      app.auth!.serviceId = tenant.services[0].id;
      app.routes = Array.from({ length: 50 }, (_, n) => ({
        ...app.routes[0], id: uuidv7(), path: `/items/${n}`, serviceId: tenant.services[0].id
      }));
      config.apps.push(app);
    }
  }
  config.tenants[0].services[0].apiKeyHash = hashApiKey("performance-test");
  const { makeStore } = await database(t, config);
  const store = makeStore(); await store.initialize();
  const measures = async (read: () => Promise<unknown>) => {
    const timings: number[] = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now(); await read(); timings.push(performance.now() - start);
    }
    return timings.sort((a, b) => a - b)[2].toFixed(1);
  };
  const full = await measures(() => store.loadConfig());
  const access = await measures(() => readManagementAccess(store.database, current => current.apps.find(app => app.id === config.apps[0].id)));
  const metadata = await measures(() => store.loadMetadataConfig(config.tenants[0].services[0].id));
  t.diagnostic(`3,004-route platform, five samples per path. Median full snapshot ${full} ms, authorization ${access} ms, service metadata ${metadata} ms.`);
  const router = new H3();
  registerSyncEndpoint(router as never, store, { loadMetadataConfig: store.loadMetadataConfig.bind(store) });
  const request = () => router.fetch(new Request("https://config.example/.well-known/bp/sync/poll", {
    method: "POST", headers: { authorization: "Bearer performance-test", "content-type": "application/json" },
    body: JSON.stringify({ manifestVersion: "perf", viewIndex: {} })
  }));
  const coldStarted = performance.now();
  const cold = await request();
  assert.equal(cold.status, 200, await cold.clone().text());
  const coldMs = performance.now() - coldStarted;
  const repeat = await measures(async () => {
    const response = await request();
    assert.equal(response.status, 200, await response.clone().text());
  });
  t.diagnostic(`Full sync handler including authentication, reconciliation, persistence and projection. Cold ${coldMs.toFixed(1)} ms, unchanged median ${repeat} ms.`);

});

pgTest("preview GET reads only its persisted deployment and skips unrelated snapshots", async t => {
  const { registerPreviewDeploymentApi } = await import("../src/plugins/service-betterportal-config-manager/previewApi.js");
  const config = fixture();
  const app = config.apps[0];
  app.routes[0].targetPath = "/home";
  config.manifestCache.push({ serviceId: app.routes[0].serviceId, manifestVersion: "1", fetchedAt: new Date().toISOString(), viewIndex: {
    home: { viewId: "home", path: "/home", pathVariants: [], operations: [{ operationId: "home.view", method: "GET", title: "Home", description: "Home", authRequired: true,
      renderable: true, renderModes: ["page"], robots: [] }] }
  } } as never);
  const { group, apiKey } = createPreviewGroup(config, { name: "Read", sourceTenantId: app.tenantId, sourceAppId: app.id, expiresInDays: 7 });
  const { deployment } = provisionPreviewDeployment(config, group.id, { key: "read", hostname: "read.example",
    services: [{ serviceId: "org.example.service0", url: "https://service.read.example" }] }, "https://config.example");
  const { makeStore } = await database(t, config);
  const store = makeStore(); await store.initialize();
  const expected = (await store.loadConfig()).previewEnvironmentDeployments.find(value => value.id === deployment.id)!;
  const loadConfig = store.loadConfig.bind(store);
  store.loadConfig = async () => { throw new Error("Unexpected platform snapshot"); };
  const handlers = new Map<string, (event: never) => Promise<Response>>();
  registerPreviewDeploymentApi({ app: { get: (path: string, fn: never) => handlers.set("get", fn),
    post: (_path: string, fn: never) => handlers.set("post", fn), delete() {} } as never, storage: store, postgres: store, controlPlaneUrl: "https://config.example",
    replayEncryptionKey: "test-only" });
  const response = await handlers.get("get")!({ context: { params: { groupId: group.id, key: "read" } },
    req: new Request("https://config.example/preview", { headers: { authorization: `Bearer ${apiKey}` } }) } as never);
  assert.equal(response.status, 200, await response.clone().text());
  const { revision, provisioningRoutes, ...actual } = await response.json() as Record<string, unknown>;
  const { credentialReplay: _replay, ...publicExpected } = expected;
  assert.equal(typeof revision, "string");
  assert.deepEqual(actual, publicExpected);
  assert.deepEqual(provisioningRoutes, [{ mountId: (await loadConfig()).apps.find(value => value.id === deployment.appId)!.routes[0].id,
    serviceId: "org.example.service0", instanceId: deployment.services[0].instanceId, viewId: "home", operationId: "home.view", method: "GET",
    apiUrl: "https://service.read.example/home", uiUrl: "https://read.example/", enabled: false, manifestSource: "source" }]);
  const unauthorized = await handlers.get("get")!({ context: { params: { groupId: group.id, key: "read" } },
    req: new Request("https://config.example/preview", { headers: { authorization: "Bearer wrong-group-key" } }) } as never);
  assert.equal(unauthorized.status, 401);
  assert.equal((await unauthorized.text()).includes("provisioningRoutes"), false);
  store.loadConfig = loadConfig;
  const updated = await handlers.get("post")!({ context: { params: { groupId: group.id, key: "read" } },
    req: new Request("https://config.example/preview", { method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ hostname: "read.example", services: { "org.example.service0": "https://service.read.example" },
        expectedRevision: revision }) }) } as never);
  assert.equal(updated.status, 200, await updated.clone().text());

});

pgTest("a blocked metadata submission does not queue another tenant's bootstrap", async t => {
  const config = fixture();
  const services = config.tenants.flatMap(tenant => tenant.services);
  services.forEach((service, i) => { service.apiKeyHash = hashApiKey("parallel-" + i); });
  const { pool, makeStore } = await database(t, config);
  const store = makeStore(); await store.initialize();
  const app = new H3();
  registerSyncEndpoint(app as never, store, { loadMetadataConfig: store.loadMetadataConfig.bind(store) });
  const controller = new AbortController();
  const submit = (index: number, signal?: AbortSignal) => app.fetch(new Request("https://config.example/.well-known/bp/sync/poll", {
    method: "POST", signal, headers: { authorization: "Bearer parallel-" + index, "content-type": "application/json" },
    body: JSON.stringify({ viewIndex: {}, manifestVersion: "1" })
  }));
  const blocker = await pool.connect(); await blocker.query("begin");
  const pid = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
  await blocker.query("select pg_advisory_xact_lock(hashtextextended($1,0))",
    [JSON.stringify(["bp_platform_config", "default", entityKey("manifestCache", services[0].id)])]);
  const pending = submit(0, controller.signal);
  try {
    const deadline = Date.now() + 3000;
    while (!(await pool.query("select exists(select from pg_stat_activity where $1=any(pg_blocking_pids(pid))) as blocked", [pid])).rows[0].blocked) {
      assert.ok(Date.now() < deadline);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const response = await Promise.race([submit(2), new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error("Unrelated metadata submission was queued")), 3000);
      timer.unref();
    })]);
    assert.equal(response.status, 200, await response.clone().text());
  } finally {
    controller.abort();
    await pending;
    await blocker.query("rollback"); blocker.release();
  }
});

pgTest("scoped theme settings keep concurrent collections and reject unrelated setting changes", async t => {
  const { makeStore, config } = await database(t);
  const store = makeStore(); await store.initialize();
  const original = await store.loadConfig();
  await editAppRows(store.database, config.apps[0].id, undefined, async data => {
    data.apps[0].themeConfig.mode = "dark";
  }, false, ["themeConfig"]);
  const saved = await store.loadConfig();
  assert.equal(saved.apps[0].themeConfig.mode, "dark");
  assert.deepEqual(saved.apps[0].routes, original.apps[0].routes);
  await assert.rejects(editAppRows(store.database, config.apps[0].id, undefined, async data => {
    data.apps[0].title = "Unexpected";
  }, false, ["themeConfig"]), /cannot modify app settings/);
});

pgTest("preview page projections retain source roles and diagnostics while omitting unrelated routes", async t => {
  const { buildPreviewDiagnostics } = await import("../src/plugins/service-betterportal-config-manager/previewDiagnostics.js");
  const config = fixture();
  const source = config.apps[0];
  const { group } = createPreviewGroup(config, { name: "Page", sourceTenantId: source.tenantId, sourceAppId: source.id, expiresInDays: 7 });
  const { deployment } = provisionPreviewDeployment(config, group.id, { key: "page", hostname: "page.example",
    services: [{ serviceId: "org.example.service0", url: "https://service.page.example" }] }, "https://config.example");
  const { makeStore } = await database(t, config);
  const store = makeStore(); await store.initialize();
  const full = await store.loadConfig();
  const selected = await store.loadPreviewPage();
  assert.deepEqual(buildPreviewDiagnostics(selected, deployment.id), buildPreviewDiagnostics(full, deployment.id));
  assert.deepEqual(selected.apps.find(app => app.id === source.id), full.apps.find(app => app.id === source.id));
  assert.deepEqual(selected.apps.find(app => app.id === config.apps[2].id)!.routes, []);
  await assert.rejects(store.saveConfig(selected), /must be loaded/);
});

pgTest("metadata hydration follows registration aliases across tenants", async t => {
  const config = fixture();
  const sharedId = "org.example.legacy";
  config.sharedServiceCatalog.push({ id: sharedId, serviceId: sharedId, title: "Legacy shared",
    baseUrl: "https://legacy.example", enabled: true, tags: [], apiKeyHash: hashApiKey("legacy-alias") });
  config.sharedServiceActivations.push({ id: uuidv7(), sharedServiceId: sharedId, tenantId: config.tenants[0].id,
    appId: config.apps[0].id, enabled: true, activatedAt: new Date().toISOString() });
  config.tenants[1].services[0].serviceId = sharedId;
  const { makeStore } = await database(t, config);
  const store = makeStore(); await store.initialize();
  const router = new H3();
  registerSyncEndpoint(router as never, store, { loadMetadataConfig: store.loadMetadataConfig.bind(store) });
  const response = await router.fetch(new Request("https://config.example/.well-known/bp/sync/poll", {
    method: "POST", headers: { authorization: "Bearer legacy-alias", "content-type": "application/json" },
    body: JSON.stringify({ manifestVersion: "alias", viewIndex: {} })
  }));
  assert.equal(response.status, 200, await response.clone().text());
  const saved = await store.loadConfig();
  assert.equal(saved.apps[2].routes[0].enabled, false);
  assert.equal(saved.apps[2].routes.length, 1);
});


pgTest("metadata snapshots exclude unrelated manifest bodies and preserve concurrent manifest writes", async t => {
  const config = fixture();
  const source = config.apps[2];
  const { group } = createPreviewGroup(config, { name: "Manifest selection", sourceTenantId: source.tenantId, sourceAppId: source.id, expiresInDays: 7 });
  const { deployment } = provisionPreviewDeployment(config, group.id, { key: "manifests", hostname: "manifests.example",
    services: [{ serviceId: "org.example.service0", url: "https://service.manifests.example" }] }, "https://config.example");
  const sharedId = "org.example.shared-cache", sharedPlugin = "org.example.shared";
  config.sharedServiceCatalog.push({ id: sharedId, serviceId: sharedPlugin, title: "Shared cache",
    baseUrl: "https://shared.example", enabled: true, tags: [], apiKeyHash: "shared-test" });
  config.sharedServiceActivations.push({ id: uuidv7(), sharedServiceId: sharedId, tenantId: config.tenants[0].id,
    appId: config.apps[0].id, enabled: true, activatedAt: new Date().toISOString() });
  config.manifestCache = BetterPortalConfigSchema.parse({ manifestCache: [
    ...config.tenants.flatMap(tenant => tenant.services.map(service => ({ serviceId: service.id, manifestVersion: "1", fetchedAt: new Date().toISOString(), viewIndex: {}, configSchemas: [] }))),
    ...[sharedId, sharedPlugin].map(serviceId => ({ serviceId, manifestVersion: "1", fetchedAt: new Date().toISOString(), viewIndex: {}, configSchemas: [] })),
    { serviceId: config.tenants[0].services[1].serviceId, manifestVersion: "1", fetchedAt: new Date().toISOString(), viewIndex: {}, configSchemas: [] }
  ] }).manifestCache;
  const { makeStore } = await database(t, config);
  const reader = makeStore(), writer = makeStore();
  await reader.initialize();
  const metadata = await reader.loadMetadataConfig(config.tenants[0].services[0].id);
  assert.deepEqual(metadata.manifestCache.map(entry => entry.serviceId).sort(), [
    ...config.tenants[0].services.map(service => service.id), config.tenants[0].services[1].serviceId,
    ...config.tenants.find(tenant => tenant.id === deployment.tenantId)!.services.map(service => service.id), sharedId, sharedPlugin
  ].sort());
  const concurrent = await writer.loadConfig();
  concurrent.manifestCache.find(entry => entry.serviceId === config.tenants[1].services[0].id)!.title = "Concurrent manifest";
  await writer.saveConfig(concurrent);
  metadata.tenants[0].services[0].title = "Metadata update";
  await reader.saveConfig(metadata);
  const persisted = await writer.loadConfig();
  assert.equal(persisted.manifestCache.length, config.manifestCache.length);
  assert.equal(persisted.manifestCache.find(entry => entry.serviceId === config.tenants[1].services[0].id)!.title, "Concurrent manifest");
});

pgTest("service grants round-trip and scoped sync sends targets only to the publisher", async t => {
  const config = fixture();
  const tenant = config.tenants[0];
  const app = config.apps[0];
  const [publisher, sibling] = tenant.services;
  tenant.webhooksEnabled = true;
  app.userWebhooksEnabled = true;
  app.defaultRoleEnabled = false;
  app.auth!.roles.push({ id: "subscriber", title: "Subscriber", permissions: [],
    servicePermissions: [{ serviceId: publisher.id, permissions: ["webhook", "client.read"] }] });
  config.webhooks.targets.push({
    id: uuidv7(), tenantId: tenant.id, appId: app.id, serviceId: publisher.id, ownerId: "user", ownerAuthServiceId: app.auth!.serviceId, revision: uuidv7(),
    eventId: "created", permissions: ["client.read"], enabled: true, secret: "test-only", url: "https://receiver.example",
    createdAt: new Date().toISOString(), maxAttempts: 10
  });
  const { makeStore } = await database(t, config);
  const store = makeStore();
  const sync = (id: string) => store.getScopedConfig(id, "tenant", tenant.id);
  const own = await sync(publisher.id);
  assert.deepEqual(own.webhookTargets, config.webhooks.targets);
  assert.equal(own.tenants[0].webhooksEnabled, true);
  assert.equal(own.apps[0].userWebhooksEnabled, true);
  assert.deepEqual(own.apps[0].auth?.roles, app.auth?.roles);
  assert.deepEqual((await sync(sibling.id)).webhookTargets, []);
  const next = await store.loadConfig();
  next.apps[0].auth!.roles[0].servicePermissions![0].permissions = ["webhook"];
  await store.saveConfig(next);
  assert.deepEqual((await sync(publisher.id)).apps[0].auth?.roles, next.apps[0].auth?.roles);
  const inactive = await store.loadConfig();
  inactive.tenants[0].active = false;
  disableWebhookTargets(inactive, tenant.id);
  await store.saveConfig(inactive);
  const disabled = (await store.loadConfig()).webhooks.targets[0];
  assert.equal(disabled.enabled, false);
  assert.notEqual(disabled.revision, config.webhooks.targets[0].revision);
});

for (const backend of ["file", "postgres"] as const) {
  const run = backend === "file" ? test : pgTest;
  run(`${backend} background publishers receive tenant-wide apps and only explicitly selected sibling apps`, async (t: TestContext) => {
    const config = fixture();
    for (const app of config.apps) {
      app.routes = [];
      delete app.auth;
    }
    const [tenant, other] = config.tenants;
    const [first, second, third, fourth] = config.apps;
    const [tenantWide, appOnly] = tenant.services;
    const createdAt = new Date().toISOString();
    const platform = uuidv7(), catalog = uuidv7(), sharedTenant = uuidv7(), sharedApp = uuidv7(), retired = uuidv7();
    config.platformServices.push({ id: platform, title: "Platform", hostname: "https://platform.example",
      enabled: true, createdAt, capabilities: [], apiKeyHash: "" });
    for (const entry of config.tenants) entry.activatedPlatformServices.push(platform);
    config.sharedServiceCatalog.push({ id: catalog, serviceId: "org.example.shared", title: "Shared",
      baseUrl: "https://shared.example", enabled: true, tags: [], apiKeyHash: "" });
    const shared = { sharedServiceId: catalog, enabled: true, activatedAt: createdAt };
    config.sharedServiceActivations.push(
      { ...shared, id: sharedTenant, tenantId: tenant.id },
      { ...shared, id: sharedApp, tenantId: other.id, appId: fourth.id },
      { ...shared, id: uuidv7(), tenantId: other.id, appId: third.id },
      { ...shared, id: retired, tenantId: other.id, enabled: false }
    );
    const register = (serviceId: string, tenantId: string, appId?: string) => {
      const id = uuidv7();
      config.webhooks.targets.push({ id, serviceId, tenantId, appId, eventId: "created", enabled: true,
        createdAt, revision: uuidv7(), url: "https://receiver.example", secret: uuidv7(), permissions: [], maxAttempts: 10 });
      return id;
    };
    const tenantTargetId = register(tenantWide.id, tenant.id);
    const appTargetId = register(appOnly.id, tenant.id, first.id);
    const platformIds = [register(platform, tenant.id), register(platform, other.id, third.id)];
    const sharedIds = [register(sharedTenant, tenant.id), register(sharedApp, other.id, fourth.id)];
    register(retired, other.id);
    const disabled = other.services[0];
    disabled.enabled = false;
    register(disabled.id, other.id);

    let store: BaseStorage;
    if (backend === "file") {
      const directory = mkdtempSync(join(tmpdir(), "bp-webhook-scope-"));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      const file = join(directory, "config.yaml");
      store = new FileStorage(file);
      await store.saveConfig(config);
      // A stale hand-edited file can name an app from a different tenant.
      register(appOnly.id, other.id, second.id);
      const inactive = structuredClone(config);
      inactive.sharedServiceCatalog[0].enabled = false;
      writeFileSync(file, JSON.stringify(inactive));
      const retiredCatalog = await store.getScopedConfig(catalog, "tenant", tenant.id);
      assert.deepEqual(retiredCatalog.apps, []);
      assert.deepEqual(retiredCatalog.webhookTargets, []);
      writeFileSync(file, JSON.stringify(config));
    } else {
      store = (await database(t, config)).makeStore();
    }
    const verify = async (id: string, apps: string[], targets: string[], scope?: string) => {
      const sync = await store.getScopedConfig(id, scope ? "tenant" : "platform", scope);
      assert.deepEqual(sync.apps.map(app => app.id).sort(), apps.sort());
      assert.deepEqual(sync.webhookTargets?.map(target => target.id).sort(), targets.sort());
    };
    await verify(tenantWide.id, [first.id, second.id], [tenantTargetId], tenant.id);
    await verify(appOnly.id, [first.id], [appTargetId], tenant.id);
    await verify(platform, [first.id, second.id, third.id], platformIds);
    await verify(catalog, [first.id, second.id, fourth.id], sharedIds);
    await verify(disabled.id, [], [], other.id);
  });
}
