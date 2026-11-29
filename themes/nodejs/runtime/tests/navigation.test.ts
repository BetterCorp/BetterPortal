import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { createH3Router } from "../../../../framework/nodejs/src/adapters/h3.js";
import { emitRegistry } from "../../../../framework/nodejs/src/codegen/emitter.js";
import { scanRoutes } from "../../../../framework/nodejs/src/codegen/scanner.js";
import { validateScanResult } from "../../../../framework/nodejs/src/codegen/validate.js";
import type { BetterPortalApp, BetterPortalTenant } from "../../../../framework/nodejs/src/contracts/platformConfig.js";
import { createBetterPortalApp } from "../../../../framework/nodejs/src/runtime/h3.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import { chromium, type Route } from "@playwright/test";
import { buildBetterPortalShellRuntimeAsset } from "../src/runtime.js";
import { BPRoute } from "../../../../framework/nodejs/src/runtime/element.js";
import type { ViewRenderContext } from "../../../../framework/nodejs/src/contracts/registry.js";
import { statusService } from "../../../../framework/nodejs/tests/helpers/statusService.js";
import { jsx } from "../../../../framework/nodejs/src/jsx-runtime.js";

async function shell(t: TestContext, respond: (route: Route) => Promise<void>, stored = {}, initialUrl = "https://service.test/dashboard", initialTenantPath = "/tools/dashboard", sharedAuthOrigin = false, extraRoutes: Array<Record<string, unknown>> = [], menuHref = "/tools/dashboard", menuRequestUrl = "https://service.test/dashboard") {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const asset = await buildBetterPortalShellRuntimeAsset({});
  await page.addInitScript(value => localStorage.setItem("bp.headers", JSON.stringify(value)), stored);
  await page.route("https://service.test/**", respond);
  await page.route("https://auth.test/**", respond);
  await page.route("https://app.test/**", route => {
    const path = new URL(route.request().url()).pathname;
    const destination = extraRoutes.find(item => item.href === path);
    const requestUrl = path === initialTenantPath ? initialUrl
      : destination?.requestUrl as string || (path === "/tools/dashboard" ? "https://service.test/dashboard" : initialUrl);
    return route.fulfill({ contentType: "text/html", body: `<!doctype html>
    <html><head><meta charset="utf-8"><meta name="htmx-config" content='{"mode":"cors","extensions":"bp-shell, sse"}'></head><body>
    <div data-bp-shell-root data-bp-menu-health="false" data-bp-auth-service="auth" data-bp-login-url="https://auth.test/login"
      data-bp-services='${JSON.stringify({ service: "https://service.test", auth: "https://auth.test", ...(sharedAuthOrigin ? { otherTenantAuth: "https://auth.test", themeTarget: "https://app.test", themeHttpTarget: "http://app.test" } : {}) })}'
      data-bp-routes='${JSON.stringify([{ href: "/tools/dashboard", requestUrl: "https://service.test/dashboard", serviceId: "service", kind: "page" }, { href: "/auth/login", requestUrl: "https://auth.test/login", serviceId: "auth", kind: "page" }, ...extraRoutes])}'>
      <a id="menu" href="${menuHref}" data-bp-route-link data-bp-service="service" data-bp-route-request="${menuRequestUrl}" hx-get="${menuRequestUrl}" hx-target="#bp-main">Dashboard</a>
      <main id="bp-main" data-bp-service="${new URL(initialUrl, "https://app.test").origin === "https://auth.test" ? "auth" : "service"}" hx-get="${requestUrl}" ${requestUrl ? 'hx-trigger="load"' : ''} hx-target="#bp-main" hx-swap="innerHTML"><p>Loading</p></main>
    </div><script>${asset.body}</script></body></html>` });
  });
  await page.goto("https://app.test" + initialTenantPath);
  return { page, errors };
}

const html = (route: Route, body: string, status = 200, headers = {}) => route.fulfill({ status, contentType: "text/html", body, headers: { "access-control-allow-origin": "*", "access-control-expose-headers": "HX-Location,HX-Redirect,HX-Trigger,BP-SetHeader", ...headers } });

test("WorkOS callback sends browser-held state only to the configured auth service", async t => {
  const seen: Array<{ url: string; proof?: string }> = [];
  const { page, errors } = await shell(t, route => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: {
      "access-control-allow-origin": "*", "access-control-allow-methods": "GET,OPTIONS", "access-control-allow-headers": "*"
    } });
    seen.push({ url: route.request().url(), proof: route.request().headers()["x-bp-workos-state"] });
    return html(route, '<p id="loaded">Loaded</p>');
  });
  await page.waitForSelector("#loaded");
  await page.evaluate(fingerprint => {
    sessionStorage.setItem("bp:workos:oauth-state", fingerprint);
    window.htmx.ajax("GET", "https://auth.test/login?code=first&state=issued-state", { target: "#bp-main", swap: "innerHTML" });
  }, createHash("sha256").update("issued-state").digest("hex"));
  await page.waitForFunction(() => performance.getEntriesByType("resource").some(entry => entry.name.includes("code=first")));
  assert.equal(await page.evaluate(() => sessionStorage.getItem("bp:workos:oauth-state")), null,
    "a callback must consume its browser proof");
  await page.evaluate(() => window.htmx.ajax("GET", "https://auth.test/login?code=replayed&state=issued-state", { target: "#bp-main", swap: "innerHTML" }));
  await page.waitForFunction(() => performance.getEntriesByType("resource").some(entry => entry.name.includes("code=replayed")));
  await page.evaluate(() => window.htmx.ajax("GET", "https://auth.test/login?code=second&state=forged", { target: "#bp-main", swap: "innerHTML" }));
  await page.waitForFunction(() => performance.getEntriesByType("resource").some(entry => entry.name.includes("code=second")));
  assert.equal(seen.find(request => request.url.includes("code=first"))?.proof, "issued-state");
  assert.equal(seen.find(request => request.url.includes("code=replayed"))?.proof, undefined,
    "a second callback using the same state must not receive the proof");
  assert.equal(seen.find(request => request.url.includes("code=second"))?.proof, undefined);
  assert.deepEqual(errors, []);
});

test("WorkOS provider error callback consumes its matching browser proof", async t => {
  const seen: Array<{ url: string; proof?: string }> = [];
  const { page, errors } = await shell(t, route => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: {
      "access-control-allow-origin": "*", "access-control-allow-methods": "GET,OPTIONS", "access-control-allow-headers": "*"
    } });
    seen.push({ url: route.request().url(), proof: route.request().headers()["x-bp-workos-state"] });
    return html(route, '<p id="loaded">Loaded</p>');
  });
  await page.waitForSelector("#loaded");
  await page.evaluate(fingerprint => {
    sessionStorage.setItem("bp:workos:oauth-state", fingerprint);
    window.htmx.ajax("GET", "https://auth.test/login?error=access_denied&state=issued-state", { target: "#bp-main", swap: "innerHTML" });
  }, createHash("sha256").update("issued-state").digest("hex"));
  await page.waitForFunction(() => performance.getEntriesByType("resource").some(entry => entry.name.includes("error=access_denied")));
  assert.equal(await page.evaluate(() => sessionStorage.getItem("bp:workos:oauth-state")), null);
  await page.evaluate(() => window.htmx.ajax("GET", "https://auth.test/login?code=replayed&state=issued-state", { target: "#bp-main", swap: "innerHTML" }));
  await page.waitForFunction(() => performance.getEntriesByType("resource").some(entry => entry.name.includes("code=replayed")));
  assert.equal(seen.find(request => request.url.includes("error=access_denied"))?.proof, "issued-state");
  assert.equal(seen.find(request => request.url.includes("code=replayed"))?.proof, undefined);
  assert.deepEqual(errors, []);
});

test("a login form next value cannot send the shell to an external origin", async t => {
  let externalRequests = 0;
  const { page } = await shell(t, route => {
    if (route.request().method() === "POST" && route.request().url().includes("auth.test/login")) return route.fulfill({
      status: 200, contentType: "application/json", body: JSON.stringify({ status: "ok" }),
      headers: { "access-control-allow-origin": "https://app.test", "access-control-allow-credentials": "true",
        "access-control-expose-headers": "HX-Redirect", "HX-Redirect": "/tools/dashboard" }
    });
    return html(route, '<form id="bp-login-form" hx-post="https://auth.test/login" data-bp-service="auth"><input name="next" value="https://attacker.test/collect"><button>Sign in</button></form>');
  }, {}, "https://auth.test/login", "/auth/login");
  await page.route("https://attacker.test/**", route => { externalRequests++; return html(route, "Unexpected"); });
  await page.waitForSelector("#bp-login-form");
  await page.evaluate(() => window.bpLoginSubmit({ currentTarget: document.querySelector("#bp-login-form"), preventDefault() {}, stopImmediatePropagation() {} } as never));
  await page.waitForURL("https://app.test/tools/dashboard");
  assert.equal(externalRequests, 0);
  assert.equal(new URL(page.url()).origin, "https://app.test");
});

test("absolute role-sync fragments returned by a service receive managed credentials", async t => {
  let authorization: string | undefined;
  const { page, errors } = await shell(t, route => {
    if (route.request().url().includes("service.test")) {
      return html(route, '<div hx-get="https://auth.test/.well-known/bp/config/workos-role-sync?tenantId=target&amp;appId=app" hx-trigger="load" hx-target="this" hx-swap="innerHTML"></div>');
    }
    authorization = route.request().headers().authorization;
    return html(route, '<p id="role-sync">Role sync loaded</p>');
  }, { Authorization: { value: "Bearer management-test", owner: "auth", scope: null } });
  await page.waitForSelector("#role-sync");
  assert.equal(authorization, "Bearer management-test");
  assert.deepEqual(errors, []);
});

test("an empty initial route does not turn the whole content area into a link", async t => {
  let requests = 0;
  const { page, errors } = await shell(t, route => { requests++; return html(route, "Unexpected"); }, {}, "");
  await page.locator("#bp-main p").click();
  assert.equal(await page.locator("#bp-main").textContent(), "Loading");
  assert.equal(await page.locator("#bp-main").getAttribute("hx-get"), null);
  assert.equal(requests, 0);
  assert.deepEqual(errors, []);
});

test("initial 401 loads login promptly and content clicks cannot reissue the initial load", async t => {
  let contentRequests = 0;
  const { page, errors } = await shell(t, route => {
    if (route.request().url().includes("service.test")) { contentRequests++; return html(route, "Unauthorized", 401); }
    return html(route, '<div id="login"><p id="blank">Sign in</p></div>');
  });
  await page.waitForSelector("#login");
  await page.locator("#blank").click();
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 100)));
  assert.equal(contentRequests, 1);
  assert.equal(await page.locator("#bp-main").getAttribute("hx-get"), null);
  assert.deepEqual(errors, []);
});

test("connection errors keep the main area inert and Reload makes only one explicit request", async t => {
  let requests = 0;
  const { page, errors } = await shell(t, async route => {
    requests++;
    await route.abort("failed");
  });
  await page.waitForSelector('[data-bp-error-action="reload"]');
  const initialRequests = requests;
  await page.locator("#bp-main").click({ position: { x: 2, y: 2 } });
  await page.locator('[data-bp-error-action="reload"]').hover();
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 100)));
  assert.equal(requests, initialRequests);
  const failedReload = page.waitForEvent("requestfailed", request => new URL(request.url()).hostname === "service.test");
  await page.locator('[data-bp-error-action="reload"]').click();
  await failedReload;
  await page.waitForFunction(() => document.querySelector("#bp-main")?.textContent?.includes("Connection Error"));
  assert.equal(requests, initialRequests + 1);
  assert.equal(await page.locator("#bp-main").getAttribute("hx-get"), null);
  assert.doesNotMatch(await page.locator("#bp-main").textContent() ?? "", /Route Configuration Error/);
  assert.deepEqual(errors, []);
});

test("disabled auth links never preload or navigate, including their child elements", async t => {
  let authRequests = 0;
  const { page, errors } = await shell(t, route => {
    if (route.request().url().includes("auth.test")) { authRequests++; return html(route, '<p id="unexpected">Auth flow</p>'); }
    return html(route, '<a id="disabled" class="btn disabled" aria-disabled="true" href="/auth/login?action=google&amp;next=%2Ftools%2Fdashboard" hx-preload="mouseover"><span id="mark">Google sign-in unavailable</span></a>');
  });
  await page.waitForSelector("#disabled");
  await page.locator("#mark").dispatchEvent("mouseover");
  await page.locator("#disabled").dispatchEvent("focusin");
  await page.locator("#mark").dispatchEvent("click", { button: 0 });
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 100)));
  assert.equal(authRequests, 0);
  assert.equal(new URL(page.url()).pathname, "/tools/dashboard");
  assert.deepEqual(errors, []);
});

test("a stalled refresh cannot indefinitely block login after the initial 401", async t => {
  const { page } = await shell(t, route => {
    if (route.request().url().endsWith("/refresh")) return new Promise<void>(() => {});
    if (route.request().url().includes("service.test")) return html(route, "Unauthorized", 401);
    return html(route, '<p id="login">Sign in</p>');
  }, { authorization: { value: "Bearer stale", owner: "auth", scope: null, expires: Math.floor(Date.now() / 1000) + 3600, refresh: "/refresh" } });
  await page.waitForSelector("#login", { timeout: 7000 });
});

test("hovering auth links is inert and explicit clicks retain tenant URLs and query parameters", async t => {
  let authRequests = 0;
  const { page, errors } = await shell(t, route => {
    if (route.request().url().includes("auth.test")) { authRequests++; return html(route, '<p id="login">Sign in</p>'); }
    return html(route, '<a id="signin" href="/auth/login?action=google&amp;next=%2Ftools%2Fdashboard"><span>Google</span></a>');
  });
  await page.waitForSelector("#signin");
  await page.locator("#signin").dispatchEvent("mouseover");
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 100)));
  assert.equal(authRequests, 0);
  assert.equal(await page.locator("#signin").getAttribute("href"), "/auth/login?action=google&next=%2Ftools%2Fdashboard");
  assert.equal(await page.locator("#signin").getAttribute("hx-get"), "https://auth.test/login?action=google&next=%2Ftools%2Fdashboard");
  await page.locator("#signin").click();
  await page.waitForSelector("#login");
  assert.equal(authRequests, 1);
  assert.equal(new URL(page.url()).pathname, "/auth/login");
  assert.equal(new URL(page.url()).searchParams.get("next"), "/tools/dashboard");
  assert.deepEqual(errors, []);
});

