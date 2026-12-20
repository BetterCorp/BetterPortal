import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BetterPortalConfigSchema, createBetterPortalApp, generateKeyPair, publicKeyToJwk, signJwt, uuidv7,
  type BetterPortalConfig
} from "@betterportal/framework";
import { registerWebhookRoutes } from "../src/plugins/service-betterportal-config-manager/webhooks.js";
import { verifyServiceConfigTicket } from "@betterportal/framework";
import { registerRawManagementAccessControl } from "../src/plugins/service-betterportal-config-manager/accessControl.js";
import { purgeServiceReferences, registerAdminApiRoutes } from "../src/plugins/service-betterportal-config-manager/adminApi.js";
import { registerMenuEditorRoutes } from "../src/plugins/service-betterportal-config-manager/menuEditor.js";
import { issueBootstrapAdminToken } from "../src/plugins/service-betterportal-config-manager/bootstrapAccess.js";
import type { CpBootstrapState } from "../src/plugins/service-betterportal-config-manager/cpBootstrap.js";
import { registerSetupEndpoints } from "../src/plugins/service-betterportal-config-manager/setupTokens.js";
import { BaseStorage } from "../src/plugins/service-betterportal-config-manager/storage/core.js";

class MemoryStorage extends BaseStorage {
  saves = 0;
  constructor(public config: BetterPortalConfig) { super(); }
  async loadConfig() { return this.config; }
  async saveConfig(config: BetterPortalConfig) { this.saves++; this.config = config; }
}

