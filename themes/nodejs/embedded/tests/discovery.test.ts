import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryServiceConfigStore, ScopedServiceConfigSchema, uuidv7 } from "@betterportal/framework";
import { createBetterPortalApp } from "@betterportal/framework/lib/runtime/h3.js";
import { Plugin } from "../src/plugins/service-betterportal-theme-embedded/index.js";
import { EmbeddedManifest, renderEmbeddedHostPage } from "../src/plugins/service-betterportal-theme-embedded/shell/index.js";
import { EMBED_DISCOVERY_PATH } from "../src/plugins/service-betterportal-theme-embedded/discovery.js";

const origin = "https://shop.example";
const theme = "https://theme.example";
const tenantId = uuidv7(), appId = uuidv7(), serviceId = uuidv7(), authId = uuidv7(), shellId = uuidv7();
const published = { required: false, permissions: [] };
const protectedView = { required: true, permissions: [] };

function fixture() {
  const view = (path: string, viewId: string, required = false) => ({
    id: uuidv7(), path, viewId, serviceId, kind: "page", resolvedServicePath: path,
    operations: ["read", "write"], resolvedMethods: ["GET", "POST"],
    resolvedAuth: [
      { operationId: "read", method: "GET", auth: required ? protectedView : published },
      { operationId: "write", method: "POST", auth: protectedView }
    ]
  });
  const config = ScopedServiceConfigSchema.parse({
    serviceIdentity: { id: shellId }, managementOrigins: [],
    tenants: [{ id: tenantId, slug: "store", title: "Store", services: [
      [shellId, theme], [serviceId, "https://content.example/base/"], [authId, "https://auth.example"]
    ].map(([id, hostname]) => ({ id, hostname, createdAt: new Date().toISOString() })) }],
    apps: [{ id: appId, tenantId, slug: "shop", title: "Shop", hostnames: ["shop.example"], originOverrides: ["https://extra.example"],
      shell: { serviceId: shellId, service: "embedded", renderer: "bootstrap5" },
      auth: { serviceId: authId, expectedIssuer: "https://auth.example", expectedAudience: "shop", jwksUri: "https://auth.example/keys",
        roles: [{ id: "reader", title: "Reader", permissions: [{ serviceId, viewId: "hidden", permissions: ["read"] }] }] },
      routes: [view("/home", "home"), view("/orders/:id", "order"), view("/orders/private", "hidden", true),
        view("/receipts/:id", "receipt"), { ...view("/signin", "login"), serviceId: authId, resolvedServicePath: "/login" }],
      fragments: { embedded: [{ serviceId, fragmentId: "summary", targetPath: "/summary", enabled: true,
        resolvedPolicy: { viewId: "summary", operationId: "read", auth: published } }] }
    }]
  });
  const plugin = Object.create(Plugin.prototype) as any;
  const app = createBetterPortalApp();
  Object.assign(plugin, {
    app, configStore: new InMemoryServiceConfigStore(), scopedConfig: config, registeredRoutes: [], manifest: EmbeddedManifest, requireBetterPortalConfigSource: true,
    observability: { startSpan() { return { end() {}, error() {} }; } }
  });
  app.use("/**", event => plugin.handleWithCors(event));
  app.use("/**", event => plugin.requireTenantConfigSource(event));
  plugin.registerRoutes();
  const request = async (headers: Record<string, string> = { origin }, method = "GET", path = EMBED_DISCOVERY_PATH) =>
    app.fetch(new Request(theme + path, { method, headers }));
  return { config, plugin, request };
}

test("discovery uses exact website origins and never falls back to request host or an override", async () => {
  const { config, request } = fixture();
  for (const headers of [{}, { host: "shop.example" }, { origin: "null", referer: origin }, { origin: "https://shop.example:444" },
    { origin: "http://shop.example" }, { origin: "https://extra.example" }, { origin, referer: "https://other.example" }]) {
    const response = await request(headers as Record<string, string>);
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.ok(!(await response.text()).includes(appId));
  }
  assert.equal((await request({ referer: origin + "/orders/45?view=detail" })).status, 200);
  config.apps.push({ ...config.apps[0], id: uuidv7(), hostnames: ["shop.example:444"] });
  assert.equal((await request()).status, 403);
});

