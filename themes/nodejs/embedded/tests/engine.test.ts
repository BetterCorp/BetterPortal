import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { chromium, expect } from "@playwright/test";
import { transform } from "esbuild";
import { engineSource } from "../src/plugins/service-betterportal-theme-embedded/engine.js";

const require = createRequire(import.meta.url);

test("Embedded uses private HTMX without document boot, script evaluation or native network calls", async () => {
  const bundle = await engineSource();
  assert.doesNotMatch(bundle, /window\.htmx|DOMContentLoaded|new FunctionConstructor|history\.(push|replace)State|\bfetch\s*\(|window\.fetch/);
  assert.match(bundle, /registerExtension\('sse'/);
  assert.match(bundle, /prepare\(fragment, ctx\.sourceElement\)/);
});

test("Scoped HTMX form, SSE and partial swaps stay inside the intended mount and stop after destroy", async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const hostHTMX = await readFile(require.resolve("htmx.org/dist/htmx.min.js"), "utf8");
  const errors: string[] = [];
  const traffic: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/host") return route.fulfill({ contentType: "text/html", body:
      '<title>Host</title><meta name="htmx-config" content=\'{"defaultSwap":"outerHTML"}\'>' +
      '<script defer src="/host.js"></script><button id="outside" hx-get="/site" hx-target="#out">Host</button>' +
      '<div id="out">Host only</div><div id="a"></div><div id="b"></div>' });
    if (path === "/host.js") return route.fulfill({ contentType: "application/javascript", body: hostHTMX });
    traffic.push(path);
    return route.fulfill({ contentType: "text/html", body: '<div id="out">Host clicked</div>' });
  });
  await page.goto("https://site.test/host");
  const source = `${await engineSource()}
    const state = window.fixture = {
      host: window.htmx, outsideEvents: 0, requests: [], completed: [], cleanups: 0, prepared: 0,
      sheets: document.adoptedStyleSheets.length, length: history.length
    };
    document.addEventListener("htmx:after:swap", () => state.outsideEvents++);
    for (const id of ["a","b"]) {
      const root = document.getElementById(id).attachShadow({mode:"open"});
      const outlet = document.createElement("main");
      root.append(outlet);
      root.addEventListener("htmx:finally:request", ({detail}) => {
        state.completed.push([id, new URL(detail.ctx.request.action, location.href).pathname]);
      });
      outlet.innerHTML =
        '<form hx-post="/send" hx-target="#out"><input name="name" required><button>Send</button></form>' +
        '<button class="replace" hx-get="/get" hx-target="#out" hx-push-url="/forbidden" hx-swap="innerHTML transition:true">Get</button>' +
        '<button class="blocked" hx-get="/blocked" hx-target="closest main" hx-swap="outerHTML">Blocked</button>' +
        '<button class="escape" hx-get="/escape" hx-target="global #out">Global</button>' +
        '<button hx-get="/external" hx-trigger="probe from:window, probe from:document">Unscoped</button>' +
        '<button class="stream" hx-sse:connect="/stream" hx-trigger="click" hx-target="#out">Stream</button>' +
        '<div id="out">Initial</div>';
      const engine = createEngine(root, outlet, async (url, init) => {
        const path = new URL(url, location.href).pathname;
        state.requests.push([id, path, init.method, init.body?.toString()]);
        if (path === "/stream") {
          return new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("data: <span>Stream</span>\\n\\n"));
            },
            cancel() { state.cleanups++; }
          }), {headers: {"Content-Type":"text/event-stream"}});
        }
        if (path === "/escape") {
          return new Response('<div id="outside" hx-swap-oob="true">Wrong</div>Global', {
            headers: {"HX-Retarget":"global #out"}
          });
        }
        return new Response('<title>Other</title><span>' + id + path + '</span>' +
          '<script>window.executed = true</script><button class="later" hx-get="/later" hx-target="#out">Later</button>');
      }, fragment => {
        state.prepared++;
        for (const span of fragment.querySelectorAll("span")) span.dataset.checked = "yes";
      });
      state[id] = engine;
      engine.process(outlet);
    }`;
  await page.addScriptTag({ content: (await transform(source, { minify: true, format: "iife" })).code });
  const a = page.locator("#a");
  const b = page.locator("#b");
  await a.locator("form button").click();
  assert.equal(await page.evaluate(() => (window as any).fixture.requests.length), 0);
  await a.locator("input").fill("Alice");
  await a.locator("form button").click();
  await expect(a.locator("#out span[data-checked]")).toHaveText("a/send");
  await expect(b.locator("#out")).toHaveText("Initial");
  assert.deepEqual(await page.evaluate(() => (window as any).fixture.requests), [["a", "/send", "POST", "name=Alice"]]);
  await a.locator(".later").click();
  await expect(a.locator("#out span")).toHaveText("a/later");
  await b.locator(".replace").click();
  await expect(b.locator("#out span")).toHaveText("b/get");
  await page.evaluate(() => {
    window.dispatchEvent(new Event("probe"));
    document.dispatchEvent(new Event("probe"));
  });
  await a.locator(".blocked").click();
  await page.waitForFunction(() => (window as any).fixture.completed.some(
    ([id, path]: string[]) => id === "a" && path === "/blocked"), undefined, { timeout: 3000 });
  assert.equal(await a.locator("main").evaluate(el => el.classList.contains("htmx-swapping")), false);
  await a.locator(".escape").click();
  await page.waitForFunction(() => (window as any).fixture.completed.some(
    ([id, path]: string[]) => id === "a" && path === "/escape"), undefined, { timeout: 3000 });
  assert.deepEqual(await page.evaluate(() => (window as any).fixture.requests.map(([, path]: string[]) => path)),
    ["/send", "/later", "/get", "/blocked", "/escape"]);
  await b.locator(".stream").click();
  await expect(b.locator("#out span[data-checked]")).toHaveText("Stream");
  await expect(a.locator("#out span")).toHaveText("a/later");
  await expect(page.locator("body > #out")).toHaveText("Host only");
  await expect(page.locator("#outside")).toHaveText("Host");
  assert.deepEqual(traffic, []);
  assert.equal(page.url(), "https://site.test/host");
  assert.equal(await page.title(), "Host");
  assert.equal(await page.evaluate(() => {
    const state = (window as any).fixture;
    return state.host === (window as any).htmx && !state.outsideEvents && !(window as any).executed &&
      document.adoptedStyleSheets.length === state.sheets && history.length === state.length;
  }), true);
  const oldCount = await page.evaluate(() => {
    const state = (window as any).fixture;
    state.a.destroy();
    state.b.destroy();
    return state.requests.length;
  });
  await b.locator(".replace").click();
  await page.locator("#outside").click();
  await expect(page.locator("body > #out")).toHaveText("Host clicked");
  assert.deepEqual(traffic, ["/site"]);
  assert.deepEqual(await page.evaluate(() => {
    const state = (window as any).fixture;
    return [state.cleanups, state.requests.length];
  }), [1, oldCount]);
  assert.deepEqual(errors, []);
});

