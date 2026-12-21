import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { chromium } from "@playwright/test";
import { BetterPortalConfigSchema, toHtmlString, uuidv7, type ViewRenderContext } from "@betterportal/framework";
import { hydrateManifestCache } from "../src/plugins/service-betterportal-config-manager/syncApi.js";
import { setConfigManagerRouteContext } from "../src/plugins/service-betterportal-config-manager/routeContext.js";
import { handleGet as getTenants } from "../src/plugins/service-betterportal-config-manager/tenantManagement.js";
import { render as renderTenants } from "../src/plugins/service-betterportal-config-manager/bp-routes/tenants/_renderer.bootstrap5/GET.js";
import { render as renderSetup } from "../src/plugins/service-betterportal-config-manager/bp-routes/tenants/_renderer.bootstrap5/setup.GET.js";

const require = createRequire(import.meta.url);
const ctx = {
  route: ({ path, query, component }: { path: string; query?: Record<string, string>; component?: string }) => {
    const url = new URL(path, "https://config.test");
    if (component) url.searchParams.set("_c", component);
    for (const [k,v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    return { absoluteViewPath: url.href, absoluteUiPath: url.href };
  }
} as unknown as ViewRenderContext;

function fixture() {
  const tenantId = uuidv7(), appId = uuidv7(), shellId = uuidv7(), serviceId = uuidv7();
  const createdAt = new Date().toISOString();
  const config = BetterPortalConfigSchema.parse({
    tenants: [{ id: tenantId, slug: "t", title: "Test", services: [
      { id: shellId, hostname: "https://theme.test/prefix/", createdAt },
      { id: serviceId, hostname: "https://views.test", createdAt }
    ] }],
    apps: [{ id: appId, tenantId, slug: "a", title: "Website", hostnames: ["site.test", "www.site.test"],
      shell: { serviceId: shellId }, routes: [{ id: uuidv7(), path: "/hello", serviceId, viewId: "hello", operations: ["read"] }]
    }],
    manifestCache: [
      { serviceId: shellId, manifestVersion: "1", fetchedAt: createdAt, capabilities: ["theme.setup.embedded.v1"],
        shell: { service: "embedded", renderer: "bootstrap5", fragments: [] } },
      { serviceId, manifestVersion: "1", fetchedAt: createdAt, viewIndex: { hello: {
        viewId: "hello", path: "/hello", title: "Hello", description: "Test", components: ["summary"],
        operations: [{ operationId: "read", method: "GET", title: "Read", description: "Example", renderable: true,
          renderers: ["bootstrap5"], renderModes: ["page"], authRequired: false }],
        fragments: [{ fragmentId: "detail.status", operationId: "read", targetPath: "/hello", method: "GET" }]
      } } }
    ]
  });
  setConfigManagerRouteContext({ storage: { loadConfig: async () => config } as never, cpState: {} as never, serviceBaseUrl: "https://config.test" });
  return { config, tenant: config.tenants[0], app: config.apps[0], manifest: config.manifestCache[0] };
}

const list = () => getTenants({ query: {} } as never);
const details = (setupAppId: string) => getTenants({ query: { setupAppId } } as never);

test("only an active shell with a recognized setup contract advertises the wizard", async () => {
  const { config, tenant, app, manifest } = fixture();
  const summary = await list();
  assert.equal(summary.setup, undefined);
  assert.equal(summary.apps[0].shellSetup, "embedded");
  assert.doesNotMatch(JSON.stringify(summary.apps), /theme\.test|detail\.status/);
  const model = await details(app.id);
  assert.deepEqual(model.apps, []);
  assert.deepEqual(model.setup?.views[0].components, ["summary"]);
  assert.deepEqual(model.setup?.views[0].fragments, ["detail.status"]);
  assert.equal((await details(uuidv7())).setup, undefined);
  for (const service of ["bootstrap1", "bootstrap2", "embedded"]) {
    manifest.shell!.service = service;
    manifest.capabilities = ["theme", "theme.setup.embedded.v2"];
    assert.doesNotMatch(toHtmlString(renderTenants(await list(), ctx)), /Setup wizard/);
    assert.equal((await details(app.id)).setup, undefined);
  }
  manifest.capabilities = ["theme.setup.embedded.v1"];
  tenant.active = false;
  assert.equal((await details(app.id)).setup, undefined);
  tenant.active = true;
  tenant.services[0].enabled = false;
  assert.equal((await list()).apps[0].shellSetup, undefined);
  tenant.services[0].enabled = true;
  config.manifestCache = [];
  assert.equal((await list()).apps[0].shellSetup, undefined);
  app.shell = undefined;
  assert.equal((await list()).apps[0].shellSetup, undefined);
});

test("stale capability cache cannot enable setup after removal or a renderer change", async t => {
  const { config, app, manifest } = fixture();
  hydrateManifestCache(config);
  t.after(() => hydrateManifestCache(BetterPortalConfigSchema.parse({})));
  manifest.shell!.renderer = "embedded";
  assert.equal((await list()).apps[0].shellSetup, undefined);
  assert.equal((await details(app.id)).setup, undefined);
  manifest.shell!.renderer = "bootstrap5";
  manifest.capabilities = [];
  assert.equal((await details(app.id)).setup, undefined);
  config.manifestCache = [];
  assert.equal((await list()).apps[0].shellSetup, undefined);
  assert.equal((await details(app.id)).setup, undefined);
});

test("shared activation must match the app and remain enabled when the sidebar is opened", async () => {
  const { config, app, manifest } = fixture();
  const activationId = uuidv7();
  manifest.serviceId = "shared";
  config.sharedServiceCatalog = [{ id: "shared", title: "Shell", enabled: true, baseUrl: "https://shared.test" } as never];
  config.sharedServiceActivations = [{ id: activationId, tenantId: app.tenantId, sharedServiceId: "shared", appId: app.id,
    enabled: true, activatedAt: new Date().toISOString() }];
  app.shell = { serviceId: activationId };
  assert.equal((await details(app.id)).setup?.base, "https://shared.test");
  config.sharedServiceActivations[0].appId = uuidv7();
  assert.equal((await details(app.id)).setup, undefined);
  config.sharedServiceActivations[0].appId = app.id;
  config.sharedServiceCatalog[0].enabled = false;
  assert.equal((await details(app.id)).setup, undefined);
});

test("connection guidance includes only enabled, available Embedded fragment assignments", async () => {
  const { tenant, app } = fixture();
  const service = { ...tenant.services[1], id: uuidv7(), hostname: "https://fragments.test/widgets" };
  tenant.services.push(service);
  const assignment = { serviceId: service.id, fragmentId: "offer", targetPath: "/offer", enabled: true };
  const origins = async () => (await details(app.id)).setup!.connections;
  const initial = await origins();
  app.fragments.other = [assignment];
  assert.deepEqual(await origins(), initial);
  app.fragments.embedded = [assignment, { ...assignment, fragmentId: "banner" }];
  assert.deepEqual(await origins(), [...initial, "https://fragments.test"]);
  app.fragments.embedded = [{ ...assignment, enabled: false }];
  assert.deepEqual(await origins(), initial);
  app.fragments.embedded = [assignment];
  service.enabled = false;
  assert.deepEqual(await origins(), initial);
});

test("incomplete panels cannot interrupt another wizard or mask its appearance with a route parameter", async t => {
  const { tenant, app } = fixture();
  const panel = async () => toHtmlString(renderSetup(await details(app.id), ctx));
  const base = tenant.services[0].hostname;
  tenant.services[0].hostname = "http://theme.test";
  const badBase = await panel();
  tenant.services[0].hostname = base;
  app.hostnames = ["site.test/invalid"];
  const badHost = await panel();
  app.hostnames = ["site.test"];
  app.routes[0].path = "/hello/:appearance";
  const valid = await panel();
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.setContent(`<script>var __name = value => value;</script>${badBase}${badHost}${valid}`);
  assert.deepEqual(errors, []);
  assert.equal(await page.locator("[data-shell-setup]").count(), 1);
  assert.equal(await page.getByRole("alert").count(), 2);
  await page.getByLabel("Show").selectOption("component");
  await page.locator("[name=view]").selectOption("hello");
  await page.getByLabel("Published name").fill("summary");
  await page.getByRole("textbox", { name: "appearance", exact: true }).fill("custom");
  await page.getByRole("combobox", { name: "Appearance", exact: true }).selectOption("dark");
  const snippet = await page.getByLabel("Installation code").inputValue();
  assert.match(snippet, /data-bp-params="{&quot;appearance&quot;:&quot;custom&quot;}"/);
  assert.match(snippet, /data-bp-theme="dark"/);
  assert.deepEqual(errors, []);
});

test("wizard loads on demand and generates usable page and secondary snippets", async t => {
  const { app, manifest } = fixture();
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  const css = readFileSync(require.resolve("bootstrap/dist/css/bootstrap.min.css"), "utf8");
  const bootstrap = readFileSync(require.resolve("bootstrap/dist/js/bootstrap.bundle.min.js"), "utf8");
  const htmx = readFileSync(require.resolve("htmx.org/dist/htmx.min.js"), "utf8");
  let requests = 0;
  await page.route("https://config.test/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/") {
      const body = toHtmlString(renderTenants(await list(), ctx));
      return route.fulfill({ contentType: "text/html", body: `<!doctype html><style>${css}</style><script>var __name = value => value;</script><script>${bootstrap}</script><script>${htmx}</script><main>${body}</main>` });
    }
    assert.equal(url.searchParams.get("setupAppId"), app.id);
    assert.equal(url.searchParams.get("_c"), "setup");
    requests++;
    return route.fulfill({ contentType: "text/html", body: toHtmlString(renderSetup(await details(app.id), ctx)) });
  });
  await page.goto("https://config.test/");
  assert.equal(requests, 0);
  await page.getByRole("button", { name: "Setup wizard" }).click();
  const wizard = page.getByRole("dialog");
  await wizard.getByRole("link", { name: "Open https://site.test/hello" }).waitFor({ timeout: 3500 })
    .catch(error => { throw new Error(errors.join(", ") || error.message); });
  assert.equal(requests, 1);
  const snippet = wizard.getByLabel("Installation code");
  assert.equal(await snippet.inputValue(), '<script defer src="https://theme.test/prefix/embed.js"></script>\n<div data-bp-embed></div>');
  const appearance = wizard.getByLabel("Appearance");
  for (const choice of ["light", "dark", "system", "host"]) {
    await appearance.selectOption(choice);
    assert.ok((await snippet.inputValue()).includes('data-bp-theme="' + choice + '"'));
  }
  await wizard.getByLabel("Preload website settings").check();
  assert.match(await snippet.inputValue(), /^<link rel="preload" as="fetch" crossorigin="anonymous" href="https:\/\/theme.test\/prefix\/\.well-known\/bp\/embed\/v1">/);
  await wizard.getByRole("button", { name: "Copy header" }).click();
  await wizard.getByRole("status").filter({ hasText: /Copied|manually/ }).waitFor({ timeout: 1500 });
  await wizard.getByLabel("Registered website").selectOption("https://www.site.test");
  const verification = wizard.locator("[data-verify]:visible");
  assert.equal(await verification.count(), 1);
  assert.equal(await verification.getAttribute("href"), "https://www.site.test/hello");
  await wizard.getByLabel("Registered website").evaluate((select: HTMLSelectElement) => {
    select.selectedOptions[0].value = "https://other.example";
    select.dispatchEvent(new Event("change"));
  });
  assert.equal(await verification.getAttribute("href"), "https://www.site.test/hello");
  await wizard.getByLabel("Show").selectOption("component");
  await wizard.locator("[name=view]").selectOption("hello");
  await wizard.getByLabel("Published name").fill("/unmounted");
  assert.equal(await snippet.inputValue(), "");
  await wizard.getByLabel("Published name").fill("summary");
  assert.doesNotMatch(await snippet.inputValue(), /preload/);
  assert.match(await snippet.inputValue(), /data-bp-theme="host"/);
  await appearance.selectOption("");
  assert.doesNotMatch(await snippet.inputValue(), /data-bp-theme/);
  assert.match(await snippet.inputValue(), /data-bp-component="summary" data-bp-view="hello"/);
  await wizard.getByLabel("Show").selectOption("fragment");
  await wizard.getByLabel("Published name").fill("detail.status");
  assert.match(await snippet.inputValue(), /data-bp-fragment="detail.status"/);
  assert.doesNotMatch(await snippet.inputValue(), /data-bp-(app|route)/);
  await wizard.getByRole("button", { name: "Copy container" }).click();
  await wizard.getByRole("status").filter({ hasText: /Copied|manually/ }).waitFor({ timeout: 1500 });
  await page.keyboard.press("Escape");
  await wizard.waitFor({ state: "hidden", timeout: 2000 });
  manifest.capabilities = [];
  await page.getByRole("button", { name: "Setup wizard" }).click();
  await wizard.getByRole("alert").filter({ hasText: "no longer supports setup" }).waitFor({ timeout: 2000 });
  assert.equal(await snippet.count(), 0);
  assert.deepEqual(errors, []);
});