test("discovery requires the actual enabled installation or its shared activation", async () => {
  const { config, request } = fixture();
  config.serviceIdentity!.id = uuidv7();
  assert.equal((await request()).status, 403);
  config.tenants[0].services[0].sharedServiceId = config.serviceIdentity!.id;
  assert.equal((await request()).status, 200);
  config.tenants[0].services[0].enabled = false;
  assert.equal((await request()).status, 403);
  config.tenants[0].services[0].enabled = true;
  config.apps[0].shell!.service = "bootstrap1";
  assert.equal((await request()).status, 403);
});

test("anonymous and authenticated discovery differ by authorized routes and methods", async () => {
  const { plugin, request } = fixture();
  const response = await request();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), origin);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.match(response.headers.get("vary")!, /Authorization/);
  const data = await response.json() as any;
  assert.equal(data.version, 1);
  assert.equal(data.appId, appId);
  assert.equal(data.authenticated, false);
  assert.equal(data.authBaseUrl, "https://auth.example");
  assert.equal(data.loginPath, "/signin");
  assert.deepEqual(data.routes.map((route: any) => route.href), ["/home", "/receipts/:id", "/signin", "/summary"]);
  assert.equal(data.routes[0].serviceBaseUrl, "https://content.example/base");
  assert.deepEqual(data.routes[0].methods, ["GET"]);
  assert.equal(data.routes[3].id, "fragment:summary");
  assert.equal(data.routes[3].servicePath, "/summary?_f=embedded.summary");
  assert.doesNotMatch(JSON.stringify(data), /hidden|private|resolvedPolicy|resolvedAuth/);
  plugin.getJwtVerifier = () => ({ verify: async () => ({ tenantId, appId, aud: "shop", roles: ["reader"] }) });
  const signedIn = await (await request({ origin, authorization: "Bearer fixture" })).json() as any;
  assert.equal(signedIn.authenticated, true);
  assert.ok(signedIn.routes.some((route: any) => route.href === "/orders/private"));
  assert.ok(signedIn.routes.some((route: any) => route.href === "/orders/:id"));
  plugin.navigationAccess = async () => ({ status: "unknown" });
  assert.equal((await request()).status, 503);
});

test("assigned fragment URLs preserve nested queries and raw bindings while replacing the selector", async () => {
  const { config, request } = fixture();
  const target = "/items?next=/search?q=tea&sort=created:desc&kind=:type&literal=%3Atype&tag=a%20b&tag=c";
  config.apps[0].fragments.embedded[0].targetPath = target + "&%5Ff=old&_f=wrong";
  const { routes } = await (await request()).json() as { routes: Array<{ id: string; servicePath: string }> };
  assert.equal(routes.find(route => route.id === "fragment:summary")?.servicePath, target + "&_f=embedded.summary");
});

test("discovery uses app theme, tenant setting and explicit app mode in order", async () => {
  const { config, plugin, request } = fixture();
  const ticket = {tenantId};
  const readMode = async () => (await (await request()).json() as any).themeMode;
  config.apps[0].themeConfig.mode = "dark";
  assert.equal(await readMode(), "dark");
  plugin.configStore.write(tenantId, undefined, {mode:"light"}, ticket);
  assert.equal(await readMode(), "light");
  plugin.configStore.write(tenantId, uuidv7(), {mode:"dark"}, ticket);
  assert.equal(await readMode(), "light");
  plugin.configStore.write(tenantId, appId, {mode:"system"}, ticket);
  assert.equal(await readMode(), "system");
  plugin.configStore.clearKey(tenantId, appId, "mode", ticket);
  assert.equal(await readMode(), "light");
  plugin.configStore.clearKey(tenantId, undefined, "mode", ticket);
  assert.equal(await readMode(), "dark");
});