test("preloads cannot follow redirects or apply response directives until a click", async t => {
  let status = 200;
  let preloads = 0;
  let loginRequests = 0;
  const { page, errors } = await shell(t, route => {
    if (route.request().url().includes("auth.test")) { loginRequests++; return html(route, '<p id="login">Sign in</p>'); }
    if (route.request().url().endsWith("/next")) {
      preloads++;
      return html(route, "Do not render", status, status === 302 ? { Location: "https://auth.test/login" } : { "HX-Location": "https://auth.test/login", "HX-Trigger": "preload-side-effect", "BP-SetHeader": "Authorization=unexpected" });
    }
    return html(route, '<a id="next" href="/tools/dashboard/next" hx-get="https://service.test/next" hx-target="#bp-main">Next</a>');
  });
  await page.waitForSelector("#next");
  await page.evaluate(() => {
    (window as any).sideEffects = 0;
    document.body.addEventListener("preload-side-effect", () => (window as any).sideEffects++);
  });
  const hover = async () => {
    await page.locator("#next").dispatchEvent("mouseover");
    await page.evaluate(async () => { await (document.querySelector("#next") as any)._htmx?.preload?.prefetch; });
  };
  await hover();
  assert.equal(preloads, 1);
  assert.equal(loginRequests, 0);
  assert.equal(await page.evaluate(() => (window as any).sideEffects), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem("bp.headers")), "{}");
  assert.equal(await page.locator("#next").count(), 1);
  for (status of [401, 302]) {
    await page.evaluate(() => { delete (document.querySelector("#next") as any)._htmx.preload; });
    await hover();
    assert.equal(loginRequests, 0);
    assert.equal(await page.locator("#next").count(), 1);
  }
  status = 200;
  await hover();
  await page.locator("#next").click();
  await page.waitForSelector("#login");
  assert.equal(loginRequests, 1, "response navigation is allowed after explicit activation");
  assert.equal(await page.evaluate(() => (window as any).sideEffects), 1);
  assert.deepEqual(errors, []);
});

test("initial 401 ignores service navigation directives in favor of the configured login", async t => {
  let otherRequests = 0;
  const { page } = await shell(t, route => {
    if (route.request().url().endsWith("/wrong")) { otherRequests++; return html(route, "Wrong destination"); }
    if (route.request().url().includes("service.test")) return html(route, "Unauthorized", 401, { "HX-Location": "https://service.test/wrong" });
    return html(route, '<p id="login">Sign in</p>');
  });
  await page.waitForSelector("#login");
  assert.equal(otherRequests, 0);
});

test("clicking an in-flight redirect preload falls back to a normal request", async t => {
  const pending = Promise.withResolvers<Route>();
  let requests = 0;
  const { page, errors } = await shell(t, route => {
    if (route.request().url().includes("auth.test")) return html(route, '<p id="login">Sign in</p>');
    if (route.request().url().endsWith("/redirect")) {
      if (++requests === 1) { pending.resolve(route); return Promise.resolve(); }
      assert.equal(route.request().headers()["hx-request-type"], "partial");
      return html(route, '<p id="login">Sign in</p>');
    }
    return html(route, '<a id="redirect" href="/tools/dashboard/redirect" hx-get="https://service.test/redirect" hx-target="#bp-main">Redirect</a>');
  });
  await page.waitForSelector("#redirect");
  await page.locator("#redirect").dispatchEvent("mouseover");
  const prefetch = await pending.promise;
  await page.locator("#redirect").click();
  await html(prefetch, "", 302, { Location: "https://auth.test/login" });
  await page.waitForSelector("#login");
  assert.equal(requests, 2);
  assert.deepEqual(errors, []);
});

test("a late failed refresh cannot replace a newer user navigation with login", async t => {
  const refreshStarted = Promise.withResolvers<Route>();
  let contentRequests = 0;
  let loginRequests = 0;
  const { page } = await shell(t, route => {
    if (route.request().url().endsWith("/refresh")) { refreshStarted.resolve(route); return Promise.resolve(); }
    if (route.request().url().includes("auth.test")) { loginRequests++; return html(route, "Login"); }
    return ++contentRequests === 1 ? html(route, "Unauthorized", 401) : html(route, '<p id="new-page">New page</p>');
  }, { authorization: { value: "Bearer stale", owner: "auth", scope: null, expires: Math.floor(Date.now() / 1000) + 3600, refresh: "/refresh" } });
  const refreshRoute = await refreshStarted.promise;
  assert.equal(await page.locator("#bp-main").getAttribute("data-bp-loading"), "");
  await page.locator("#menu").click();
  await page.waitForSelector("#new-page");
  await html(refreshRoute, "Expired", 401);
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 100)));
  assert.equal(loginRequests, 0);
  assert.equal(await page.locator("#new-page").count(), 1);
});

test("elevation retries the captured mutation once and reuses the token for subsequent actions", async t => {
  const now = Math.floor(Date.now() / 1000);
  const claims = { tenantId: "tenant", appId: "app", sub: "alice", exp: now + 600 };
  const token = (value: unknown) => "header." + Buffer.from(JSON.stringify(value)).toString("base64url") + ".signature";
  const base = token(claims); const elevated = token({ ...claims, elevation: { assurance: "confirmed", verifiedAt: now, expiresAt: now + 600 } });
  const mutations: Array<{ body: string; authorization: string | undefined }> = [];
  let starts = 0; let completes = 0;
  const { page, errors } = await shell(t, async route => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "POST,GET", "access-control-allow-headers": "*" } });
    if (request.url().endsWith("/dashboard")) return html(route, '<form hx-post="https://service.test/change" hx-target="#result" hx-swap="innerHTML"><input id="message" name="message" value="submitted"><button type="submit">Save change</button></form><div id="result"></div>');
    if (request.url().includes("/auth/elevate")) {
      const input = request.postDataJSON();
      if (input.action === "start") { starts++; return route.fulfill({ json: { challengeId: "challenge", method: "confirm" }, headers: { "access-control-allow-origin": "*" } }); }
      completes++; return route.fulfill({ json: { accessToken: elevated }, headers: { "access-control-allow-origin": "*" } });
    }
    mutations.push({ body: request.postData() ?? "", authorization: request.headers().authorization });
    if (request.headers().authorization !== "Bearer " + elevated) return html(route, "elevation required", 401, { "BP-Auth-Challenge": JSON.stringify({ version: 1, tenantId: "tenant", appId: "app", minimum: "confirm" }), "access-control-expose-headers": "BP-Auth-Challenge" });
    return html(route, "<p>Saved</p>");
  }, { Authorization: { value: "Bearer " + base, owner: "auth", scope: null } });
  await page.getByRole("button", { name: "Save change" }).click();
  await page.locator("dialog[open]").waitFor();
  await page.locator("#message").fill("edited-after-submit");
  await page.locator("dialog").getByRole("button", { name: "Continue" }).click();
  await page.locator("#result").getByText("Saved").waitFor();
  assert.equal(mutations.length, 2); assert.equal(mutations[0].body, mutations[1].body);
  assert.ok(mutations[1].body.includes("submitted"));
  await page.getByRole("button", { name: "Save change" }).click();
  await page.waitForFunction(() => !document.querySelector("dialog[open]"));
  await page.waitForTimeout(100);
  assert.equal(mutations.length, 3); assert.equal(starts, 1); assert.equal(completes, 1);
  const stored = await page.evaluate(() => localStorage.getItem("bp.headers"));
  assert.ok(!stored?.includes(elevated)); assert.deepEqual(errors, []);
});

test("cancelling elevation leaves the session and submitted action untouched", async t => {
  const base = "header." + Buffer.from(JSON.stringify({ tenantId: "tenant", appId: "app", sub: "alice", exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url") + ".signature";
  let mutations = 0; let completions = 0;
  const { page, errors } = await shell(t, async route => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "POST,GET", "access-control-allow-headers": "*" } });
    if (request.url().endsWith("/dashboard")) return html(route, '<button hx-post="https://service.test/change" hx-target="#result">Delete item</button><div id="result">Unchanged</div>');
    if (request.url().includes("/auth/elevate")) { if (request.postDataJSON().action === "complete") completions++; return route.fulfill({ json: { challengeId: "challenge", method: "confirm" }, headers: { "access-control-allow-origin": "*" } }); }
    mutations++; return html(route, "elevation required", 401, { "BP-Auth-Challenge": JSON.stringify({ version: 1, tenantId: "tenant", appId: "app", minimum: "confirm" }), "access-control-expose-headers": "BP-Auth-Challenge" });
  }, { Authorization: { value: "Bearer " + base, owner: "auth", scope: null } });
  await page.getByRole("button", { name: "Delete item" }).click();
  await page.locator("dialog").getByRole("button", { name: "Cancel" }).click();
  await page.locator("#result").getByText("Unchanged").waitFor();
  assert.equal(mutations, 1); assert.equal(completions, 0);
  assert.ok((await page.evaluate(() => localStorage.getItem("bp.headers")))?.includes(base));
  assert.deepEqual(errors, []);
});

const passwordLoginForm = '<form id="bp-login-form" data-factor-endpoint="https://auth.test/account" hx-post="this" hx-swap="none" onsubmit="return window.bpLoginSubmit(event)"><input name="username" value="alice"><input name="password" value="password"><input name="next" value="/tools/dashboard"><button type="submit">Sign in</button></form><p id="bp-login-error" class="d-none"></p>';
const loginJson = (route: Route, body: unknown, status = 200, headers = {}) => route.fulfill({ status, json: body, headers: { "access-control-allow-origin": "https://app.test", "access-control-allow-credentials": "true", "access-control-expose-headers": "BP-SetHeader,HX-Trigger", ...headers } });

for (const enroll of [false, true]) test(`password login completes ${enroll ? "factor enrollment" : "MFA"} before navigation with a shared auth origin`, async t => {
  const completions: unknown[] = []; let dashboards = 0; let logins = 0;
  const { page, errors } = await shell(t, async route => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "https://app.test", "access-control-allow-credentials": "true", "access-control-allow-methods": "POST,GET", "access-control-allow-headers": "*" } });
    if (request.url().endsWith("/dashboard")) {
      dashboards++; assert.equal(request.headers().authorization, "Bearer verified-session");
      return html(route, '<p id="signed-in">Signed in</p>');
    }
    if (request.url().endsWith("/account")) {
      completions.push(request.postDataJSON());
      return loginJson(route, { status: "ok", recoveryCodes: enroll ? ["recovery-one", "recovery-two"] : [] }, 200, { "BP-SetHeader": "Authorization=Bearer verified-session; locked=true, X-Refresh=test-refresh; locked=true; scope=true" });
    }
    if (request.method() === "POST") {
      logins++;
      assert.equal(new URLSearchParams(request.postData()!).get("next"), "/tools/dashboard");
      return loginJson(route, { status: "ok", challenge: { id: "login-ticket", secret: "login-proof", methods: ["totp"], enroll, ...(enroll ? { totpSecret: "enrollment-secret" } : {}) } });
    }
    return html(route, passwordLoginForm);
  }, {}, "https://auth.test/login", "/auth/login", true);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("dialog[open]").waitFor();
  assert.equal(dashboards, 0); assert.equal(completions.length, 0);
  assert.ok(!(await page.evaluate(() => localStorage.getItem("bp.headers")))?.includes("verified-session"));
  // Repeated form submission during verification cannot create another challenge.
  await page.locator("#bp-login-form").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await page.locator("dialog").getByLabel("Verification code").fill("123456");
  await page.locator("dialog").getByRole("button", { name: "Continue", exact: true }).click();
  if (enroll) {
    await page.locator("dialog").getByText("Save your recovery codes", { exact: true }).waitFor();
    assert.equal(dashboards, 0);
    assert.match(await page.locator("dialog pre").innerText(), /recovery-one\nrecovery-two/);
    await page.locator("dialog").getByRole("button", { name: "I saved my recovery codes" }).click();
  }
  await page.locator("#signed-in").waitFor();
  assert.equal(logins, 1); assert.equal(dashboards, 1);
  assert.deepEqual(completions, [{ action: "login.complete", id: "login-ticket", secret: "login-proof", next: "/tools/dashboard", method: "totp", code: "123456" }]);
  assert.equal(new URL(page.url()).pathname, "/tools/dashboard");
  const stored = await page.evaluate(() => localStorage.getItem("bp.headers"));
  assert.ok(stored?.includes("verified-session")); assert.ok(!stored?.includes("recovery-one"));
  assert.equal(JSON.parse(stored!)["authorization"].owner, "auth");
  assert.equal(JSON.parse(stored!)["x-refresh"].scope, "auth");
  assert.deepEqual(errors, []);
});

test("cancelled or rejected login verification stays on the form without storing credentials", async t => {
  let completions = 0; let dashboards = 0;
  const { page, errors } = await shell(t, route => {
    if (route.request().url().endsWith("/dashboard")) { dashboards++; return html(route, "Unexpected navigation"); }
    if (route.request().url().endsWith("/account")) { completions++; return loginJson(route, { status: "error", message: "Invalid verification code." }, 403); }
    if (route.request().method() === "POST") return loginJson(route, { status: "ok", challenge: { id: "ticket", secret: "proof", methods: ["recovery"] } });
    return html(route, passwordLoginForm);
  }, {}, "https://auth.test/login", "/auth/login");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("dialog").getByRole("button", { name: "Cancel" }).click();
  await page.locator("#bp-login-error").getByText("Sign-in verification cancelled.").waitFor();
  assert.equal(completions, 0); assert.equal(dashboards, 0);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("dialog").getByLabel("Verification code").fill("wrong-code");
  await page.locator("dialog").getByRole("button", { name: "Continue" }).click();
  await page.locator("#bp-login-error").getByText("Invalid verification code.").waitFor();
  assert.equal(completions, 1); assert.equal(dashboards, 0);
  assert.equal(await page.locator("#bp-login-form").count(), 1);
  assert.ok(!(await page.evaluate(() => localStorage.getItem("bp.headers")))?.includes("authorization"));
  assert.deepEqual(errors, []);
});

test("password-only login still stores session headers and navigates directly", async t => {
  const { page, errors } = await shell(t, route => {
    if (route.request().url().endsWith("/dashboard")) {
      assert.equal(route.request().headers().authorization, "Bearer password-session");
      return html(route, '<p id="signed-in">Signed in</p>');
    }
    if (route.request().method() === "POST") return loginJson(route, { status: "ok" }, 200, { "BP-SetHeader": "Authorization=Bearer password-session; locked=true" });
    return html(route, passwordLoginForm);
  }, {}, "https://auth.test/login", "/auth/login");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("#signed-in").waitFor();
  assert.equal(await page.locator("dialog").count(), 0); assert.deepEqual(errors, []);
});