function fixture() {
  const tenantId = uuidv7(), appId = uuidv7(), otherTenantId = uuidv7(), otherAppId = uuidv7();
  const serviceId = uuidv7(), authServiceId = uuidv7();
  const authKey = generateKeyPair(), cpKey = generateKeyPair();
  const auth = {
    serviceId: authServiceId,
    expectedIssuer: "https://auth.example",
    expectedAudience: "betterportal-runtime",
    jwksUri: "https://auth.example/.well-known/jwks.json",
    publicKeys: { keys: [publicKeyToJwk(authKey.publicKeyPem, authKey.kid)] },
    roles: [
      { id: "editor", title: "Editor", permissions: [{ serviceId, viewId: "config.index", permissions: ["read", "update"] }] },
      { id: "menu-reader", title: "Menu reader", permissions: [{ serviceId, viewId: "menu.index", permissions: ["read"] }] },
      { id: "menu-editor", title: "Menu editor", permissions: [{ serviceId, viewId: "menu.index", permissions: ["read", "create", "update", "delete"] }] },
      { id: "routes-reader", title: "Routes reader", permissions: [{ serviceId, viewId: "routes.index", permissions: ["read"] }] }
    ]
  };
  const config = BetterPortalConfigSchema.parse({
    configManagement: { adminTenantId: tenantId, managementAppId: appId },
    tenants: [
      { id: tenantId, slug: "admin", title: "Admin", active: true, services: [{ id: serviceId, hostname: "https://config.example", serviceId: "org.betterportal.config-manager", createdAt: new Date().toISOString() }] },
      { id: otherTenantId, slug: "other", title: "Other", active: true }
    ],
    sharedServiceCatalog: [{ id: "org.betterportal.auth.default", serviceId: "org.betterportal.auth.default",
      title: "Auth", baseUrl: "https://auth.example", apiKeyHash: "", enabled: true }],
    sharedServiceActivations: [{ id: uuidv7(), tenantId, sharedServiceId: "org.betterportal.auth.default",
      activatedAt: new Date().toISOString(), enabled: true }],
    apps: [
      { id: appId, tenantId, slug: "admin", title: "Admin", hostnames: ["admin.example"], auth },
      { id: otherAppId, tenantId: otherTenantId, slug: "other", title: "Other", hostnames: ["other.example"], auth }
    ]
  });
  const storage = new MemoryStorage(config);
  const cpState: CpBootstrapState = {
    keyPair: cpKey, jwk: publicKeyToJwk(cpKey.publicKeyPem, cpKey.kid),
    issuer: "https://config.example", audience: "betterportal-cp", cpId: "test-cp",
    jwksUri: "https://config.example/.well-known/jwks.json"
  };
  const app = createBetterPortalApp();
  registerRawManagementAccessControl(app, storage, cpState);
  registerAdminApiRoutes(app, storage, cpState);
  registerWebhookRoutes(app, storage, cpState);
  registerMenuEditorRoutes(app, storage);
  registerSetupEndpoints({ app, storage, cpState });
  const token = (scopeAppId: string, scopeTenantId: string, roles: string[] = ["*"], sub = "user-1") => signJwt({
    privateKeyPem: authKey.privateKeyPem, kid: authKey.kid,
    claims: { iss: auth.expectedIssuer, aud: auth.expectedAudience, expiresInSeconds: 300,
      sub, realm: "runtime", tenantId: scopeTenantId, appId: scopeAppId,
      roles, tokenType: "access" }
  });
  const send = (path: string, method = "GET", body?: object, authorization?: string) =>
    app.fetch(new Request(`https://config.example${path}`, {
      method, headers: { ...(body ? { "Content-Type": "application/json" } : {}),
        ...(authorization ? { Authorization: `Bearer ${authorization}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    }));
  const sendForm = (path: string, fields: Record<string, string>, authorization: string) =>
    app.fetch(new Request(`https://config.example${path}`, {
      method: "POST", headers: { Authorization: `Bearer ${authorization}` }, body: new URLSearchParams(fields)
    }));
  return { app, appId, tenantId, otherAppId, otherTenantId, storage, cpState, token, send, sendForm };
}

test("anonymous raw admin API cannot disclose config or mint platform service keys", async () => {
  const { send, storage } = fixture();
  assert.equal((await send("/.well-known/bp/admin/config")).status, 401);
  const create = await send("/.well-known/bp/admin/platform-services", "POST", { hostname: "https://attacker.example" });
  assert.equal(create.status, 401);
  assert.equal(storage.saves, 0);
  assert.equal(storage.config.platformServices.length, 0);
  for (const path of [
    "/.well-known/bp/%61dmin/config",
    "/.well-known/bp/admin%2fconfig",
    "/.well-known/bp/admin//config"
  ]) {
    const response = await send(path);
    assert.ok(response.status === 401 || response.status === 404, `${path}: ${response.status}`);
  }
});

test("anonymous tenant management cannot change theme, and wrong-app tokens cannot cross scope", async () => {
  const { send, storage, appId, otherAppId, otherTenantId, token } = fixture();
  const path = `/.well-known/bp/manage/theme?appId=${appId}`;
  assert.equal((await send(path, "POST", { mode: "dark" })).status, 401);
  assert.equal((await send(path, "POST", { mode: "dark" }, token(otherAppId, otherTenantId))).status, 401);
  assert.equal(storage.saves, 0);
  assert.equal(storage.config.apps[0].themeConfig.mode, "light");
});

test("verified management JWT authorizes root admin and app-scoped role grants", async () => {
  const { send, storage, appId, tenantId, token } = fixture();
  assert.deepEqual(storage.config.apps[0].auth?.roles[0]?.permissions[0]?.serviceId, storage.config.tenants[0].services[0].id);
  const root = token(appId, tenantId);
  assert.equal((await send("/.well-known/bp/admin/config", "GET", undefined, root)).status, 200);
  assert.equal((await send("/.well-known/bp/admin/config", "GET", undefined, token(appId, tenantId, ["editor"]))).status, 403);
  const created = await send("/.well-known/bp/admin/platform-services", "POST", { hostname: "https://service.example" }, root);
  assert.equal(created.status, 201, await created.text());
  assert.equal(storage.config.platformServices.length, 1);
  const changed = await send(`/.well-known/bp/manage/theme?appId=${appId}`, "POST", { mode: "dark" }, token(appId, tenantId, ["editor"]));
  assert.equal(changed.status, 200, await changed.text());
  assert.equal(storage.config.apps[0].themeConfig.mode, "dark");
});

test("delegated menu editor can use raw editor APIs only for granted actions", async () => {
  const { send, sendForm, storage, appId, tenantId, token } = fixture();
  const reader = token(appId, tenantId, ["menu-reader"]);
  const editor = token(appId, tenantId, ["menu-editor"]);
  assert.equal((await send(`/.well-known/bp/admin/menu-editor?appId=${appId}`, "GET", undefined, reader)).status, 200);
  assert.equal((await sendForm("/.well-known/bp/admin/menu-editor/add", { appId, type: "group", title: "Group" }, reader)).status, 403);
  assert.equal(storage.config.apps[0].menu.length, 0);
  assert.equal((await sendForm("/.well-known/bp/admin/menu-editor/add", { appId, type: "group", title: "Group" }, editor)).status, 200);
  assert.equal(storage.config.apps[0].menu.length, 1);
  assert.equal((await sendForm("/.well-known/bp/admin/menu-editor/remove", { appId, itemId: storage.config.apps[0].menu[0].id }, editor)).status, 200);
  assert.equal(storage.config.apps[0].menu.length, 0);
  assert.equal((await send("/.well-known/bp/admin/config", "GET", undefined, editor)).status, 403);
  assert.equal((await send("/.well-known/bp/admin/platform-services", "POST", { hostname: "https://attacker.example" }, editor)).status, 403);
});

test("delegated route reader cannot mutate routes", async () => {
  const { send, appId, tenantId, token } = fixture();
  const reader = token(appId, tenantId, ["routes-reader"]);
  assert.equal((await send(`/.well-known/bp/admin/apps/${appId}/routes`, "GET", undefined, reader)).status, 200);
  assert.equal((await send(`/.well-known/bp/admin/apps/${appId}/routes`, "POST", { path: "/evil" }, reader)).status, 403);
});

test("bootstrap capability permits only first-install and admin role creation", async () => {
  const { send, appId, tenantId, otherAppId, cpState } = fixture();
  const capability = await issueBootstrapAdminToken(cpState, tenantId, appId);
  assert.equal((await send("/.well-known/bp/admin/config", "GET", undefined, capability)).status, 401);
  assert.equal((await send("/.well-known/bp/admin/platform-services", "POST", { hostname: "https://attacker.example" }, capability)).status, 401);
  assert.equal((await send(`/.well-known/bp/admin/apps/${otherAppId}/auth/roles`, "POST", { id: "evil", title: "Evil" }, capability)).status, 401);
  assert.equal((await send("/.well-known/bp/admin/services/begin-install", "POST", { serviceUrl: "https://evil.example", tenantId, appId, sharedServiceId: "org.betterportal.auth.default" }, capability)).status, 403);
  assert.equal((await send("/.well-known/bp/admin/services/begin-install", "POST", { serviceUrl: "https://auth.example", tenantId, appId: otherAppId, sharedServiceId: "org.betterportal.auth.default" }, capability)).status, 403);
  assert.equal((await send(`/.well-known/bp/admin/apps/${appId}/auth/roles`, "POST", { id: "extra", title: "Extra" }, capability)).status, 403);
  const setup = await send("/.well-known/bp/admin/services/begin-install", "POST", { serviceUrl: "https://auth.example", tenantId, appId, sharedServiceId: "org.betterportal.auth.default" }, capability);
  assert.equal(setup.status, 200, await setup.text());
  const role = await send(`/.well-known/bp/admin/apps/${appId}/auth/roles`, "POST", { id: "admin", title: "Administrator", permissions: [] }, capability);
  assert.equal(role.status, 201, await role.text());
});

test("service-authenticated self-mutation keeps its own credential check", async () => {
  const { send } = fixture();
  const response = await send("/.well-known/bp/admin/services/self-mutation", "PUT", {});
  assert.equal(response.status, 401);
});


test("service creators cannot reconfigure or replace registered service credentials", async () => {
  const { send, storage, appId, tenantId, token } = fixture();
  const service = storage.config.tenants[0].services[0];
  service.apiKeyHash = "existing-key-hash";
  storage.config.apps[0].auth!.roles.push(
    { id: "service-creator", title: "Creator", permissions: [{ serviceId: service.id, viewId: "services.index", permissions: ["create"] }] },
    { id: "service-updater", title: "Updater", permissions: [{ serviceId: service.id, viewId: "services.index", permissions: ["update"] }] }
  );
  const creator = token(appId, tenantId, ["service-creator"]);
  const updater = token(appId, tenantId, ["service-updater"]);
  const path = "/.well-known/bp/admin/services/begin-install";
  assert.equal((await send(path, "POST", { serviceUrl: "https://new.example", tenantId }, creator)).status, 200);
  for (const reconfigure of [true, false]) {
    assert.equal((await send(path, "POST", { serviceUrl: service.hostname, instanceId: service.id, tenantId, reconfigure }, creator)).status, 403);
  }
  const shared = storage.config.sharedServiceCatalog[0]; shared.apiKeyHash = "existing-shared-key-hash";
  assert.equal((await send(path, "POST", { serviceUrl: shared.baseUrl, sharedServiceId: shared.id }, creator)).status, 403);
  const sharedSetup = await send(path, "POST", { serviceUrl: shared.baseUrl, sharedServiceId: shared.id }, updater);
  assert.equal(sharedSetup.status, 200, await sharedSetup.clone().text());
  const setup = await send(path, "POST", { serviceUrl: service.hostname, instanceId: service.id, reconfigure: true }, updater);
  assert.equal(setup.status, 200, await setup.clone().text());
  const { setupToken } = await setup.json() as { setupToken: string };
  const redeemed = await send("/.well-known/bp/services/redeem", "POST", { setupToken, pluginId: service.serviceId });
  assert.equal(redeemed.status, 200, await redeemed.clone().text());
  assert.notEqual(storage.config.tenants[0].services[0].apiKeyHash, "existing-key-hash");
  assert.equal(storage.config.sharedServiceCatalog[0].apiKeyHash, "existing-shared-key-hash");
});

test("a forged setup token with a real token ID cannot redeem service credentials", async () => {
  const { send, storage, appId, tenantId, token } = fixture();
  const issued = await send("/.well-known/bp/admin/services/begin-install", "POST", {
    serviceUrl: "https://service.example", tenantId
  }, token(appId, tenantId));
  assert.equal(issued.status, 200, await issued.clone().text());
  const { setupToken } = await issued.json() as { setupToken: string };
  const [header, payload, signature] = setupToken.split(".");
  const forged = `${header}.${payload}.${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`;
  const rejected = await send("/.well-known/bp/services/redeem", "POST", {
    setupToken: forged, pluginId: "org.example.service"
  });
  assert.equal(rejected.status, 401);
  assert.equal(storage.config.tenants[0].services.some(service => service.hostname === "https://service.example"), false);
  const valid = await send("/.well-known/bp/services/redeem", "POST", {
    setupToken, pluginId: "org.example.service"
  });
  assert.equal(valid.status, 200, await valid.clone().text());
});

test("new service installation accepts only an HTTP(S) origin", async () => {
  const { send, storage, appId, tenantId, token } = fixture();
  const credential = token(appId, tenantId);
  const begin = (serviceUrl: string) => send("/.well-known/bp/admin/services/begin-install", "POST", {
    serviceUrl, tenantId
  }, credential);

  for (const invalid of [
    "https://service.example/path",
    "https://service.example?key=value",
    "https://user:pass@service.example",
    "file:///etc/passwd",
    "javascript:alert(1)"
  ]) {
    assert.equal((await begin(invalid)).status, 400, invalid);
  }
  assert.equal(storage.saves, 0);

  const issued = await begin("https://SERVICE.EXAMPLE:443/");
  assert.equal(issued.status, 200, await issued.clone().text());
  const { setupToken } = await issued.json() as { setupToken: string };
  const redeemed = await send("/.well-known/bp/services/redeem", "POST", {
    setupToken, pluginId: "org.example.service"
  });
  assert.equal(redeemed.status, 200, await redeemed.clone().text());
  assert.equal(storage.config.tenants[0].services.at(-1)?.hostname, "https://service.example");
});

test("re-setup at a new URL preserves registration and app bindings and verifies the stored plugin", async () => {
  const { send, storage, appId, tenantId, token } = fixture();
  const service = storage.config.tenants[0].services[0];
  const originalId = service.id, originalUrl = service.hostname;
  service.apiKeyHash = "old-installation-key";
  const apps = structuredClone(storage.config.apps);
  const credential = token(appId, tenantId);
  const begin = (serviceUrl: string) => send("/.well-known/bp/admin/services/begin-install", "POST", {
    instanceId: originalId, tenantId: "ignored-caller-scope", serviceUrl, reconfigure: true
  }, credential);
  for (const invalid of ["https://new.example/path", "https://new.example?key=value", "https://user:pass@new.example"]) {
    assert.equal((await begin(invalid)).status, 400);
  }
  const issued = await begin("https://replacement.example");
  assert.equal(issued.status, 200, await issued.clone().text());
  assert.equal(service.hostname, originalUrl, "issuing a setup token does not move the registration");
  const { setupToken } = await issued.json() as { setupToken: string };
  const redeem = (pluginId: string) => send("/.well-known/bp/services/redeem", "POST", { setupToken, pluginId });
  assert.equal((await redeem("org.example.wrong-service")).status, 409);
  assert.equal(service.apiKeyHash, "old-installation-key");
  assert.equal((await redeem(service.serviceId!)).status, 200);
  const updated = storage.config.tenants[0].services;
  assert.equal(updated.length, 1);
  assert.equal(updated[0].id, originalId);
  assert.equal(updated[0].hostname, "https://replacement.example");
  assert.notEqual(updated[0].apiKeyHash, "old-installation-key");
  assert.deepEqual(storage.config.apps, apps);
});

test("shared service re-setup moves the catalog entry and preserves its tenant activations", async () => {
  const { send, storage, appId, tenantId, token } = fixture();
  const shared = storage.config.sharedServiceCatalog[0];
  const activations = structuredClone(storage.config.sharedServiceActivations);
  shared.apiKeyHash = "old-shared-key";
  const issued = await send("/.well-known/bp/admin/services/begin-install", "POST", {
    instanceId: shared.id, serviceUrl: "https://new-shared.example", reconfigure: true
  }, token(appId, tenantId));
  assert.equal(issued.status, 200, await issued.clone().text());
  const { setupToken } = await issued.json() as { setupToken: string };
  const redeemed = await send("/.well-known/bp/services/redeem", "POST", { setupToken, pluginId: shared.serviceId });
  assert.equal(redeemed.status, 200, await redeemed.clone().text());
  assert.equal(storage.config.sharedServiceCatalog.length, 1);
  assert.equal(storage.config.sharedServiceCatalog[0].baseUrl, "https://new-shared.example");
  assert.notEqual(storage.config.sharedServiceCatalog[0].apiKeyHash, "old-shared-key");
  assert.deepEqual(storage.config.sharedServiceActivations, activations);
  assert.equal(storage.config.platformServices.length, 0, "shared setup must not create a platform registration");
});

test("public setup redemption rejects oversized JSON without a Content-Length", async () => {
  const { app } = fixture();
  const oversized = new TextEncoder().encode(JSON.stringify({ setupToken: "x".repeat(256 * 1024), pluginId: "org.example.service" }));
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < oversized.length; offset += 4096) controller.enqueue(oversized.subarray(offset, offset + 4096));
      controller.close();
    }
  });
  const request = new Request("https://config.example/.well-known/bp/services/redeem", {
    method: "POST", headers: { "Content-Type": "application/json" }, body, duplex: "half"
  } as RequestInit & { duplex: "half" });
  assert.equal(request.headers.get("Content-Length"), null);
  const response = await app.fetch(request);
  assert.equal(response.status, 413);
});