test("API routes do not suppress a permitted dynamic page, and POST-only actions stay available", async () => {
  const { config, request } = fixture();
  const routes = config.apps[0].routes;
  routes.push({ ...routes[0], id: uuidv7(), kind: "api", path: "/receipts/new", resolvedServicePath: "/create" });
  routes.push({ ...routes[0], id: uuidv7(), path: "/action", resolvedServicePath: "/action",
    resolvedMethods: ["POST"], operations: ["write"],
    resolvedAuth: [{ operationId: "write", method: "POST", auth: published }] });
  routes.push({ ...routes.at(-1)!, id: uuidv7(), kind: "api", path: "/home" });
  const result = await (await request()).json() as any;
  assert.ok(result.routes.some((r: any) => r.href === "/home" && r.kind === "page"));
  assert.ok(result.routes.some((r: any) => r.href === "/home" && r.kind === "api" && r.methods[0] === "POST"));
  assert.ok(result.routes.some((r: any) => r.href === "/receipts/:id" && r.kind === "page"));
  assert.ok(result.routes.some((r: any) => r.href === "/receipts/new" && r.kind === "api"));
  assert.deepEqual(result.routes.find((r: any) => r.href === "/action").methods, ["POST"]);
});

test("preflight permits only approved websites and the discovery headers", async () => {
  const { request } = fixture();
  const headers = { origin, "access-control-request-method": "GET", "access-control-request-headers": "Authorization" };
  const response = await request(headers, "OPTIONS");
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), origin);
  assert.equal(response.headers.get("access-control-allow-credentials"), null);
  assert.match(response.headers.get("access-control-allow-headers")!, /Authorization/);
  assert.equal((await request({ ...headers, "access-control-request-method": "POST" }, "OPTIONS")).status, 403);
  assert.equal((await request({ ...headers, "access-control-request-headers": "x-other" }, "OPTIONS")).status, 403);
  assert.equal((await request({ ...headers, origin: "https://other.example" }, "OPTIONS")).status, 403);
  assert.equal((await request({ origin }, "POST")).status, 405);
});

test("the bootstrap5 renderer and setup capability match the standalone stylesheet", () => {
  const { plugin } = fixture();
  for (const manifest of [plugin.definition().manifest, EmbeddedManifest]) {
    assert.equal(manifest.shell.service, "embedded");
    assert.equal(manifest.shell.renderer, "bootstrap5");
    assert.ok(manifest.capabilities.includes("theme.setup.embedded.v1"));
    assert.deepEqual(manifest.configSchemas.map((s: {scope:string}) => s.scope), ["tenant", "app"]);
  }
  const doc = renderEmbeddedHostPage({ title: "Demo", themeMode:"dark", assetBaseUrl: "/assets", assetVersion: "1", routeLinks: [] });
  assert.match(doc, /data-bs-theme="dark" data-bp-theme-default="dark"/);
  assert.match(renderEmbeddedHostPage({title:"Demo", assetBaseUrl:"/assets", routeLinks:[], themeMode:"system"}),
    /data-bp-theme-default="system"/);
  assert.match(doc, /href="\/assets\/bootstrap\.css\?v=1"/);
});

test("public assets are isolated from app discovery even before configuration sync", async () => {
  const { plugin, request } = fixture();
  plugin.scopedConfig = null;
  assert.equal((await request()).status, 503);
  const crossSite = { origin: "https://other.example" };
  const css = await request(crossSite, "GET", "/_themes/embedded/assets/bootstrap.css");
  assert.match(css.headers.get("content-type")!, /text\/css/);
  assert.equal(css.headers.get("access-control-allow-origin"), "*");
  const script = await request(crossSite, "GET", "/embed.js");
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type")!, /javascript/);
  assert.equal(script.headers.get("access-control-allow-origin"), "*");
  assert.match(script.headers.get("cache-control")!, /max-age=300/);
  assert.equal((await request({ "if-none-match": script.headers.get("etag")! }, "GET", "/embed.js")).status, 304);
});