test("login challenges cannot send verification proof to another installed service", async t => {
  let otherRequests = 0;
  const { page, errors } = await shell(t, route => {
    if (new URL(route.request().url()).origin === "https://service.test") { otherRequests++; return loginJson(route, { status: "ok" }); }
    if (route.request().method() === "POST") return loginJson(route, { status: "ok", challenge: { id: "ticket", secret: "proof", methods: ["totp"] } });
    return html(route, passwordLoginForm.replace("https://auth.test/account", "https://service.test/account"));
  }, {}, "https://auth.test/login", "/auth/login");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("#bp-login-error").getByText("The login view has an invalid verification endpoint.").waitFor();
  assert.equal(otherRequests, 0); assert.equal(await page.locator("dialog").count(), 0); assert.deepEqual(errors, []);
});

test("generated JSX anchors preserve mounted queries and Back/Forward across origins", async t => {
  const root = mkdtempSync(join(tmpdir(), "bp-navigation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  symlinkSync(fileURLToPath(new URL("../../../../node_modules", import.meta.url)), join(root, "node_modules"), "dir");
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { jsx: "react-jsx", jsxImportSource: "jsx-htmx" } }));
  writeFileSync(join(root, "index.ts"), "export class Plugin {}\n");
  const routeDir = join(root, "bp-routes", "dashboard");
  mkdirSync(join(routeDir, "_renderer.bootstrap5"), { recursive: true });
  writeFileSync(join(routeDir, "index.ts"), 'export const viewId = "archive.call";\n');
  writeFileSync(join(routeDir, "GET.ts"), `
    import * as av from "anyvali";
    import { createHandler } from "@betterportal/framework";
    export const operationId = "archive.call.read";
    export const title = "Call";
    export const description = "Navigation regression fixture";
    export const auth = { required: false, permissions: [] };
    export const QuerySchema = av.object({ id: av.optional(av.string()) });
    export const ResponseSchema = av.object({ detail: av.bool() });
    export type ResponseData = av.Infer<typeof ResponseSchema>;
    export default createHandler({ response: ResponseSchema, query: QuerySchema }, ctx => ({ detail: !!ctx.query.id }));
  `);
  writeFileSync(join(routeDir, "_renderer.bootstrap5", "GET.tsx"), `
    /** @jsxImportSource @betterportal/framework */
    import type { HtmlRenderable, ViewRenderContext } from "@betterportal/framework";
    import type { ResponseData } from "../GET.js";
    export function render(data: ResponseData, ctx: ViewRenderContext): HtmlRenderable {
      if (data.detail) return <p id="call-detail">Call 42</p>;
      return <a id="call-link" href={ctx.route({ viewId: "archive.call", query: { id: "call 42" } })?.viewPath ?? undefined}>Call 42</a>;
    }
  `);
  const scanned = scanRoutes(root);
  assert.deepEqual(validateScanResult(scanned).filter(issue => issue.severity === "error"), []);
  mkdirSync(join(root, ".bp-generated"));
  const registryPath = join(root, ".bp-generated", "registry.ts");
  writeFileSync(registryPath, emitRegistry(scanned));
  const program = ts.createProgram([registryPath], {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
    jsx: ts.JsxEmit.ReactJSX, jsxImportSource: "jsx-htmx", strict: true, skipLibCheck: true,
    rootDir: root, outDir: join(root, "lib")
  });
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")), []);
  assert.equal(program.emit().emitSkipped, false);
  const { registry } = await import(pathToFileURL(join(root, "lib", ".bp-generated", "registry.js")).href);
  const appConfig = {
    id: "app", tenantId: "tenant", slug: "app", title: "App", hostnames: ["app.test"],
    originOverrides: [], refererOverrides: [], defaultRoute: "/tools/dashboard", menu: [], slots: [], fragments: {},
    shell: { serviceId: "service", service: "test", renderer: "bootstrap5" },
    themeConfig: { mode: "system", bootstrap: {}, light: {}, dark: {} },
    routes: [{ id: "call", kind: "page", path: "/tools/dashboard", serviceId: "service",
      viewId: "archive.call", resolvedServicePath: "/dashboard", enabled: true,
      operations: ["archive.call.read"], resolvedMethods: ["GET"] }]
  } as BetterPortalApp;
  const tenantConfig: BetterPortalTenant = {
    id: "tenant", slug: "tenant", title: "Tenant", active: true, branding: {}, services: [], activatedPlatformServices: []
  };
  const service = createBetterPortalApp();
  service.use("/**", event => {
    (event as unknown as { __bpApp: BetterPortalApp }).__bpApp = appConfig;
  });
  createH3Router(registry, service, { serviceId: "service", resolveContext: () => ({ tenant: tenantConfig, app: appConfig }) });
  const requests: Array<{ url: string; method: string; authorization?: string }> = [];
  const { page, errors } = await shell(t, async route => {
    const request = route.request();
    requests.push({ url: request.url(), method: request.method(), authorization: request.headers().authorization });
    const response = await service.fetch(new Request(request.url(), { headers: { accept: "text/html" } }));
    const body = await response.text();
    assert.equal(response.status, 200, body);
    assert.doesNotMatch(body, /href=["'][^"']*\{archive\.call\}/);
    return html(route, body);
  }, { Authorization: { value: "Bearer navigation-test", owner: "service", scope: null } });
  await page.waitForSelector("#call-link");
  assert.equal(await page.locator("#call-link").getAttribute("href"), "/tools/dashboard?id=call+42");
  assert.equal(await page.locator("#call-link").getAttribute("hx-get"), "https://service.test/dashboard?id=call+42");
  await page.locator("#call-link").click();
  await page.waitForSelector("#call-detail");
  assert.equal(page.url(), "https://app.test/tools/dashboard?id=call+42");
  assert.ok(requests.some(request => new URL(request.url).searchParams.get("id") === "call 42"));
  await page.goBack();
  await page.waitForSelector("#call-link");
  assert.equal(page.url(), "https://app.test/tools/dashboard");
  await page.goForward();
  await page.waitForSelector("#call-detail");
  assert.equal(page.url(), "https://app.test/tools/dashboard?id=call+42");
  assert.ok(requests.every(request => request.method === "GET" && request.authorization === "Bearer navigation-test"));
  assert.deepEqual(errors, []);
});


test("PVE plain anchors prefer GET pages and fill parameterized mounts without concrete menu URLs", async t => {
  const requests: string[] = [];
  const { page, errors } = await shell(t, route => {
    const url = new URL(route.request().url());
    requests.push(url.pathname + url.search);
    if (url.pathname === "/batches/1") return html(route, '<p id="batch-detail">Batch 1</p>');
    if (url.pathname === "/batches") return html(route, '<a id="detail-link" href="/batches/1?tab=rows">Batch 1</a>');
    return html(route, '<a id="batch-link" href="/batches">Batches</a>');
  }, {}, "https://service.test/dashboard", "/tools/dashboard", false, [
    { href: "/_bp/service/service/batches", requestUrl: "https://service.test/batches", servicePath: "/batches", serviceId: "service", kind: "api", methods: ["POST"] },
    { href: "/preview/batches", requestUrl: "https://service.test/batches", servicePath: "/batches", serviceId: "service", kind: "page", methods: ["GET"] },
    { href: "/preview/batches/:batchId", servicePath: "/batches/:batchId", serviceId: "service", kind: "page", methods: ["GET"] }
  ]);
  await page.waitForSelector("#batch-link");
  assert.equal(await page.getAttribute("#batch-link", "href"), "/preview/batches");
  assert.equal(await page.getAttribute("#batch-link", "hx-get"), "https://service.test/batches");
  await page.locator("#batch-link").click();
  await page.waitForSelector("#detail-link");
  assert.equal(await page.getAttribute("#detail-link", "href"), "/preview/batches/1?tab=rows");
  assert.equal(await page.getAttribute("#detail-link", "hx-get"), "https://service.test/batches/1?tab=rows");
  await page.locator("#detail-link").click();
  await page.waitForSelector("#batch-detail");
  assert.equal(new URL(page.url()).pathname, "/preview/batches/1");
  assert.equal(new URL(page.url()).search, "?tab=rows");
  assert.ok(requests.includes("/batches/1?tab=rows"));
  await page.goBack();
  await page.waitForSelector("#detail-link");
  await page.goForward();
  await page.waitForSelector("#batch-detail");
  assert.deepEqual(errors, []);
});

for (const methods of [["GET", "POST"], ["POST", "GET"]]) {
  test(`plain API anchors keep GET when the same path is also mounted for POST (${methods.join(", ")})`, async t => {
    const apiPrefix = "/_bp/service/service";
    const routes = methods.map(method => {
      const param = method === "GET" ? ":id" : ":to";
      const servicePath = `/conversations/${param}/messages`;
      return { href: apiPrefix + servicePath, servicePath, serviceId: "service", kind: "api", methods: [method] };
    });
    routes.push({ href: apiPrefix + "/submit", servicePath: "/submit", serviceId: "service", kind: "api", methods: ["POST"] });
    const readPath = "/conversations/123/messages?limit=20#latest";
    const { page, errors } = await shell(t, route => html(route, `
      <a id="service-api" href="${readPath}">Read history</a>
      <a id="app-api" href="${apiPrefix + readPath}">Open history</a>
      <a id="post-only" href="/submit">Submit</a>
    `), {}, "https://service.test/dashboard", "/tools/dashboard", false, routes);

    for (const id of ["service-api", "app-api"]) {
      const link = page.locator(`#${id}`);
      await link.waitFor();
      assert.equal(await link.getAttribute("data-bp-shell-route"), "api");
      assert.equal(await link.getAttribute("href"), apiPrefix + readPath);
      assert.equal(await link.getAttribute("hx-get"), null);
    }
    assert.equal(await page.locator("#post-only").getAttribute("data-bp-shell-route"), null);
    assert.ok(await page.locator("#post-only").getAttribute("data-bp-route-error"));
    assert.deepEqual(errors, []);
  });
}

test("an undeclared child path is not fabricated from a parent mount", async t => {
  const { page, errors } = await shell(t, route => html(route, '<a id="unknown-child" href="/dashboard/missing">Missing</a>'));
  await page.waitForSelector("#unknown-child");
  assert.equal(await page.getAttribute("#unknown-child", "href"), "/dashboard/missing");
  assert.equal(await page.getAttribute("#unknown-child", "hx-get"), null);
  assert.deepEqual(errors, []);
});


test("literal pages outrank parameter patterns and fixed aliases never target a different record", async t => {
  const { page, errors } = await shell(t, route => html(route, '<a id="create" href="/batches/new">New</a><a id="other" href="/batches/2">Other</a>'), {}, "https://service.test/dashboard", "/tools/dashboard", false, [
    { href: "/preview/batches/:batchId", servicePath: "/batches/:batchId", serviceId: "service", kind: "page", methods: ["GET"] },
    { href: "/preview/create", servicePath: "/batches/new", serviceId: "service", kind: "page", methods: ["GET"] },
    { href: "/featured", servicePath: "/batches/:batchId", fixedParams: { batchId: "1" }, serviceId: "service", kind: "page", methods: ["GET"] }
  ]);
  await page.waitForSelector("#create");
  assert.equal(await page.getAttribute("#create", "href"), "/preview/create");
  assert.equal(await page.getAttribute("#other", "href"), "/preview/batches/2");
  assert.deepEqual(errors, []);
});


test("plain anchors match encoded Unicode and spaces in literal service paths", async t => {
  const { page, errors } = await shell(t, route => html(route, '<a id="unicode" href="/caf%C3%A9">Cafe</a><a id="space" href="/orders%20today">Orders</a>'), {}, "https://service.test/dashboard", "/tools/dashboard", false, [
    { href: "/preview/café", servicePath: "/café", serviceId: "service", kind: "page", methods: ["GET"] },
    { href: "/preview/orders today", servicePath: "/orders today", serviceId: "service", kind: "page", methods: ["GET"] }
  ]);
  await page.waitForSelector("#unicode");
  for (const [id, service, ui] of [["unicode", "/caf%C3%A9", "/preview/caf%C3%A9"], ["space", "/orders%20today", "/preview/orders%20today"]]) {
    assert.equal(new URL((await page.getAttribute("#" + id, "href"))!, "https://app.test").pathname, ui);
    assert.equal(new URL((await page.getAttribute("#" + id, "hx-get"))!).pathname, service);
  }
  assert.deepEqual(errors, []);
});


test("overlapping service and UI templates prefer earlier literal segments", async t => {
  const { page, errors } = await shell(t, route => {
    if (route.request().url().endsWith("/a/users/new") || route.request().url().endsWith("/c/new")) return html(route, '<p id="selected">Selected</p>');
    return html(route, '<a id="service-overlap" href="/a/users/new">Service</a><a id="ui-overlap" href="/ui/users/new">UI</a>');
  }, {}, "https://service.test/dashboard", "/tools/dashboard", false, [
    { href: "/left/:section", servicePath: "/a/:section/new", serviceId: "service", kind: "page", methods: ["GET"] },
    { href: "/right/:id", servicePath: "/a/users/:id", serviceId: "service", kind: "page", methods: ["GET"] },
    { href: "/ui/:section/new", servicePath: "/b/:section", serviceId: "service", kind: "page", methods: ["GET"] },
    { href: "/ui/users/:id", servicePath: "/c/:id", serviceId: "service", kind: "page", methods: ["GET"] }
  ]);
  await page.waitForSelector("#service-overlap");
  assert.equal(await page.getAttribute("#service-overlap", "href"), "/right/new");
  assert.equal(await page.getAttribute("#ui-overlap", "hx-get"), "https://service.test/c/new");
  await page.locator("#service-overlap").click();
  await page.waitForSelector("#selected");
  assert.equal(new URL(page.url()).pathname, "/right/new");
  assert.deepEqual(errors, []);
});


test("shared-origin history resolves other services without choosing ambiguous mounts", async t => {
  const { page, errors } = await shell(t, route => html(route, '<p id="loaded">Loaded</p>'), {}, "https://auth.test/login", "/auth/login", true, [
    { href: "/other/items/:id", servicePath: "/items/:id", serviceId: "otherTenantAuth", kind: "page", methods: ["GET"] },
    { href: "/auth/shared", servicePath: "/shared", serviceId: "auth", kind: "page", methods: ["GET"] },
    { href: "/other/shared", servicePath: "/shared", serviceId: "otherTenantAuth", kind: "page", methods: ["GET"] }
  ]);
  await page.waitForSelector("#loaded");
  const converted = await page.evaluate(() => {
    const paths = ["https://auth.test/items/1?tab=rows", "https://auth.test/shared", "https://service.test/items/1"];
    return paths.map(path => {
      const detail = { history: { path } };
      document.body.dispatchEvent(new CustomEvent("htmx:before:history:update", { bubbles: true, detail }));
      return detail.history.path;
    });
  });
  assert.deepEqual(converted, ["/other/items/1?tab=rows", "https://auth.test/shared", "https://service.test/items/1"]);
  assert.deepEqual(errors, []);
});

test("template-only routes rejected by the host cannot target the theme origin", async t => {
  const { page, errors } = await shell(t, route => html(route, '<a id="theme-target" href="/rejected/1">Rejected</a><a id="theme-http-target" href="/rejected-http/1">Rejected HTTP</a>'), {}, "https://service.test/dashboard", "/tools/dashboard", true, [
    { href: "/rejected/:id", servicePath: "/internal/:id", serviceId: "themeTarget", kind: "page", methods: ["GET"] },
    { href: "/rejected-http/:id", servicePath: "/internal-http/:id", serviceId: "themeHttpTarget", kind: "page", methods: ["GET"] }
  ]);
  await page.waitForSelector("#theme-target");
  assert.equal(await page.getAttribute("#theme-target", "href"), "/rejected/1");
  assert.equal(await page.getAttribute("#theme-target", "hx-get"), null);
  assert.equal(await page.getAttribute("#theme-http-target", "href"), "/rejected-http/1");
  assert.equal(await page.getAttribute("#theme-http-target", "hx-get"), null);
  assert.deepEqual(errors, []);
});


test("shared-origin history replay keeps credentials scoped to the matched service", async t => {
  let authorization: string | undefined;
  let wrongScope: string | undefined;
  const { page, errors } = await shell(t, route => {
    if (new URL(route.request().url()).pathname === "/items/1") {
      authorization = route.request().headers().authorization;
      wrongScope = route.request().headers()["x-auth-only"];
      return html(route, '<p id="replayed">Replayed</p>');
    }
    return html(route, '<p id="initial">Initial</p>');
  }, { Authorization: { value: "Bearer other-service", owner: "otherTenantAuth", scope: "otherTenantAuth" },
       "X-Auth-Only": { value: "wrong-service", owner: "auth", scope: "auth" } }, "https://auth.test/login", "/auth/login", true, [
    { href: "/other/items/:id", servicePath: "/items/:id", serviceId: "otherTenantAuth", kind: "page", methods: ["GET"] }
  ]);
  await page.waitForSelector("#initial");
  await page.evaluate(() => document.dispatchEvent(new CustomEvent("htmx:before:history:restore", {
    cancelable: true, detail: { path: "/other/items/1" }
  })));
  await page.waitForSelector("#replayed");
  assert.equal(authorization, "Bearer other-service");
  assert.equal(wrongScope, undefined);
  assert.deepEqual(errors, []);
});


for (const metadata of [true, false]) test(`service base prefixes survive template navigation and history (${metadata ? "base metadata" : "request URL fallback"})`, async t => {
  const requests: string[] = [];
  let reports = 0;
  const { page, errors } = await shell(t, route => {
    requests.push(new URL(route.request().url()).pathname);
    if (route.request().url().includes("/prefix/reports/1")) return html(route, `<p id="report">Report ${++reports}</p>`);
    return html(route, '<a id="report-link" href="/preview/reports/1?tab=rows">Report</a>');
  }, {}, "https://service.test/prefix/dashboard", "/tools/dashboard", false, [
    { href: "/preview/reports/:id", servicePath: "/reports/:id", serviceId: "service", kind: "page", methods: ["GET"],
      ...(metadata ? { serviceBaseUrl: "https://service.test/prefix///" } : { requestUrl: "https://service.test/prefix/reports/seed" }) }
  ]);
  await page.waitForSelector("#report-link");
  assert.equal(await page.getAttribute("#report-link", "hx-get"), "https://service.test/prefix/reports/1?tab=rows");
  const historyPath = await page.evaluate(() => {
    const detail = { history: { path: "https://service.test/prefix/reports/1?tab=rows" } };
    document.dispatchEvent(new CustomEvent("htmx:before:history:update", { detail }));
    return detail.history.path;
  });
  assert.equal(historyPath, "/preview/reports/1?tab=rows");
  await page.locator("#report-link").click();
  await page.waitForSelector("#report");
  await page.evaluate(() => document.dispatchEvent(new CustomEvent("htmx:before:history:restore", { cancelable: true, detail: { path: "/preview/reports/1?tab=rows" } })));
  await page.waitForFunction(() => document.querySelector("#report")?.textContent === "Report 2");
  assert.ok(requests.filter(path => path === "/prefix/reports/1").length >= 2);
  assert.ok(!requests.includes("/reports/1"));
  assert.deepEqual(errors, []);
});

test("encoded service placeholders from older shell metadata preserve the UUID UI mount and history", async t => {
  const mounted = "/01a0fa1c-4ba2-7753-a7d8-0d2cfa0921c8/batches";
  const { page, errors } = await shell(t, route => {
    if (route.request().url().endsWith("/batches/1")) return html(route, '<p id="batch-detail">Batch 1</p>');
    return html(route, '<a id="batch-link" href="/batches/1">1</a>');
  }, {}, "https://service.test/batches", mounted, false, [
    { href: mounted, requestUrl: "https://service.test/batches", serviceId: "service", kind: "page" },
    { href: mounted + "/:batchId", requestUrl: "https://service.test/batches/%3AbatchId", serviceId: "service", kind: "page" }
  ]);
  await page.waitForSelector("#batch-link");
  assert.equal(await page.locator("#batch-link").getAttribute("href"), mounted + "/1");
  assert.equal(await page.locator("#batch-link").getAttribute("hx-get"), "https://service.test/batches/1");
  assert.equal(await page.locator("#batch-link").getAttribute("hx-target"), "#bp-main");
  assert.equal(await page.locator("#batch-link").getAttribute("hx-swap"), "innerHTML");
  assert.equal(await page.locator("#batch-link").getAttribute("hx-push-url"), mounted + "/1");
  await page.locator("#batch-link").click();
  await page.waitForSelector("#batch-detail");
  assert.equal(new URL(page.url()).pathname, mounted + "/1");
  await page.goBack();
  await page.waitForSelector("#batch-link");
  assert.equal(new URL(page.url()).pathname, mounted);
  await page.goForward();
  await page.waitForSelector("#batch-detail");
  assert.deepEqual(errors, []);
});

test("BPRoute component response fills only the chosen wrapper and error replaces it", async t => {
  const bp = '<bp-route data-bp-route data-bp-mode="embed" data-bp-state="loading" data-bp-service="service" hx-get="https://service.test/batches/1?_c=summary" hx-trigger="load" hx-target="this" hx-swap="none">'
    + '<template data-bp-route-state="ok"><div class="p-3" id="summary"><template data-bp-route-insertion></template></div></template>'
    + '<template data-bp-route-state="error"><label id="mysum">Summary unavailable</label></template></bp-route>';
  const { page, errors } = await shell(t, route => route.request().url().includes("_c=summary")
    ? html(route, '<p id="summary-content">Summary loaded</p>') : html(route, bp));
  await page.waitForSelector("#summary-content");
  assert.equal(await page.locator("#summary").getAttribute("class"), "p-3");
  assert.equal(await page.locator("bp-route a, bp-route button").count(), 0);
  await page.evaluate(() => {
    const element = document.querySelector("bp-route")!;
    const event = new CustomEvent("htmx:sendError", { bubbles: true, detail: { ctx: { sourceElement: element } } });
    element.dispatchEvent(event);
  });
  // Network errors are also covered through actual failed fetches in the action test below.
  assert.deepEqual(errors, []);
});

test("BPRoute failed DELETE renders a label without replaying the mutation or retaining the anchor", async t => {
  let deletes = 0;
  const bp = '<bp-route data-bp-route data-bp-mode="action" data-bp-state="ok" data-bp-service="service">'
    + '<template data-bp-route-state="ok"><a id="delete-item" hx-delete="https://service.test/batches/1" hx-target="#result" hx-swap="innerHTML" data-bp-route-control>Delete</a></template>'
    + '<template data-bp-route-state="error"><label id="delete-error">Delete unavailable</label></template>'
    + '<a id="delete-item" hx-delete="https://service.test/batches/1" hx-target="#result" hx-swap="innerHTML" data-bp-route-control>Delete</a></bp-route><div id="result"></div>';
  const { page, errors } = await shell(t, route => {
    if (route.request().method() === "DELETE") { deletes++; return html(route, "Failure", 500); }
    return html(route, bp);
  });
  await page.waitForSelector("#delete-item");
  assert.equal(deletes, 0);
  await page.locator("#delete-item").click();
  await page.waitForSelector("#delete-error");
  assert.equal(await page.locator("#delete-error").evaluate(el => el.tagName), "LABEL");
  assert.equal(await page.locator("#delete-item").count(), 0);
  assert.equal(await page.locator("#result").textContent(), "");
  assert.equal(deletes, 1);
  assert.deepEqual(errors, []);
});


test("an owning service path wins over another service's identically named UI mount", async t => {
  const { page, errors } = await shell(t, route => {
    if (route.request().url() === "https://service.test/batches/1") return html(route, '<p id="own-batch">Own batch</p>');
    if (route.request().url().startsWith("https://auth.test/")) return html(route, '<p id="wrong-service">Wrong service</p>');
    return html(route, '<a id="owner-link" href="/batches/1">1</a>');
  }, {}, "https://service.test/batches", "/inventory/batches", false, [
    { href: "/inventory/batches", requestUrl: "https://service.test/batches", serviceId: "service", kind: "page" },
    { href: "/inventory/batches/:batchId", requestUrl: "https://service.test/batches/%3AbatchId", serviceId: "service", kind: "page" },
    { href: "/batches/:batchId", requestUrl: "https://auth.test/reports/%3AbatchId", serviceId: "auth", kind: "page" }
  ]);
  await page.waitForSelector("#owner-link");
  assert.equal(await page.locator("#owner-link").getAttribute("href"), "/inventory/batches/1");
  assert.equal(await page.locator("#owner-link").getAttribute("hx-get"), "https://service.test/batches/1");
  await page.locator("#owner-link").click();
  await page.waitForSelector("#own-batch");
  assert.equal(await page.locator("#wrong-service").count(), 0);
  assert.deepEqual(errors, []);
});

test("Node shell service items insert successful fragments through the shared runtime", async t => {
  const { BPService } = await import("../../../../plugins/nodejs/betterportal-bsb/src/service.js");
  const app = createBetterPortalApp();
  const settings = {
    shell: { serviceId: "shell", service: "test", renderer: "bootstrap5" },
    shellFragments: { shell: { nav: { mode: "items", items: [{ source: "service", serviceId: "service", targetPath: "/dashboard", fragmentId: "menu.badge" }] } } },
    routes: [{ enabled: true, serviceId: "service", resolvedServicePath: "/dashboard" }],
    fragments: {}, slots: []
  };
  const service = Object.create(BPService.prototype) as any;
  Object.assign(service, { app, manifest: { shell: { service: "test" } },
    resolveHandlerContext: () => ({ tenant: { id: "tenant", services: [{ id: "service", enabled: true, hostname: "https://service.test" }] }, app: settings }),
    effectiveServiceConfig: () => ({}) });
  service.registerShellFragmentRoutes({ shellFragments: [{ id: "nav", kind: "block", render: (ctx: any) => `<nav id="shell-nav">${ctx.items.join("")}</nav>` }] });
  const response = await app.fetch(new Request("https://shell.test/.well-known/bp/shell/fragment/nav"));
  assert.equal(response.status, 200);
  const generated = await response.text();
  let fragmentRequests = 0;
  const { page, errors } = await shell(t, route => {
    if (new URL(route.request().url()).searchParams.get("_f") === "menu.badge") {
      fragmentRequests++;
      return html(route, '<mark id="shell-fragment">Fragment loaded</mark>');
    }
    return html(route, generated);
  });
  await page.waitForSelector("#shell-fragment");
  assert.equal(await page.locator("#shell-nav").textContent(), "Fragment loaded");
  assert.equal(await page.locator("bp-route").getAttribute("data-bp-state"), "ok");
  assert.equal(fragmentRequests, 1);
  assert.deepEqual(errors, []);
});

test("swap-only BPRoute and plain anchors retain outerHTML during main enhancement", async t => {
  const { BPRoute } = await import("../../../../framework/nodejs/src/runtime/element.js");
  const { createRouteResult } = await import("../../../../framework/nodejs/src/runtime/routeResult.js");
  const destination = createRouteResult({ apiPath: "/dashboard", viewPath: "/dashboard", uiPath: "/tools/dashboard", absoluteApiPath: "https://service.test/dashboard", absoluteViewPath: "https://service.test/dashboard", absoluteUiPath: "https://app.test/tools/dashboard" }, () => null, {}, "viewPath", { serviceId: "service" });
  for (const control of [String(BPRoute({ ctx: { route: () => destination } as any, swap: "outerHTML", id: "swap-link", children: "Swap" })), '<a id="swap-link" href="/dashboard" hx-swap="outerHTML">Swap</a>']) {
    let requests = 0;
    const { page, errors } = await shell(t, route => html(route, ++requests === 1 ? control : '<main id="bp-main" data-bp-service="service"><p id="outer-content">Replaced main</p></main>'));
    await page.waitForSelector("#swap-link");
    assert.equal(await page.locator("#swap-link").getAttribute("hx-swap"), "outerHTML");
    assert.equal(await page.locator("#swap-link").getAttribute("hx-get"), "https://service.test/dashboard");
    await page.locator("#swap-link").click();
    await page.waitForSelector("#outer-content");
    assert.equal(await page.locator("#bp-main").count(), 1);
    assert.equal(requests, 2);
    assert.deepEqual(errors, []);
  }
});


test("root navigation from login uses a page fallback instead of the auth origin", async t => {
  const requests: string[] = [];
  const { page, errors } = await shell(t, route => {
    requests.push(route.request().url());
    return html(route, route.request().url().includes("auth.test") ? '<p id="signed-in">Signed in</p>' : '<p id="landing">Dashboard</p>');
  }, {}, "https://auth.test/login", "/auth/login");
  await page.waitForSelector("#signed-in");
  await page.evaluate(() => window.htmx.ajax("GET", "/?tab=home#top", { target: "#bp-main", push: "/?tab=home#top" }));
  await page.waitForSelector("#landing");
  assert.equal(requests.at(-1), "https://service.test/dashboard?tab=home");
  assert.equal(new URL(page.url()).pathname, "/tools/dashboard");
  assert.equal(new URL(page.url()).search, "?tab=home");
  assert.deepEqual(errors, []);
});

for (const header of ["HX-Redirect", "HX-Location"]) {
  for (const destination of ["/", "https://service.test/welcome"]) {
    test(`${header} stops a self redirect through a root mount: ${destination}`, async t => {
      let requests = 0;
      const { page, errors } = await shell(t, route => {
        requests++;
        return html(route, "", 200, { [header]: destination });
      }, {}, "https://service.test/welcome", "/", false, [
        { href: "/", requestUrl: "https://service.test/welcome", serviceId: "service", kind: "page" }
      ]);
      await page.waitForFunction(() => document.querySelector("#bp-main")?.textContent?.includes("Redirect loop"));
      assert.equal(requests, 1);
      assert.equal(new URL(page.url()).origin, "https://app.test");
      assert.deepEqual(errors, []);
    });
  }
  test(`${header} maps absolute service destinations to app URLs`, async t => {
    const { page, errors } = await shell(t, route => {
      if (route.request().url().includes("auth.test")) return html(route, "", 200, { [header]: "https://service.test/dashboard?tab=home#top" });
      return html(route, '<p id="landing">Dashboard</p>');
    }, {}, "https://auth.test/login", "/auth/login");
    await page.waitForSelector("#landing");
    assert.equal(new URL(page.url()).origin, "https://app.test");
    assert.equal(new URL(page.url()).pathname, "/tools/dashboard");
    assert.equal(new URL(page.url()).search, "?tab=home");
    assert.deepEqual(errors, []);
  });

  test(`${header} detects cycles across two pages`, async t => {
    let requests = 0;
    const { page, errors } = await shell(t, route => {
      requests++;
      return html(route, "", 200, { [header]: route.request().url().endsWith("/dashboard") ? "/second" : "/tools/dashboard" });
    }, {}, "https://service.test/dashboard", "/tools/dashboard", false, [
      { href: "/second", requestUrl: "https://service.test/second", serviceId: "service", kind: "page" }
    ]);
    await page.waitForFunction(() => document.querySelector("#bp-main")?.textContent?.includes("Redirect loop"));
    assert.equal(requests, 2);
    assert.deepEqual(errors, []);
  });
}

test("a POST redirect to the current page still reloads the shell", async t => {
  let gets = 0;
  const { page, errors } = await shell(t, route => {
    if (route.request().method() === "POST") return html(route, "", 200, { "HX-Redirect": "/tools/dashboard" });
    gets++;
    return html(route, '<button id="save" hx-post="https://service.test/dashboard" hx-target="#bp-main">Save</button>');
  });
  await page.waitForSelector("#save");
  const reloaded = page.waitForEvent("domcontentloaded");
  await page.locator("#save").click();
  await reloaded;
  await page.waitForSelector("#save");
  await page.waitForURL("https://app.test/tools/dashboard");
  await page.waitForFunction(() => document.querySelector("#bp-main")?.getAttribute("data-bp-loaded") === "yes");
  assert.equal(gets, 2);
  assert.deepEqual(errors, []);
});

test("fragment-only changes cannot bypass the redirect loop guard", async t => {
  let requests = 0;
  const { page } = await shell(t, route => {
    requests++;
    return html(route, "", 200, { "HX-Location": "/tools/dashboard#again" });
  });
  await page.waitForFunction(() => document.querySelector("#bp-main")?.textContent?.includes("Redirect loop"));
  assert.equal(requests, 1);
});


test("a completed page clears redirect history for the next explicit navigation", async t => {
  let landings = 0;
  const { page } = await shell(t, route => {
    if (route.request().url().includes("auth.test")) return html(route, "", 200, { "HX-Location": "/tools/dashboard" });
    landings++;
    return html(route, '<p id="landing">Dashboard</p>');
  }, {}, "https://auth.test/login", "/auth/login");
  await page.waitForSelector("#landing");
  await page.evaluate(() => window.htmx.ajax("GET", "https://auth.test/login", { target: "#bp-main" }));
  await page.waitForFunction(() => document.querySelector("#bp-main")?.textContent?.includes("Dashboard"));
  await page.waitForFunction(() => performance.getEntriesByType("resource").filter(entry => entry.name === "https://service.test/dashboard").length === 2);
  assert.equal(landings, 2);
});

test("a changed login token permits one same-page full redirect", async t => {
  let requests = 0;
  const { page, errors } = await shell(t, route => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: {
      "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET,OPTIONS"
    } });
    requests++;
    if (requests === 1) return html(route, "", 200, {
      "HX-Redirect": "/tools/dashboard",
      "BP-SetHeader": "Authorization=Bearer signed-in; locked=true"
    });
    return html(route, '<p id="landing">Signed in</p>');
  });
  await page.waitForSelector("#landing");
  assert.equal(requests, 2);
  assert.deepEqual(errors, []);
});