test("delegated installation authorization rejects oversized streamed JSON before cloning it", async () => {
  const { app, storage, appId, tenantId, token } = fixture();
  const serviceId = storage.config.tenants[0].services[0].id;
  storage.config.apps[0].auth!.roles.push({
    id: "installer", title: "Installer",
    permissions: [{ serviceId, viewId: "services.index", permissions: ["create"] }]
  });
  const payload = new TextEncoder().encode(JSON.stringify({
    serviceUrl: "https://new.example", tenantId, padding: "x".repeat(256 * 1024)
  }));
  const request = new Request("https://config.example/.well-known/bp/admin/services/begin-install", {
    method: "POST", headers: { authorization: `Bearer ${token(appId, tenantId, ["installer"])}` },
    body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(payload); controller.close(); } }),
    duplex: "half"
  } as RequestInit & { duplex: "half" });
  assert.equal(request.headers.get("content-length"), null);
  assert.equal((await app.fetch(request)).status, 413);
  assert.equal(storage.saves, 0);
});

test("raw administrator routes reject oversized streamed bodies before form or JSON parsing", async () => {
  const { app, storage, appId, tenantId, token } = fixture();
  const payload = new TextEncoder().encode(JSON.stringify({ hostname: "https://service.example", padding: "x".repeat(2 * 1024 * 1024) }));
  const request = new Request("https://config.example/.well-known/bp/admin/platform-services", {
    method: "POST", headers: { authorization: `Bearer ${token(appId, tenantId)}`, "content-type": "application/json" },
    body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(payload); controller.close(); } }),
    duplex: "half"
  } as RequestInit & { duplex: "half" });
  assert.equal(request.headers.get("content-length"), null);
  assert.equal((await app.fetch(request)).status, 413);
  assert.equal(storage.saves, 0);
});