test("Destroy aborts a pending GET and clears the SSE reconnect delay before the next attempt", async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install({ time: new Date("2025-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2025-01-01T00:01:00Z"));
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: "<body></body>" }));
  await page.goto("https://site.test/");
  const source = `${await engineSource()}
    const state = window.fixture = {requests: [], errors: 0, events: []};
    const root = document.body.attachShadow({mode:"open"});
    const outlet = document.createElement("main");
    root.append(outlet);
    outlet.innerHTML =
      '<div hx-get="/pending" hx-trigger="load" hx-target="#out"></div>' +
      '<div hx-sse:connect="/reconnect" hx-target="#out"></div><div id="out">Original</div>';
    root.addEventListener("htmx:error", () => state.errors++);
    root.addEventListener("htmx:sse:before:connection", event => state.connection = event.detail.connection);
    for (const name of ["stale", "htmx:finally:request"]) {
      root.addEventListener(name, () => { if (state.destroyed) state.events.push(name) });
    }
    state.engine = createEngine(root, outlet, async (url, init) => {
      const path = new URL(url, location.href).pathname;
      state.requests.push(path);
      if (path === "/pending") {
        state.signal = init.signal;
        const pending = new Response("Stale", {headers: {"HX-Trigger":"stale"}});
        pending.text = () => new Promise(resolve => state.complete = () => resolve("Stale"));
        return pending;
      }
      return new Response("", {headers: {"Content-Type":"text/event-stream"}});
    });
    state.engine.process();
  `;
  await page.addScriptTag({ content: (await transform(source, { minify: true, format: "iife" })).code });
  await expect.poll(() => page.evaluate(() => Boolean((window as any).fixture.connection?.delayCanceller && (window as any).fixture.complete))).toBe(true);
  assert.equal(await page.evaluate(() => {
    const state = (window as any).fixture;
    state.destroyed = true;
    state.engine.destroy();
    state.complete();
    return state.signal.aborted;
  }), true);
  await page.clock.runFor(2000);
  assert.deepEqual(await page.evaluate(() => {
    const state = (window as any).fixture;
    return [state.requests, state.errors, state.events, state.connection.delayCanceller === null, document.body.shadowRoot!.getElementById("out")!.textContent];
  }), [["/pending", "/reconnect"], 0, [], true, "Original"]);
});