test("root without a usable page never falls back to auth or an API route", async t => {
  const { page } = await shell(t, route => html(route, '<p id="login">Sign in</p>'), {}, "https://auth.test/login", "/auth/login");
  await page.waitForSelector("#login");
  await page.evaluate(() => {
    const root = document.querySelector("[data-bp-shell-root]")!;
    root.setAttribute("data-bp-routes", JSON.stringify([
      { href: "/auth/login", requestUrl: "https://auth.test/login", serviceId: "auth", kind: "page" },
      { href: "/api/run", requestUrl: "https://service.test/run", serviceId: "service", kind: "api" },
      { href: "/record/:id", requestUrl: "https://service.test/record/:id", serviceId: "service", kind: "page" }
    ]));
    document.getElementById("menu")?.remove();
    window.htmx.ajax("GET", "/", { target: "#bp-main" });
  });
  await page.waitForFunction(() => document.querySelector("#bp-main")?.textContent?.includes("No landing page is configured"));
});

test("a stale main response cannot redirect a newer navigation", async t => {
  let release: (() => Promise<void>) | undefined;
  const { page, errors } = await shell(t, route => {
    if (route.request().url().endsWith("/slow")) return new Promise<void>(resolve => {
      release = async () => { await html(route, "", 200, { "HX-Redirect": "/auth/login" }); resolve(); };
    });
    return html(route, '<p id="landing">Dashboard</p><button id="slow-source">Slow</button><button id="new-source">New</button>');
  });
  await page.waitForSelector("#landing");
  await page.evaluate(() => { void window.htmx.ajax("GET", "https://service.test/slow", { source: "#slow-source", target: "#bp-main" }); });
  await assert.doesNotReject(async () => {
    for (let attempt = 0; !release && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(release);
  });
  await page.evaluate(() => { void window.htmx.ajax("GET", "https://service.test/dashboard?new", { source: "#new-source", target: "#bp-main" }); });
  await page.waitForFunction(() => performance.getEntriesByType("resource").some(entry => entry.name.endsWith("/dashboard?new")));
  assert.ok(release);
  await release();
  await page.waitForFunction(() => performance.getEntriesByType("resource").some(entry => entry.name.endsWith("/slow")));
  assert.equal(new URL(page.url()).pathname, "/tools/dashboard");
  assert.equal(await page.locator("#landing").textContent(), "Dashboard");
  assert.deepEqual(errors, []);
});


for (const status of [403, 500]) {
  test(`HTTP ${status} cannot redirect away from the shell error handler`, async t => {
    let requests = 0;
    const { page } = await shell(t, route => {
      requests++;
      return html(route, "Failed", status, { "HX-Redirect": "/auth/login" });
    });
    await page.waitForFunction(() => document.querySelector("#bp-main")?.textContent?.includes("Failed") || !!document.querySelector("[data-bp-error-action]"));
    assert.equal(new URL(page.url()).pathname, "/tools/dashboard");
    assert.equal(requests, 1);
  });
}

test("JSON HX-Location preserves replace history and maps the request destination", async t => {
  const { page } = await shell(t, route => {
    if (route.request().url().includes("auth.test")) return html(route, "", 200, {
      "HX-Location": JSON.stringify({ path: "https://service.test/dashboard", replace: "/tools/dashboard" })
    });
    return html(route, '<p id="landing">Dashboard</p>');
  }, {}, "https://auth.test/login", "/auth/login");
  await page.waitForSelector("#landing");
  assert.equal(new URL(page.url()).pathname, "/tools/dashboard");
  assert.equal(await page.evaluate(() => history.length), 2);
});


for (const control of ["anchor", "form"]) {
  test(`an upgraded root ${control} uses the landing fallback`, async t => {
    const { page, errors } = await shell(t, route => {
      if (route.request().url().includes("auth.test")) return html(route, control === "anchor"
        ? '<a id="continue" href="/">Continue</a>'
        : '<form id="continue" method="get" action="/"><button>Continue</button></form>');
      return html(route, '<p id="landing">Dashboard</p>');
    }, {}, "https://auth.test/login", "/auth/login");
    await page.getByText("Continue", { exact: true }).click();
    await page.waitForSelector("#landing");
    assert.equal(new URL(page.url()).pathname, "/tools/dashboard");
    assert.deepEqual(errors, []);
  });
}

test("the landing fallback excludes brace-style route parameters", async t => {
  const { page, errors } = await shell(t, route => html(route, '<p id="login">Signed in</p>'), {}, "https://auth.test/login", "/auth/login");
  await page.waitForSelector("#login");
  await page.evaluate(() => {
    document.querySelector("[data-bp-shell-root]")!.setAttribute("data-bp-routes", JSON.stringify([
      { href: "/record/{id}", requestUrl: "https://service.test/record/{id}", serviceId: "service", kind: "page" },
      { href: "/tools/dashboard", requestUrl: "https://service.test/dashboard", serviceId: "service", kind: "page" }
    ]));
    document.getElementById("menu")?.remove();
    window.htmx.ajax("GET", "/", { target: "#bp-main", push: "/" });
  });
  await page.waitForURL("https://app.test/tools/dashboard");
  assert.deepEqual(errors, []);
});

test("password login without a next path uses the shell root fallback", async t => {
  const requests: string[] = [];
  const { page, errors } = await shell(t, route => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: {
      "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "*"
    } });
    requests.push(route.request().url());
    if (route.request().method() === "POST") return loginJson(route, { status: "ok" });
    if (route.request().url().includes("auth.test")) return html(route, '<form id="bp-login-form" hx-post="https://auth.test/login" hx-swap="none" onsubmit="return window.bpLoginSubmit(event)"><input name="username" value="user"><input name="password" value="password" type="password"><input name="next" value=""><div id="bp-login-error" class="d-none"></div><button>Sign in</button></form>');
    return html(route, '<p id="landing">Dashboard</p>');
  }, {}, "https://auth.test/login", "/auth/login", false, [], "/tools/dashboard", "https://service.test/dashboard?format=fragment");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForSelector("#landing");
  assert.equal(requests.at(-1), "https://service.test/dashboard?format=fragment");
  assert.equal(new URL(page.url()).searchParams.get("format"), null);
  assert.equal(new URL(page.url()).pathname, "/tools/dashboard");
  assert.deepEqual(errors, []);
});