function webhookFixture() {
  const { storage, token, appId, tenantId, ...rest } = fixture();
  const serviceId = storage.config.tenants[0].services[0].id;
  storage.config.apps[0].auth!.roles[0].servicePermissions = [{ serviceId, permissions: ["webhook", "read.balance"] }];
  storage.config.manifestCache.push({
    serviceId, manifestVersion: "1", title: "Test", fetchedAt: new Date().toISOString(),
    capabilities: [], m2mRequests: [], apiContracts: [], developerResources: [], viewIndex: {}, configSchemas: [],
    permissions: ["read.balance", "read.secrets"].map(id => ({ id, title: id, description: id, defaultRoles: [] })),
    webhooks: [{ id: "created", title: "Created", payloadSchema: {} },
      { id: "paid", title: "Paid", permissions: ["read.balance"], payloadSchema: {} }]
  });
  const admin = "/.well-known/bp/admin/webhooks";
  const user = (suffix = "") => "/.well-known/bp/manage/webhooks/targets" + suffix + "?appId=" + appId + "&serviceId=" + serviceId;
  return { ...rest, storage, appId, tenantId, serviceId, user, admin,
    target: { url: "https://receiver.example", eventId: "created" },
    root: token(appId, tenantId), alice: token(appId, tenantId, ["editor"]),
    bob: token(appId, tenantId, ["editor"], "user-2"), noGrant: token(appId, tenantId, ["menu-reader"]) };
}