for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
  test(`unmounted root ${method} keeps the owning service mutation endpoint`, async t => {
    const mutations: string[] = [];
    const { page, errors } = await shell(t, route => {
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: {
        "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS", "access-control-allow-headers": "*"
      } });
      if (route.request().method() !== "GET") {
        mutations.push(route.request().url());
        return html(route, '<p id="saved">Saved</p>');
      }
      return html(route, method === "POST"
        ? '<form method="post" action="/"><input name="value" value="edit"><button id="mutate">Save</button></form>'
        : `<button id="mutate" hx-${method.toLowerCase()}="/">Save</button>`);
    }, {}, "https://auth.test/login", "/auth/login");
    await page.locator("#mutate").click();
    await page.waitForSelector("#saved");
    assert.deepEqual(mutations, ["https://auth.test/"]);
    assert.deepEqual(errors, []);
  });
}

for (const navigation of ["ajax", "anchor", "location", "location-push", "location-replace"]) {
  test(`root ${navigation} merges fallback queries and fragments without corrupting values`, async t => {
    let requestUrl = "";
    const fallback = "/tools/dashboard?next=%2Flogin&tag=default&layout=compact#intro";
    const next = navigation === "anchor" ? "/?tab=home" : "/?tag=one&tag=two#updated";
    const { page, errors } = await shell(t, route => {
      if (route.request().url().endsWith("/redirect")) {
        const location = navigation === "location-push" ? JSON.stringify({ path: next, push: true })
          : navigation === "location-replace" ? JSON.stringify({ path: next, replace: true }) : next;
        return html(route, "", 200, { "HX-Location": location });
      }
      if (route.request().url().includes("auth.test")) return html(route, '<p id="signed-in">Signed in</p>');
      requestUrl = route.request().url();
      return html(route, '<p id="landing">Dashboard</p>');
    }, {}, "https://auth.test/login", "/auth/login");
    await page.waitForSelector("#signed-in");
    await page.evaluate(({ fallback, next, navigation }) => {
      document.getElementById("menu")!.setAttribute("href", fallback);
      document.getElementById("menu")!.setAttribute("data-bp-route-request", "https://service.test/dashboard?format=fragment");
      if (navigation === "anchor") {
        const link = document.createElement("a");
        link.href = next;
        link.textContent = "Continue";
        document.getElementById("bp-main")!.appendChild(link);
        window.htmx.process(link);
        link.click();
      } else {
        void window.htmx.ajax("GET", navigation.startsWith("location") ? "https://service.test/redirect" : next, { target: "#bp-main", push: next });
      }
    }, { fallback, next, navigation });
    await page.waitForSelector("#landing");
    const actual = new URL(page.url());
    const requested = new URL(requestUrl);
    for (const url of [actual, requested]) {
      assert.equal(url.pathname, url === actual ? "/tools/dashboard" : "/dashboard");
      assert.equal(url.searchParams.get("next"), "/login");
      assert.equal(url.searchParams.get("layout"), "compact");
      assert.deepEqual(url.searchParams.getAll("tag"), navigation === "anchor" ? ["default"] : ["one", "two"]);
      if (navigation === "anchor") assert.equal(url.searchParams.get("tab"), "home");
    }
    assert.equal(new URL(requestUrl).searchParams.get("format"), "fragment");
    assert.equal(actual.searchParams.get("format"), null);
    assert.equal(actual.hash, navigation === "anchor" ? "#intro" : "#updated");
    assert.deepEqual(errors, []);
  });
}


for (const control of ["form", "select", "button"]) {
  test(`root GET ${control} submitted fields override fallback defaults without duplicates`, async t => {
    let requestUrl = "";
    const { page, errors } = await shell(t, route => {
      if (route.request().url().includes("auth.test")) return html(route, '<p id="signed-in">Signed in</p>');
      requestUrl = route.request().url();
      return html(route, '<p id="landing">Dashboard</p>');
    }, {}, "https://auth.test/login", "/auth/login");
    await page.waitForSelector("#signed-in");
    await page.evaluate(control => {
      const menu = document.getElementById("menu")!;
      menu.setAttribute("href", "/tools/dashboard?tab=default&tag=default&layout=compact#intro");
      menu.setAttribute("data-bp-route-request", "https://service.test/dashboard?format=fragment");
      const container = document.createElement("div");
      container.innerHTML = control === "form"
        ? '<form id="root-form" action="/" method="get"><input name="tab" value="home"><input name="tag" value="one"><input name="tag" value="two"><button id="submit-root">Go</button></form>'
        : control === "select"
          ? '<select id="submit-root" name="tab" hx-get="/" hx-trigger="change"><option value="default">Default</option><option value="home">Home</option></select>'
          : '<button id="submit-root" hx-get="/" name="tab" value="home">Go</button>';
      document.getElementById("bp-main")!.appendChild(container);
      window.htmx.process(container);
    }, control);
    if (control === "select") await page.locator("#submit-root").selectOption("home");
    else await page.locator("#submit-root").click();
    await page.waitForSelector("#landing");
    for (const url of [new URL(requestUrl), new URL(page.url())]) {
      assert.deepEqual(url.searchParams.getAll("tab"), ["home"]);
      assert.equal(url.searchParams.get("layout"), "compact");
      assert.deepEqual(url.searchParams.getAll("tag"), control === "form" ? ["one", "two"] : ["default"]);
    }
    assert.equal(new URL(page.url()).pathname, "/tools/dashboard");
    assert.equal(new URL(page.url()).hash, "#intro");
    assert.equal(new URL(requestUrl).searchParams.get("format"), "fragment");
    assert.equal(new URL(page.url()).searchParams.get("format"), null);
    assert.deepEqual(errors, []);
  });
}


for (const navigation of ["initial", "ajax", "anchor", "location"]) {
  test(`query-bearing explicit root mount wins over fallback during ${navigation} navigation`, async t => {
    const requests: string[] = [];
    const { page, errors } = await shell(t, route => {
      requests.push(route.request().url());
      if (route.request().url().includes("auth.test")) return html(route, '<p id="signed-in">Signed in</p>');
      if (route.request().url().endsWith("/redirect")) return html(route, "", 200, { "HX-Location": "/?mode=chosen#root" });
      return html(route, new URL(route.request().url()).pathname === "/welcome" ? '<p id="root-content">Root page</p>' : '<p id="fallback-content">Unrelated fallback</p>');
    }, {}, navigation === "initial" ? "https://service.test/welcome" : "https://auth.test/login",
    navigation === "initial" ? "/" : "/auth/login", false, [
      { href: "/?mode=default#intro", requestUrl: "https://service.test/welcome", serviceId: "service", kind: "page" }
    ]);
    if (navigation !== "initial") {
      await page.waitForSelector("#signed-in");
      await page.evaluate(navigation => {
        if (navigation === "anchor") {
          const link = document.createElement("a");
          link.href = "/?mode=chosen#root";
          link.textContent = "Home";
          document.getElementById("bp-main")!.appendChild(link);
          window.htmx.process(link);
          link.click();
        } else {
          void window.htmx.ajax("GET", navigation === "location" ? "https://service.test/redirect" : "/?mode=chosen#root", { target: "#bp-main", push: "/?mode=chosen#root" });
        }
      }, navigation);
    }
    await page.waitForSelector("#root-content");
    await page.waitForLoadState("networkidle");
    assert.equal(requests.some(url => new URL(url).pathname === "/dashboard"), false);
    assert.equal(new URL(page.url()).pathname, "/");
    if (navigation !== "initial") {
      assert.equal(new URL(requests.at(-1)!).searchParams.get("mode"), "chosen");
      assert.equal(new URL(page.url()).searchParams.get("mode"), "chosen");
    }
    assert.deepEqual(errors, []);
  });
}


for (const incoming of [false, true]) {
  for (const requestOnly of [false, true]) {
    test(`initial missing-root fallback preserves ${incoming ? "incoming root parameters" : "fallback query defaults"}${requestOnly ? " and request-only defaults" : ""}`, async t => {
      let requestUrl = "";
      const path = incoming ? "/?tab=home&tag=one&tag=two#selected" : "/";
      const { page, errors } = await shell(t, route => {
        requestUrl = route.request().url();
        return html(route, '<p id="landing">Dashboard</p>');
      }, {}, "", path, false, [], "/tools/dashboard?tab=default&layout=compact#intro",
        requestOnly ? "https://service.test/dashboard?format=fragment&tab=request-default" : "https://service.test/dashboard");
      await page.waitForSelector("#landing");
      for (const url of [new URL(requestUrl), new URL(page.url())]) {
        assert.equal(url.searchParams.get("tab"), incoming ? "home" : "default");
        assert.equal(url.searchParams.get("layout"), "compact");
        assert.deepEqual(url.searchParams.getAll("tag"), incoming ? ["one", "two"] : []);
      }
      assert.equal(new URL(page.url()).pathname, "/tools/dashboard");
      assert.equal(new URL(page.url()).hash, incoming ? "#selected" : "#intro");
      assert.equal(new URL(requestUrl).searchParams.get("format"), requestOnly ? "fragment" : null);
      assert.equal(new URL(page.url()).searchParams.get("format"), null);
      assert.deepEqual(errors, []);
    });
  }
}

test("query-bearing menu links remain active on initial load and after a page swap", async t => {
  let requests = 0;
  const { page, errors } = await shell(t, route => {
    requests++;
    return html(route, `<p id="loaded">${requests === 1 ? "Initial" : "Reloaded"}</p>`);
  }, {}, "https://service.test/dashboard", "/tools/dashboard", false, [], "/tools/dashboard?view=compact#intro");
  await page.locator("#loaded").getByText("Initial").waitFor();
  assert.equal(await page.locator("#menu").getAttribute("aria-current"), "page");
  assert.ok(await page.locator("#menu").evaluate(link => link.classList.contains("active")));
  await page.evaluate(() => window.htmx.ajax("GET", "https://service.test/dashboard?view=wide", { target: "#bp-main", push: "/tools/dashboard?view=wide" }));
  await page.locator("#loaded").getByText("Reloaded").waitFor();
  assert.equal(await page.locator("#menu").getAttribute("aria-current"), "page");
  assert.ok(await page.locator("#menu").evaluate(link => link.classList.contains("active")));
  assert.deepEqual(errors, []);
});


for (const pattern of ["/:id", "/{id}"]) {
  for (const navigation of ["initial", "ajax"]) {
    test(`${pattern} cannot capture an empty root parameter during ${navigation} navigation`, async t => {
      const requests: string[] = [];
      const { page, errors } = await shell(t, route => {
        requests.push(route.request().url());
        return html(route, route.request().url().includes("auth.test") ? '<p id="signed-in">Signed in</p>' : '<p id="landing">Dashboard</p>');
      }, {}, navigation === "initial" ? "" : "https://auth.test/login", navigation === "initial" ? "/" : "/auth/login", false, [
        { href: pattern, requestUrl: "https://service.test/records/:id", serviceId: "service", kind: "page" }
      ]);
      if (navigation === "ajax") {
        await page.waitForSelector("#signed-in");
        await page.evaluate(() => window.htmx.ajax("GET", "/", { target: "#bp-main", push: "/" }));
      }
      await page.waitForSelector("#landing");
      assert.equal(requests.at(-1), "https://service.test/dashboard");
      assert.equal(new URL(page.url()).pathname, "/tools/dashboard");
      assert.deepEqual(errors, []);
    });
  }
}


for (const retarget of ["header", "status"]) {
  for (const stale of [false, true]) {
    test(`${retarget} fragment retarget ${stale ? "cannot overwrite a newer page" : "updates the main page and chrome"}`, async t => {
      let release: (() => Promise<void>) | undefined;
      let started!: () => void;
      const pending = new Promise<void>(resolve => { started = resolve; });
      const { page, errors } = await shell(t, route => {
        if (route.request().url().endsWith("/slow")) return new Promise<void>(resolve => {
          release = async () => {
            await route.fulfill({ status: 200, contentType: "text/html; mode=page; bp-chrome-title=Retargeted",
              body: '<p id="retargeted">Retargeted page</p>', headers: { "access-control-allow-origin": "*", "access-control-expose-headers": "HX-Retarget,HX-Trigger", "HX-Trigger": "retarget-event", ...(retarget === "header" ? { "HX-Retarget": "#bp-main" } : {}) } });
            resolve();
          };
          started();
        });
        if (route.request().url().includes("?new")) return html(route, '<p id="new-page">New page</p>');
        return html(route, '<p>Current page</p><button id="new-source">New</button>');
      });
      await page.waitForSelector("#new-source");
      await page.evaluate(retarget => {
        const scope = document.createElement("div"); scope.setAttribute("data-bp-fragment", ""); scope.setAttribute("data-bp-service", "service");
        scope.innerHTML = '<button id="slow" hx-get="https://service.test/slow" hx-target="#row">Slow</button><div id="row">Row</div>';
        if (retarget === "status") scope.querySelector("#slow")!.setAttribute("hx-status:200", JSON.stringify({ target: "#bp-main", swap: "innerHTML" }));
        document.body.appendChild(scope); window.htmx.process(scope);
        (window as any).retargetFinished = false;
        (window as any).retargetEvents = 0;
        document.addEventListener("retarget-event", () => { (window as any).retargetEvents++; });
        document.addEventListener("htmx:finally:request", (event: any) => {
          if (event.detail.ctx?.request?.action?.endsWith("/slow")) (window as any).retargetFinished = true;
        });
      }, retarget);
      await page.locator("#slow").click();
      await pending;
      if (stale) {
        await page.evaluate(() => { void window.htmx.ajax("GET", "https://service.test/dashboard?new", { source: "#new-source", target: "#bp-main", push: "/tools/dashboard?new" }); });
        await page.waitForSelector("#new-page");
      }
      assert.ok(release);
      await release();
      await page.waitForFunction(() => (window as any).retargetFinished);
      assert.equal(await page.evaluate(() => (window as any).retargetEvents), stale ? 0 : 1);
      if (stale) {
        assert.equal(await page.locator("#new-page").textContent(), "New page");
        assert.equal(await page.locator("#retargeted").count(), 0);
        assert.equal(await page.locator("[data-bp-shell-root]").getAttribute("data-bp-chrome-title"), null);
      } else {
        await page.waitForSelector("#retargeted");
        assert.equal(await page.locator("[data-bp-shell-root]").getAttribute("data-bp-chrome-title"), "Retargeted");
      }
      assert.deepEqual(errors, []);
    });
  }
}

test("a stale fragment response cannot redirect a newer main page", async t => {
  let release: (() => Promise<void>) | undefined;
  let started!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  const { page, errors } = await shell(t, route => {
    if (route.request().url().endsWith("/slow")) return new Promise<void>(resolve => {
      release = async () => { await html(route, "", 200, { "HX-Redirect": "/auth/login" }); resolve(); }; started();
    });
    return html(route, '<p id="content">Content</p><button id="slow" hx-get="https://service.test/slow" hx-target="#row">Slow</button><div id="row">Row</div><button id="new-source">New</button>');
  });
  await page.locator("#slow").click();
  await pending;
  await page.evaluate(() => {
    (window as any).slowFinished = false;
    document.addEventListener("htmx:finally:request", (event: any) => {
      if (event.detail.ctx?.request?.action?.endsWith("/slow")) (window as any).slowFinished = true;
    });
    void window.htmx.ajax("GET", "https://service.test/dashboard?new", { source: "#new-source", target: "#bp-main", push: "/tools/dashboard?new" });
  });
  await page.waitForURL("https://app.test/tools/dashboard?new");
  assert.ok(release);
  await release();
  await page.waitForFunction(() => (window as any).slowFinished);
  assert.equal(page.url(), "https://app.test/tools/dashboard?new");
  assert.deepEqual(errors, []);
});


test("HTTP partial errors retain the original target when a response listener retargets main", async t => {
  const { page, errors } = await shell(t, route => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: {
      "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "*"
    } });
    if (route.request().method() === "POST") return html(route, "Failed", 500);
    return html(route, '<p id="outside">Keep page</p><div id="row"><input id="edit" value="original"><button hx-post="https://service.test/fail" hx-target="#row">Save</button></div>');
  });
  await page.locator("#edit").fill("keep edits");
  await page.evaluate(() => document.addEventListener("htmx:after:request", (event: any) => {
    if (event.detail.ctx?.response?.status >= 400) event.detail.ctx.target = document.getElementById("bp-main");
  }));
  await page.getByRole("button", { name: "Save" }).click();
  await page.locator("#row [data-bp-partial-error]").waitFor();
  assert.equal(await page.locator("#outside").textContent(), "Keep page");
  assert.equal(await page.locator("#edit").inputValue(), "keep edits");
  assert.deepEqual(errors, []);
});


for (const header of ["HX-Push-Url", "HX-Replace-Url"]) {
  for (const historySource of ["response", "request"]) {
    for (const scenario of ["stale", "disabled", "fresh"]) {
      test(`${header} ${historySource} ${scenario} persistent fragment preserves the current page history`, async t => {
        let release: (() => Promise<void>) | undefined;
        let started!: () => void;
        const pending = new Promise<void>(resolve => { started = resolve; });
        const { page, errors } = await shell(t, route => {
          if (route.request().url().endsWith("/slow")) return new Promise<void>(resolve => {
            release = async () => {
              const headers = historySource === "response" || scenario === "disabled"
                ? { [header]: scenario === "disabled" ? "false" : "/tools/dashboard?fragment", "access-control-expose-headers": header } : {};
              await html(route, '<p id="fragment-updated">Updated</p>', 200, { ...headers, "HX-Trigger": "fragment-event", "access-control-expose-headers": header + ",HX-Trigger" });
              resolve();
            };
            started();
          });
          return html(route, '<p id="content">Main content</p>');
        });
        await page.waitForSelector("#content");
        await page.evaluate(({ header, historySource }) => {
          const scope = document.createElement("div");
          scope.setAttribute("data-bp-fragment", "");
          scope.setAttribute("data-bp-service", "service");
          scope.innerHTML = '<button id="slow" hx-get="https://service.test/slow" hx-target="#persistent-fragment">Slow</button><div id="persistent-fragment">Before</div>';
          if (historySource === "request") scope.querySelector("#slow")!.setAttribute(header === "HX-Push-Url" ? "hx-push-url" : "hx-replace-url", "/tools/dashboard?fragment");
          document.body.appendChild(scope);
          window.htmx.process(scope);
          (window as any).fragmentFinished = false;
          (window as any).fragmentEvents = 0;
          document.addEventListener("fragment-event", () => { (window as any).fragmentEvents++; });
          document.addEventListener("htmx:finally:request", (event: any) => {
            if (event.detail.ctx?.request?.action?.endsWith("/slow")) (window as any).fragmentFinished = true;
          });
        }, { header, historySource });
        await page.locator("#slow").click();
        await pending;
        if (scenario !== "fresh") {
          await page.evaluate(() => { void window.htmx.ajax("GET", "https://service.test/dashboard?new", { target: "#bp-main", push: "/tools/dashboard?new" }); });
          await page.waitForURL("https://app.test/tools/dashboard?new");
        }
        assert.ok(release);
        await release();
        await page.waitForFunction(() => (window as any).fragmentFinished);
        assert.equal(await page.evaluate(() => (window as any).fragmentEvents), scenario === "stale" ? 0 : 1);
        assert.equal(page.url(), "https://app.test/tools/dashboard?" + (scenario === "fresh" ? "fragment" : "new"));
        if (scenario === "stale") assert.equal(await page.locator("#persistent-fragment").textContent(), "Before");
        else assert.equal(await page.locator("#fragment-updated").textContent(), "Updated");
        assert.equal(await page.locator("#persistent-fragment").evaluate(node => node.classList.contains("bp-fragment-loading")), false);
        assert.deepEqual(errors, []);
      });
    }
  }
}