test("webhook management checks audience, owner, explicit grants and optional permission ceilings", async () => {
  const { send, user, admin, alice, bob, target, noGrant, storage } = webhookFixture();
  assert.equal((await send(user(), "POST", target)).status, 401);
  assert.equal((await send(user(), "POST", target, noGrant)).status, 403);
  assert.equal((await send(admin + "/targets", "GET", undefined, alice)).status, 403);
  assert.equal((await send(user(), "POST", { ...target, url: "https://127.0.0.1/" }, alice)).status, 400);
  assert.equal((await send(user(), "POST", { ...target, permissions: ["read.secrets"] }, alice)).status, 403);
  assert.equal((await send(user(), "POST", { ...target, eventId: "paid", permissions: [] }, alice)).status, 403);
  assert.equal((await send(user(), "POST", { ...target, padding: "x".repeat(70_000) }, alice)).status, 413);
  const created = await send(user(), "POST", { ...target, ownerId: "user-2" }, alice);
  assert.equal(created.status, 201);
  const first = await created.json();
  assert.equal(first.ownerId, "user-1");
  assert.ok(first.secret);
  assert.deepEqual(first.permissions, ["webhook", "read.balance"]);
  const path = user("/" + first.id);
  assert.deepEqual(await (await send(user(), "GET", undefined, bob)).json(), []);
  assert.equal((await send(path, "PATCH", { enabled: false }, bob)).status, 404);
  assert.equal((await send(path, "DELETE", undefined, bob)).status, 404);
  assert.equal((await send(path, "PATCH", { permissions: ["read.secrets"] }, alice)).status, 403);
  const edited = await (await send(path, "PATCH", { permissions: [] }, alice)).json();
  assert.deepEqual(edited.permissions, []);
  assert.notEqual(edited.revision, first.revision);
  assert.equal(edited.secret, undefined);
  const list = await (await send(user(), "GET", undefined, alice)).json();
  assert.equal(list.length, 1);
  assert.equal(list[0].secret, undefined);
  storage.config.apps[0].auth!.serviceId = uuidv7();
  assert.deepEqual(await (await send(user(), "GET", undefined, alice)).json(), []);
  assert.equal((await send(path, "DELETE", undefined, alice)).status, 404);
  storage.config.apps[0].auth = undefined;
  assert.equal((await send(user(), "GET", undefined, alice)).status, 404);
});