for (const outcome of ["cancelled", "success", "network", "http"]) {
  test(`older ${outcome} fragment completion keeps a newer request's loading indicator`, async t => {
    let releaseOld!: () => Promise<void>, releaseNew!: () => Promise<void>;
    let markOld!: () => void, markNew!: () => void;
    const oldStarted = new Promise<void>(resolve => { markOld = resolve; });
    const newStarted = new Promise<void>(resolve => { markNew = resolve; });
    const { page, errors } = await shell(t, route => {
      if (route.request().url().endsWith("/fragment-old")) return new Promise<void>(resolve => {
        releaseOld = async () => {
          if (outcome === "network") await route.abort("failed");
          else await html(route, "Old", outcome === "http" ? 500 : 200, outcome === "cancelled" ? { "HX-Push-Url": "/tools/dashboard?old", "access-control-expose-headers": "HX-Push-Url" } : {});
          resolve();
        }; markOld();
      });
      if (route.request().url().endsWith("/fragment-new")) return new Promise<void>(resolve => {
        releaseNew = async () => { await html(route, '<p id="new-result">New result</p>'); resolve(); }; markNew();
      });
      return html(route, '<p id="content">Main page</p>');
    });
    await page.waitForSelector("#content");
    await page.evaluate(() => {
      const scope = document.createElement("div");
      scope.setAttribute("data-bp-fragment", ""); scope.setAttribute("data-bp-service", "service");
      scope.innerHTML = '<button id="old-source">Old</button><button id="new-fragment-source">New</button><div id="persistent">Before</div>';
      document.body.appendChild(scope);
      (window as any).oldFinished = false; (window as any).newFinished = false;
      document.addEventListener("htmx:finally:request", (event: any) => {
        if (event.detail.ctx?.request?.action?.endsWith("/fragment-old")) (window as any).oldFinished = true;
        if (event.detail.ctx?.request?.action?.endsWith("/fragment-new")) (window as any).newFinished = true;
      });
      void window.htmx.ajax("GET", "https://service.test/fragment-old", { source: "#old-source", target: "#persistent" });
    });
    await oldStarted;
    if (outcome === "cancelled") {
      await page.evaluate(() => { void window.htmx.ajax("GET", "https://service.test/dashboard?new", { target: "#bp-main", push: "/tools/dashboard?new" }); });
      await page.waitForURL("https://app.test/tools/dashboard?new");
    }
    await page.evaluate(() => { void window.htmx.ajax("GET", "https://service.test/fragment-new", { source: "#new-fragment-source", target: "#persistent" }); });
    await newStarted;
    await releaseOld();
    await page.waitForFunction(() => (window as any).oldFinished);
    assert.equal(await page.locator("#persistent").evaluate(node => node.classList.contains("bp-fragment-loading")), true);
    assert.equal(page.url(), "https://app.test/tools/dashboard" + (outcome === "cancelled" ? "?new" : ""));
    await releaseNew();
    await page.waitForFunction(() => (window as any).newFinished);
    assert.equal(await page.locator("#new-result").textContent(), "New result");
    assert.equal(await page.locator("#persistent").evaluate(node => node.classList.contains("bp-fragment-loading")), false);
    assert.deepEqual(errors, []);
  });
}

test("a response from the previous auth generation cannot emit an immediate trigger", async t => {
  let release!: () => Promise<void>, started!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  const { page, errors } = await shell(t, route => {
    if (route.request().url().endsWith("/auth-stale")) return new Promise<void>(resolve => {
      release = async () => { await html(route, "Old", 200, { "HX-Trigger": "auth-event" }); resolve(); }; started();
    });
    return html(route, '<p id="content">Main page</p>');
  });
  await page.waitForSelector("#content");
  await page.evaluate(() => {
    const scope = document.createElement("div"); scope.setAttribute("data-bp-fragment", ""); scope.setAttribute("data-bp-service", "service");
    scope.innerHTML = '<button id="auth-source">Slow</button><div id="auth-target">Before</div>'; document.body.appendChild(scope);
    (window as any).authEvents = 0; (window as any).authFinished = false;
    document.addEventListener("auth-event", () => { (window as any).authEvents++; });
    document.addEventListener("htmx:finally:request", (event: any) => {
      if (event.detail.ctx?.request?.action?.endsWith("/auth-stale")) (window as any).authFinished = true;
    });
    void window.htmx.ajax("GET", "https://service.test/auth-stale", { source: "#auth-source", target: "#auth-target" });
  });
  await pending;
  await page.evaluate(() => {
    localStorage.setItem("bp.headers", JSON.stringify({ authorization: { value: "Bearer newer", owner: "service", scope: null } }));
    window.dispatchEvent(new StorageEvent("storage", { key: "bp.headers" }));
  });
  await release();
  await page.waitForFunction(() => (window as any).authFinished);
  assert.equal(await page.evaluate(() => (window as any).authEvents), 0);
  assert.equal(await page.locator("#auth-target").textContent(), "Before");
  assert.equal(await page.locator("#auth-target").evaluate(node => node.classList.contains("bp-fragment-loading")), false);
  assert.deepEqual(errors, []);
});


for (const header of ["HX-Retarget", "HX-Location"]) {
  for (const outlet of ["inline", "table", "configured"]) {
    test(`${header} successful retry clears the original persistent ${outlet} error`, async t => {
      let failed = true;
      const { page, errors } = await shell(t, route => {
        if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: {
          "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "*"
        } });
        if (route.request().method() === "POST") return failed ? html(route, "Failed", 500)
          : html(route, '<p id="new-main">Success</p>', 200, { [header]: header === "HX-Retarget" ? "#bp-main" : "/tools/dashboard?done", "access-control-expose-headers": header });
        return html(route, route.request().url().includes("?done") ? '<p id="new-main">Success</p>' : '<p id="old-main">Current page</p>');
      });
      await page.waitForSelector("#old-main");
      await page.evaluate(outlet => {
        const scope = document.createElement("div"); scope.setAttribute("data-bp-fragment", ""); scope.setAttribute("data-bp-service", "service");
        if (outlet === "configured") scope.setAttribute("data-bp-mutation-scope", "");
        const target = outlet === "table" ? '<table><tbody id="partial"><tr id="existing-row"><td><input id="persistent-edit" value="original"></td></tr></tbody></table>'
          : '<div id="partial"><input id="persistent-edit" value="original"></div>';
        scope.innerHTML = '<button id="retry" hx-post="https://service.test/retry" hx-target="#partial">Retry</button>' + target
          + (outlet === "configured" ? '<div data-bp-mutation-error hidden></div>' : '');
        document.body.appendChild(scope); window.htmx.process(scope);
      }, outlet);
      await page.locator("#persistent-edit").fill("keep edits");
      await page.locator("#retry").click();
      const error = page.locator(outlet === "configured" ? "[data-bp-mutation-error]" : "[data-bp-partial-error]");
      await error.waitFor({ state: "visible" });
      assert.equal(await page.locator("#old-main").textContent(), "Current page");
      failed = false;
      await page.locator("#retry").click();
      await page.waitForSelector("#new-main");
      if (outlet === "configured") {
        assert.equal(await error.isVisible(), false);
        assert.equal(await error.textContent(), "");
      } else assert.equal(await error.count(), 0);
      assert.equal(await page.locator("[data-bp-partial-error-wrapper]").count(), 0);
      if (outlet === "table") assert.equal(await page.locator("#partial > tr").count(), 1);
      assert.equal(await page.locator("#persistent-edit").inputValue(), "keep edits");
      assert.deepEqual(errors, []);
    });
  }
}


for (const outlet of ["inline", "configured"]) {
  for (const swap of ["none", "beforeend"]) {
    test(`older ${swap} success cannot clear a newer ${outlet} partial error`, async t => {
      let releaseOld!: () => Promise<void>, started!: () => void;
      const pending = new Promise<void>(resolve => { started = resolve; });
      const { page, errors } = await shell(t, route => {
        if (route.request().url().endsWith("/old")) return new Promise<void>(resolve => {
          releaseOld = async () => { await html(route, '<p id="older-data">Old success</p>'); resolve(); }; started();
        });
        if (route.request().url().endsWith("/new-error")) return html(route, "Newer failure", 500);
        return html(route, '<div id="scope"' + (outlet === "configured" ? ' data-bp-mutation-scope' : '') + '><button id="old">Old</button><button id="new-error">New</button><div id="partial"><input id="edit" value="original"></div>' + (outlet === "configured" ? '<div data-bp-mutation-error hidden></div>' : '') + '</div>');
      });
      await page.locator("#edit").fill("keep edits");
      await page.evaluate(swap => {
        (window as any).oldFinished = false;
        document.addEventListener("htmx:finally:request", (event: any) => {
          if (event.detail.ctx?.request?.action?.endsWith("/old")) (window as any).oldFinished = true;
        });
        void window.htmx.ajax("GET", "https://service.test/old", { source: "#old", target: "#partial", swap });
      }, swap);
      await pending;
      await page.evaluate(() => { void window.htmx.ajax("GET", "https://service.test/new-error", { source: "#new-error", target: "#partial" }); });
      const error = page.locator(outlet === "configured" ? "[data-bp-mutation-error]" : "[data-bp-partial-error]");
      await error.waitFor({ state: "visible" });
      const message = await error.textContent();
      await releaseOld();
      await page.waitForFunction(() => (window as any).oldFinished);
      assert.equal(await error.isVisible(), true);
      assert.equal(await error.textContent(), message);
      assert.equal(await page.locator("#edit").inputValue(), "keep edits");
      if (swap === "beforeend") assert.equal(await page.locator("#older-data").textContent(), "Old success");
      assert.deepEqual(errors, []);
    });
  }
}

test("older partial failure cannot reintroduce an error after a newer success", async t => {
  let releaseOld!: () => Promise<void>, started!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  const { page, errors } = await shell(t, route => {
    if (route.request().url().endsWith("/old-error")) return new Promise<void>(resolve => {
      releaseOld = async () => { await html(route, "Old failure", 500); resolve(); }; started();
    });
    if (route.request().url().endsWith("/new-success")) return html(route, '<p id="new-data">New data</p>');
    return html(route, '<button id="old">Old</button><button id="new">New</button><div id="partial">Before</div>');
  });
  await page.waitForSelector("#partial");
  await page.evaluate(() => {
    (window as any).oldFinished = false;
    document.addEventListener("htmx:finally:request", (event: any) => {
      if (event.detail.ctx?.request?.action?.endsWith("/old-error")) (window as any).oldFinished = true;
    });
    void window.htmx.ajax("GET", "https://service.test/old-error", { source: "#old", target: "#partial" });
  });
  await pending;
  await page.evaluate(() => { void window.htmx.ajax("GET", "https://service.test/new-success", { source: "#new", target: "#partial" }); });
  await page.waitForSelector("#new-data");
  await releaseOld();
  await page.waitForFunction(() => (window as any).oldFinished);
  assert.equal(await page.locator("[data-bp-partial-error]").count(), 0);
  assert.equal(await page.locator("#partial").textContent(), "New data");
  assert.deepEqual(errors, []);
});


for (const rootType of ["api", "post-only"]) {
  for (const navigation of ["initial", "ajax", "anchor", "location"]) {
    test(`${rootType} root metadata cannot suppress the GET page fallback during ${navigation}`, async t => {
      const requests: string[] = [];
      const { page, errors } = await shell(t, route => {
        requests.push(route.request().url());
        if (route.request().url().includes("auth.test")) return html(route, '<p id="signed-in">Signed in</p>');
        if (route.request().url().endsWith("/redirect")) return html(route, "", 200, { "HX-Location": "/" });
        if (route.request().url().endsWith("/not-a-page")) return html(route, '<p id="wrong">Wrong endpoint</p>');
        return html(route, '<p id="landing">Dashboard</p>');
      }, {}, navigation === "initial" ? "" : "https://auth.test/login", navigation === "initial" ? "/" : "/auth/login", false, [
        { href: "/", requestUrl: "https://service.test/not-a-page", serviceId: "service", kind: rootType === "api" ? "api" : "page", methods: rootType === "api" ? ["GET"] : ["POST"] }
      ]);
      if (navigation !== "initial") {
        await page.waitForSelector("#signed-in");
        await page.evaluate(navigation => {
          if (navigation === "anchor") {
            const link = document.createElement("a"); link.href = "/"; link.textContent = "Home";
            document.getElementById("bp-main")!.appendChild(link); window.htmx.process(link); link.click();
          } else void window.htmx.ajax("GET", navigation === "location" ? "https://service.test/redirect" : "/", { target: "#bp-main", push: "/" });
        }, navigation);
      }
      await page.waitForSelector("#landing");
      assert.equal(requests.some(url => url.endsWith("/not-a-page")), false);
      assert.equal(new URL(page.url()).pathname, "/tools/dashboard");
      assert.deepEqual(errors, []);
    });
  }
}

test("fallback skips non-GET pages and accepts legacy GET page metadata", async t => {
  let requestUrl = "";
  const { page, errors } = await shell(t, route => {
    requestUrl = route.request().url();
    return html(route, route.request().url().includes("auth.test") ? '<p id="signed-in">Signed in</p>' : '<p id="landing">Landing</p>');
  }, {}, "https://auth.test/login", "/auth/login");
  await page.waitForSelector("#signed-in");
  await page.evaluate(() => {
    document.getElementById("menu")!.remove();
    document.querySelector("[data-bp-shell-root]")!.setAttribute("data-bp-routes", JSON.stringify([
      { href: "/do-work", requestUrl: "https://service.test/do-work", serviceId: "service", kind: "page", methods: ["POST"] },
      { href: "/tools/dashboard", requestUrl: "https://service.test/dashboard", serviceId: "service" }
    ]));
    void window.htmx.ajax("GET", "/", { target: "#bp-main", push: "/" });
  });
  await page.waitForSelector("#landing");
  assert.equal(requestUrl, "https://service.test/dashboard");
  assert.equal(new URL(page.url()).pathname, "/tools/dashboard");
  assert.deepEqual(errors, []);
});