test("provider changes allow admin disable and prevent silent subscription transfer", async () => {
  const { storage, send, user, admin, root, alice, target, tenantId, serviceId } = webhookFixture();
  const subscription = await (await send(user(), "POST", target, alice)).json();
  const url = "/.well-known/bp/admin/tenants/" + tenantId + "/services/" + serviceId + "/migrate-to-shared/preview";
  const preview = await (await send(url, "GET", undefined, root)).json();
  assert.ok(preview.blockers.some((message: string) => message.includes("webhook targets")));
  const auth = storage.config.apps[0].auth!;
  const original = auth.serviceId;
  auth.serviceId = uuidv7();
  const path = admin + "/targets/" + subscription.id;
  const response = await send(path, "PATCH", { enabled: false }, root);
  assert.equal(response.status, 200);
  const updated = await response.json();
  assert.equal(updated.enabled, false);
  assert.notEqual(updated.revision, subscription.revision);
  assert.equal((await send(path, "PATCH", { enabled: true }, root)).status, 409);
  auth.serviceId = original;
  assert.equal((await send(user("/" + subscription.id), "PATCH", { enabled: true }, alice)).status, 200);
  purgeServiceReferences(storage.config, tenantId, original);
  assert.equal(storage.config.webhooks.targets[0].enabled, false);
  assert.equal(storage.config.webhooks.targets[0].disabledReason, "auth_changed");
});

test("global and user switches retain and invalidate affected targets until explicitly enabled", async () => {
  const { send, user, admin, root, alice, target, tenantId, appId, serviceId, cpState } = webhookFixture();
  const subscribe = async (targetApp?: string) => {
    const response = await send(admin + "/targets", "POST", {
      ...target, tenantId, appId: targetApp, serviceId, permissions: ["read.balance"]
    }, root);
    assert.equal(response.status, 201);
    return response.json();
  };
  assert.equal((await send(admin + "/targets", "POST", { ...target, tenantId, serviceId }, root)).status, 400);
  const tenantTarget = await subscribe();
  const appTarget = await subscribe(appId);
  const mine = await (await send(user(), "POST", target, alice)).json();
  const path = user("/" + mine.id);
  const all = async () => (await send(admin + "/targets", "GET", undefined, root)).json();
  const toggle = async (enabled: boolean, selected?: string) =>
    (await send(admin + "/settings", "PATCH", { tenantId, appId: selected, enabled }, root)).status;
  assert.equal((await (await send(user(), "GET", undefined, alice)).json()).length, 1);
  assert.equal(await toggle(false, appId), 200);
  assert.deepEqual((await all()).map(entry => entry.enabled), [true, true, false]);
  assert.equal((await send(path, "PATCH", { enabled: true }, alice)).status, 403);
  assert.equal((await send(user(), "POST", target, alice)).status, 403);
  assert.equal(await toggle(true, appId), 200);
  const disabled = await (await send(user(), "GET", undefined, alice)).json();
  assert.equal(disabled[0].disabledReason, "app_disabled");
  const ownerTarget = admin + "/targets/" + mine.id;
  assert.equal((await send(ownerTarget, "PATCH", { enabled: true }, root)).status, 403);
  assert.equal((await send(ownerTarget, "PATCH", { url: "https://new.example" }, root)).status, 403);
  assert.equal((await send(ownerTarget, "PATCH", { permissions: [] }, root)).status, 403);
  const renamed = await (await send(path, "PATCH", { url: "https://new.example" }, alice)).json();
  assert.equal(renamed.disabledReason, "app_disabled");
  assert.notEqual(renamed.revision, disabled[0].revision);
  assert.notEqual(disabled[0].revision, mine.revision);
  assert.equal((await send(path, "PATCH", { enabled: true }, alice)).status, 200);
  assert.equal(await toggle(false), 200);
  assert.equal(await toggle(true), 200);
  assert.deepEqual((await all()).map(entry => entry.enabled), [false, false, false]);
  const ticketPath = admin + "/targets/" + tenantTarget.id + "/ticket";
  assert.equal((await send(ticketPath, "POST", { action: "webhook.read" }, alice)).status, 403);
  assert.equal((await send(ticketPath, "POST", { action: "webhook.test" }, root)).status, 403);
  const { ticket } = await (await send(ticketPath, "POST", { action: "webhook.read" }, root)).json();
  const claims = await verifyServiceConfigTicket(ticket, { keyResolver: () => cpState.keyPair.publicKeyPem, issuer: cpState.issuer, serviceId });
  assert.equal(claims.bindingId, tenantTarget.id);
  assert.deepEqual(claims.actions, ["webhook.read"]);
  assert.equal((await send(admin + "/targets/" + appTarget.id, "DELETE", undefined, root)).status, 200);
  assert.equal((await send(path, "DELETE", undefined, alice)).status, 200);
  assert.equal((await all()).length, 1);
  const another = await (await send(user(), "POST", target, alice)).json();
  const anotherPath = admin + "/targets/" + another.id;
  const before = await (await send(user(), "GET", undefined, alice)).json();
  for (const change of [{ url: "https://new.example" }, { permissions: [] }]) {
    const mixed = await send(anotherPath, "PATCH", { enabled: false, ...change }, root);
    assert.equal(mixed.status, 403);
    assert.deepEqual(await (await send(user(), "GET", undefined, alice)).json(), before);
  }
  const stopped = await send(anotherPath, "PATCH", { enabled: false }, root);
  assert.equal(stopped.status, 200);
  const snapshot = await stopped.json();
  assert.equal(snapshot.enabled, false);
  assert.equal((await send(anotherPath, "PATCH", { enabled: true }, root)).status, 403);
  assert.deepEqual(await (await send(user(), "GET", undefined, alice)).json(), [snapshot]);
  assert.equal((await send(anotherPath, "DELETE", undefined, root)).status, 200);
  assert.deepEqual(await (await send(user(), "GET", undefined, alice)).json(), []);
});

test("permission editor stores named grants independently from view grants", async () => {
  const { send, root, appId, serviceId, storage } = webhookFixture();
  const url = "/.well-known/bp/admin/apps/" + appId + "/auth/roles/editor";
  const role = storage.config.apps[0].auth!.roles[0];
  const grants = [{ serviceId, permissions: ["webhook", "read.secrets"] }];
  assert.equal((await send(url, "PUT", { servicePermissions: grants }, root)).status, 200);
  assert.deepEqual(role.servicePermissions, grants);
  assert.equal(role.permissions[0].viewId, "config.index");
  assert.equal((await send(url, "PUT", { servicePermissions: [{ serviceId, permissions: ["unknown"] }] }, root)).status, 400);
  assert.equal((await send(url, "PUT", { namedGrant: "" }, root)).status, 200);
  assert.deepEqual(role.servicePermissions, []);
});