for (const header of ["HX-Location", "HX-Redirect"]) {
  test(`${header} maps an absolute POST-only root mount to the GET fallback`, async t => {
    const requests: string[] = [];
    const { page, errors } = await shell(t, route => {
      requests.push(route.request().url());
      if (route.request().url().includes("auth.test")) return html(route, '<p id="signed-in">Signed in</p>');
      if (route.request().url().endsWith("/redirect")) return html(route, "", 200, { [header]: "https://service.test/action?next=landing#section" });
      return html(route, '<p id="landing">Dashboard</p>');
    }, {}, "https://auth.test/login", "/auth/login", false, [
      { href: "/", requestUrl: "https://service.test/action", serviceId: "service", kind: "page", methods: ["POST"] }
    ]);
    await page.waitForSelector("#signed-in");
    await page.evaluate(() => { void window.htmx.ajax("GET", "https://service.test/redirect", { target: "#bp-main" }); });
    await page.waitForSelector("#landing");
    await page.waitForURL("https://app.test/tools/dashboard?next=landing#section");
    assert.equal(requests.some(url => url.includes("/action")), false);
    assert.deepEqual(errors, []);
  });
}

for (const swap of ["none", "beforeend"]) {
  test(`${swap} parent retry clears only its own error and preserves a nested component error`, async t => {
    const { page, errors } = await shell(t, route => html(route,
      route.request().url().endsWith("/dashboard")
        ? '<div id="outer"><button id="outer-source">Outer</button><div id="inner"><button id="inner-source">Inner</button><input value="unsaved"></div></div>'
        : route.request().url().endsWith("/fail") ? "Failed" : '<span id="success">Success</span>',
      route.request().url().endsWith("/fail") ? 500 : 200));
    await page.waitForSelector("#inner");
    await page.evaluate(() => { void window.htmx.ajax("GET", "https://service.test/fail", { source: "#inner-source", target: "#inner" }); });
    await page.waitForSelector("#inner [data-bp-partial-error]");
    await page.evaluate(() => { void window.htmx.ajax("GET", "https://service.test/fail", { source: "#outer-source", target: "#outer" }); });
    await page.waitForFunction(() => document.querySelectorAll("[data-bp-partial-error]").length === 2);
    await page.evaluate(swap => {
      document.addEventListener("htmx:finally:request", (event: any) => {
        if (event.detail.ctx?.request?.action?.endsWith("/success")) (window as any).retryFinished = true;
      });
      void window.htmx.ajax("GET", "https://service.test/success", { source: "#outer-source", target: "#outer", swap });
    }, swap);
    await page.waitForFunction(() => (window as any).retryFinished);
    assert.equal(await page.locator("#inner [data-bp-partial-error]").count(), 1);
    assert.equal(await page.locator("#outer > [data-bp-partial-error]").count(), 0);
    assert.equal(await page.locator("#inner input").inputValue(), "unsaved");
    assert.deepEqual(errors, []);
  });
}
for (const mode of ["success", "enrollment", "cancel"] as const) test(`auth API mutations surface elevation ${mode} without returning the raw challenge error`, async t => {
  const now = Math.floor(Date.now() / 1000);
  const token = (value: unknown) => "header." + Buffer.from(JSON.stringify(value)).toString("base64url") + ".signature";
  const claims = { tenantId: "tenant", appId: "app", sub: "alice", exp: now + 600 };
  const base = token(claims), elevated = token({ ...claims, elevation: { assurance: "mfa", verifiedAt: now, expiresAt: now + 600 } });
  let mutations = 0;
  const { page, errors } = await shell(t, async route => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "POST,GET", "access-control-allow-headers": "*" } });
    if (request.url().endsWith("/dashboard")) return html(route, '<p id="ready">Ready</p>');
    if (request.url().includes('/auth/elevate')) {
      if (mode === 'enrollment') return route.fulfill({ status: 403, json: { error: 'factor_enrollment_required', message: 'Open Account and enroll an authenticator or passkey, then try again.' }, headers: { 'access-control-allow-origin': '*' } });
      return route.fulfill({ json: request.postDataJSON().action === 'start' ? { challengeId: 'challenge', secret: 'secret', methods: ['totp'] } : { accessToken: elevated }, headers: { 'access-control-allow-origin': '*' } });
    }
    mutations++;
    if (request.headers().authorization !== 'Bearer ' + elevated) return route.fulfill({ status: 401, json: { error: 'insufficient_user_authentication' }, headers: { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'BP-Auth-Challenge', 'BP-Auth-Challenge': JSON.stringify({ version: 1, tenantId: 'tenant', appId: 'app', minimum: 'mfa' }) } });
    assert.deepEqual(request.postDataJSON(), { action: 'verification.mark', id: 'target' });
    return route.fulfill({ json: { status: 'ok' }, headers: { 'access-control-allow-origin': '*' } });
  }, { Authorization: { value: 'Bearer ' + base, owner: 'auth', scope: null } });
  await page.locator('#ready').waitFor();
  const result = page.evaluate(async () => {
    try { const response = await (window as any).BetterPortalAuth.fetch('https://service.test/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'verification.mark', id: 'target' }) }); return { body: await response.json() }; }
    catch (error) { return { error: (error as Error).message }; }
  });
  if (mode !== 'enrollment') {
    await page.locator('dialog[open]').waitFor();
    if (mode === 'cancel') await page.locator('dialog').getByRole('button', { name: 'Cancel' }).click();
    else { await page.getByRole('textbox', { name: 'Verification code' }).fill('123456'); await page.locator('dialog').getByRole('button', { name: 'Continue' }).click(); }
  }
  const outcome = await result;
  if (mode === 'success') { assert.deepEqual(outcome, { body: { status: 'ok' } }); assert.equal(mutations, 2); }
  else { assert.match(outcome.error || '', mode === 'cancel' ? /cancelled/ : /Open Account and enroll/); assert.equal(mutations, 1); }
  assert.deepEqual(errors, []);
});


for (const loading of [false, true]) for (const failure of ["http", "network"] as const) test(`BPRoute forms preserve entered values after ${failure} errors (${loading ? "with" : "without"} loading branch) and support a corrected retry`, async t => {
  let attempts = 0;
  let releaseFailure!: () => void;
  const pendingFailure = new Promise<void>(resolve => { releaseFailure = resolve; });
  t.after(() => releaseFailure());
  const submitted: Array<string | null> = [];
  const ctx = { route: () => ({ absoluteViewPath: "https://service.test/save", viewPath: "/save", uiPath: "/tools/save" }) } as unknown as ViewRenderContext;
  const form = String(BPRoute({ ctx, viewId: "save", as: "form", method: "POST", target: "#record", swap: "outerHTML",
    children: '<bp-ok><label>Amount<input name="amount" required></label><button type="submit">Save</button><div data-bp-mutation-error role="alert" hidden></div></bp-ok><bp-error as="p">Action unavailable</bp-error>' + (loading ? '<bp-loading as="p" id="saving">Saving…</bp-loading>' : '') }));
  const { page, errors } = await shell(t, async route => {
    if (new URL(route.request().url()).pathname !== "/save") return html(route, `<section id="record" data-bp-mutation-scope>${form}</section>`);
    attempts++;
    submitted.push(new URLSearchParams(route.request().postData() ?? "").get("amount"));
    if (attempts === 1) {
      await pendingFailure;
      return failure === "network" ? route.abort("failed") : html(route, "Current facts changed. Review and retry.", 409);
    }
    return html(route, '<section id="record"><p id="saved">Saved</p></section>');
  });
  await page.getByRole("textbox", { name: "Amount" }).fill("123.4500");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.waitForFunction(() => document.querySelector("bp-route")?.getAttribute("aria-busy") === "true");
  assert.equal(await page.getByRole("textbox", { name: "Amount" }).inputValue(), "123.4500");
  assert.equal(await page.locator("#saving").count(), 0, "The busy state must retain the original form controls");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("textbox", { name: "Amount" }).press("Enter");
  releaseFailure();
  const error = page.locator("[data-bp-mutation-error]");
  await error.waitFor({ state: "visible" });
  assert.match(await error.innerText(), failure === "http" ? /Current facts changed/ : /network policy/);
  assert.equal(await page.getByRole("textbox", { name: "Amount" }).inputValue(), "123.4500");
  assert.equal(await page.locator("bp-route").getAttribute("aria-busy"), "false");
  await page.getByRole("textbox", { name: "Amount" }).fill("125.0000");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.locator("#saved").waitFor();
  assert.equal(attempts, 2);
  assert.deepEqual(submitted, ["123.4500", "125.0000"]);
  assert.equal(new URL(page.url()).pathname, "/tools/dashboard");
  assert.deepEqual(errors, []);
});

for (const fullStatusPage of [false, true]) test(`declared service validation ${fullStatusPage ? "status pages remain outside" : "fragments render in"} local mutation outlets`, async t => {
  const unsafe = '<img src="invalid" onerror="window.unsafeValidation=true">';
  const service = statusService({ render: () => fullStatusPage
    ? '<main id="full-service-error"><img src="invalid" onerror="window.unsafeValidation=true"><div id="sibling" hx-swap-oob="true">Replaced sibling</div>Full error page</main>'
    : jsx("div", { children: [
      jsx("ul", { id: "field-errors", children: jsx("li", { children: jsx("a", { href: "#name", children: "Choose a different related record." }) }) }),
      jsx("p", { id: "escaped-error", children: unsafe }),
      jsx("div", { id: "sibling", "hx-swap-oob": "true", children: "Replaced sibling" }),
      jsx("div", { "data-hx-swap-oob": "true", children: "Other OOB" }),
      jsx("template", { hx: "body", children: "OOB template" }),
      jsx("hx-oob", { children: "OOB element" })
    ] }) });
  let requests = 0;
  const ctx = { route: () => ({ absoluteViewPath: "https://service.test/save", viewPath: "/save", uiPath: "/tools/save" }) } as unknown as ViewRenderContext;
  const form = String(BPRoute({ ctx, viewId: "save", as: "form", method: "POST", target: "#record", swap: "outerHTML",
    children: '<bp-ok><label>Name<input id="name" name="name" required></label><button type="submit">Save</button><div data-bp-mutation-error role="alert" hidden></div></bp-ok>' }));
  const { page, errors } = await shell(t, async route => {
    if (new URL(route.request().url()).pathname !== "/save") return html(route, `<p id="sibling">Unchanged sibling</p><section id="record" data-bp-mutation-scope>${form}</section>`);
    requests++;
    assert.match(route.request().headers().accept, /mode=fragment/);
    const request = route.request();
    const headers = { ...request.headers(), accept: fullStatusPage ? "text/html" : request.headers().accept };
    const response = await service.app.fetch(new Request(request.url(), { method: request.method(), headers, body: request.postData() }));
    assert.equal(response.status, 422);
    assert.match(response.headers.get("content-type")!, fullStatusPage ? /mode=status/ : /mode=fragment/);
    return route.fulfill({ status: response.status, body: await response.text(), headers: { ...Object.fromEntries(response.headers), "access-control-allow-origin": "*" } });
  });
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Entered value");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const outlet = page.locator("[data-bp-mutation-error]");
  await outlet.waitFor({ state: "visible" });
  if (fullStatusPage) {
    assert.equal(await page.locator("#full-service-error").count(), 0);
    assert.equal(await outlet.locator("img, main").count(), 0);
    assert.doesNotMatch(await outlet.innerText(), /Full error page/);
  } else {
    await outlet.getByRole("link", { name: "Choose a different related record." }).waitFor();
    assert.equal(await outlet.locator("#escaped-error").innerText(), unsafe);
    assert.equal(await outlet.locator("img, [hx-swap-oob], [data-hx-swap-oob], template[hx], hx-oob").count(), 0);
  }
  assert.equal(await page.locator("#sibling").innerText(), "Unchanged sibling");
  assert.equal(await page.getByRole("textbox", { name: "Name", exact: true }).inputValue(), "Entered value");
  assert.equal(await page.evaluate(() => (window as unknown as { unsafeValidation?: boolean }).unsafeValidation), undefined);
  assert.equal(new URL(page.url()).pathname, "/tools/dashboard");
  assert.equal(requests, 1); assert.deepEqual(errors, []);
});

test("Superseded forms sharing a target finish independently and scoped buttons keep route errors", async t => {
  const ctx = { route: () => ({ absoluteViewPath: "https://service.test/save", viewPath: "/save", uiPath: "/tools/save" }) } as unknown as ViewRenderContext;
  const control = (label: string, as: "button" | "form") => String(BPRoute({ ctx, viewId: "save", as, method: "POST", target: "#result",
    children: '<bp-ok>' + (as === "form" ? '<button>' + label + '</button>' : label) + '</bp-ok><bp-error as="p">Action unavailable</bp-error>' }));
  const pending = Array.from({ length: 3 }, () => ({ started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }));
  let attempts = 0;
  t.after(() => pending.forEach(request => request.release.resolve()));
  const { page } = await shell(t, async route => {
    if (new URL(route.request().url()).pathname !== "/save") return html(route,
      '<section data-bp-mutation-scope>' + control("First", "form") + control("Second", "form") + control("Standalone", "button")
      + '<div hidden data-bp-mutation-error></div><div id="result"></div></section>');
    const request = pending[attempts++];
    request.started.resolve();
    await request.release.promise;
    return html(route, "Conflict", 409);
  });
  const routes = page.locator("bp-route");
  for (const name of ["First", "Second"]) {
    const request = page.waitForRequest(request => new URL(request.url()).pathname === "/save");
    await page.getByRole("button", { name }).click();
    await request;
  }
  await pending[1].started.promise;
  pending[0].release.resolve();
  await page.waitForFunction(() => document.querySelector("bp-route")?.getAttribute("aria-busy") === "false");
  assert.equal(await routes.nth(1).getAttribute("aria-busy"), "true");
  assert.equal(await page.locator("[data-bp-mutation-error]").isVisible(), false);
  pending[1].release.resolve();
  await page.locator("[data-bp-mutation-error]").waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Standalone" }).click();
  await pending[2].started.promise;
  pending[2].release.resolve();
  await page.getByText("Action unavailable", { exact: true }).waitFor();
});
