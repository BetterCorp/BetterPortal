import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { chromium, expect, type Page } from "@playwright/test";
import { loadEmbeddedAsset } from "../lib/plugins/service-betterportal-theme-embedded/assets.js";

import { render as login } from "../../../../services/nodejs/auth-default/lib/plugins/service-betterportal-auth-default/bp-routes/login/_renderer.bootstrap5/GET.js";
import { render as hello } from "../../../../services/nodejs/examples/hello-view/lib/plugins/service-betterportal-hello-view/bp-routes/hello/_renderer.bootstrap5/GET.js";

const website = "https://shop.example";
const theme = "https://theme.example";
const service = "https://views.example";
const deep = "/invoices/42?tab=open&tag=a&tag=b&x=&q=a%2Bb";
const endpoint = "/.well-known/bp/embed/v1";
const script = '<script defer src="' + theme + '/embed.js"></script>';
const main = '<div id="primary" data-bp-embed></div>';
const route = (href: string, servicePath = href, serviceId = "billing") => ({
  href, serviceId, servicePath, kind:"page", serviceBaseUrl:service + "/base",
  viewId:href.slice(1), id:href, methods:["GET","POST"]
});

async function fixture(page: Page, markup: string, themeMode?: string) {
  const calls: string[] = [], errors: string[] = [];
  const cors = {"access-control-allow-origin":website, "access-control-expose-headers":"BP-SetHeader, BP-RemoveHeader, HX-Location",
    "access-control-allow-methods":"GET, POST, OPTIONS","access-control-allow-headers":"*"};
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
  await page.route("**/*", async r => {
    const req = r.request(), url = new URL(req.url());
    const headers = req.headers();
    const path = url.pathname;
    if (url.origin === website) return r.fulfill({ contentType:"text/html", body:
      '<!doctype html><html data-bs-theme="dark"><head><meta name="referrer" content="no-referrer">' +
      '<title>Shop</title><style>html{font-size:10px;color-scheme:dark} .btn{color:red!important} body{margin:19px}</style>' +
      '<script>window.htmx={owner:"site"}</script>' + script + script + '</head><body><button class="btn">Host</button>' + markup + '</body></html>' });
    calls.push(req.method() + " " + path + url.search);
    if (req.method() === "OPTIONS") return r.fulfill({status:204, headers:{...cors,"access-control-allow-headers":headers["access-control-request-headers"]}});
    if (url.origin === theme && path !== endpoint) {
      const file = await loadEmbeddedAsset(path.split("/").pop()!);
      assert.ok(file);
      return r.fulfill({headers:{"access-control-allow-origin":"*"},contentType:file.contentType,body:file.body});
    }
    assert.equal(headers.origin, website);
    if (path === endpoint) {
      const signed = ["Bearer sample","Bearer renewed"].includes(headers.authorization);
      return r.fulfill({headers:cors,json:{
        version:1,themeMode,tenantId:"tenant",appId:"app",authenticated:signed, authServiceId:"signin",authBaseUrl:service + "/base", loginPath:"/login",
        routes:[route("/invoices/:id","/orders/:id"),route("/hello"),route("/action"),route("/login","/login","signin"),
          ...(signed ? [route("/private"),route("/logout","/logout","signin")] : [])]
      }});
    }
    assert.equal(url.origin,service);
    const html = (body: string) => r.fulfill({headers:cors,contentType:"text/html; mode=page",body});
    if (path === "/base/private") {
      assert.equal(headers.authorization,"Bearer sample");
      return html("<h2>Signed in</h2>");
    }
    if (path === "/base/login") {
      if (req.method() === "POST") return r.fulfill({headers:{...cors,"bp-setheader":"Authorization=Bearer sample; locked=true","hx-location":"/private"},json:{status:"ok"}});
      return html(String(login({alreadyLoggedIn: !!headers.authorization} as any, {
        app:{defaultRoute:"/"},request:{query:{next:url.searchParams.get("next")}},
        route: () => ({absoluteApiPath:service + "/base/login"})
      } as any)));
    }
    if (path === "/base/action") return html("<b>Saved once</b>");
    if (path === "/base/hello") return html(String(hello({greeting:"Hello Sam"})));
    const partial = url.searchParams.get("_c") || url.searchParams.get("_f");
    if (partial) return html('<p>' + partial + '</p><button class="btn" hx-get="/action" hx-target="#out">Fetch</button><div id="out">Local</div>');
    return html('<h1>Order ' + path.split("/").pop() + '</h1><a href="/orders/43?x=y">Next</a>' +
      '<form hx-post="/action" hx-target="#out"><input required name="name"><button class="btn btn-primary">Save</button></form>' +
      '<div id="out">Initial</div><script>window.leaked=true</script>' +
      '<bp-route data-bp-route data-bp-mode="embed" hx-get="/orders/42?_c=nested" hx-trigger="load" hx-swap="none" hx-target="this">' +
      '<template data-bp-route-state="ok"><section><template data-bp-route-insertion></template></section></template>Loading</bp-route>');
  });
  return {calls,errors};
}

test("bundle budgets and scoped Bootstrap 5 light and dark CSS", async () => {
  let total = 0;
  for (const [file, kib] of [["embed.js",3],["website.js",65],["controls.js",65]] as const) {
    const asset = await loadEmbeddedAsset(file);
    assert.ok(asset);
    assert.ok(gzipSync(asset.body).length <= kib*1024);
    if (file !== "embed.js") total += gzipSync(asset.body).length;
  }
  assert.ok(total <= 65 * 1024);
  const css = (await loadEmbeddedAsset("website.css"))!.body;
  assert.match(css,/:host/);
  assert.match(css,/\.card-body\{/);
  assert.match(css,/\.navbar-dark,/);
  assert.doesNotMatch(css,/card-\.bp-website/);
  assert.match(css,/data-bs-theme=dark/);
  assert.doesNotMatch(css,/:root|only light/);
  assert.match((await loadEmbeddedAsset("bootstrap.css"))!.body,/data-bs-theme=dark/);
});

test("website loader, actual isolated HTMX engine, address bar and sign-in", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const {calls,errors} = await fixture(page,main +
    '<div id="card" data-bp-embed data-bp-component="summary"></div>' +
    '<div id="status" data-bp-embed data-bp-fragment="payment.status"></div><div id="extra" data-bp-embed></div>');
  t.after(() => { if (errors.length) t.diagnostic(JSON.stringify({errors,calls})); });
  await page.goto(website + deep + "#editor");
  const primary = page.locator("#primary");
  await expect(primary.locator("h1")).toHaveText("Order 42");
  await expect(page.locator("#extra .bp-status")).toContainText("Only one");
  await expect(page.locator("#card p")).toHaveText("summary");
  await expect(page.locator("#status p")).toHaveText("payment.status");
  await expect(primary.locator("bp-route section p")).toHaveText("nested");
  assert.equal(calls.filter(s => s.endsWith(endpoint)).length,1);
  assert.ok(calls.includes("GET /base/orders/42?tab=open&tag=a&tag=b&x=&q=a%2Bb"));
  assert.equal(await page.title(),"Shop");
  assert.equal(await page.evaluate(() => (window as any).htmx.owner),"site");
  assert.equal(await page.evaluate(() => (window as any).leaked),undefined);
  await expect(page.locator("body > button")).toHaveCSS("color","rgb(255, 0, 0)");
  await expect(primary.locator(".btn-primary")).toHaveCSS("color","rgb(255, 255, 255)");
  await expect(primary.locator(".btn-primary")).toHaveCSS("font-size","16px");
  await expect(primary.locator("#bp-main")).toHaveCSS("color-scheme",/light/);
  await page.locator("#card button").click();
  await expect(page.locator("#card #out")).toHaveText("Saved once");
  await expect(page.locator("#status #out")).toHaveText("Local");
  await primary.locator("form button").click();
  assert.ok(!calls.includes("POST /base/action"));
  await primary.locator("input").fill("Example");
  await primary.locator("form button").click();
  await expect(primary.locator("#out").first()).toHaveText("Saved once");
  assert.equal(calls.filter(c => c === "POST /base/action").length,1);
  await primary.locator("a").click();
  await expect(primary.locator("h1")).toHaveText("Order 43");
  assert.equal(page.url(),website + "/invoices/43?x=y");
  await page.goBack();
  await expect(primary.locator("h1")).toHaveText("Order 42");
  assert.equal(page.url(),website + deep + "#editor");
  await page.goForward();
  await expect(primary.locator("h1")).toHaveText("Order 43");
  await page.reload();
  await expect(primary.locator("h1")).toHaveText("Order 43");
  await page.goto(website + "/hello?name=Sam");
  await expect(primary.locator("h1")).toHaveText("Hello Sam");
  await expect(primary.locator(".card-body").first()).toHaveCSS("padding-top","16px");
  await page.goto(website + "/private");
  await primary.getByRole("button",{name:"Sign in"}).click({timeout:4000});
  await primary.locator("input[name=username]").fill("demo",{timeout:4000});
  await primary.locator("input[name=password]").fill("example");
  await expect(primary.locator("input[name=next]")).toHaveValue("/private");
  await primary.locator("form button").click();
  await expect(primary.locator("h2")).toHaveText("Signed in");
  await page.evaluate(() => (window as any).BetterPortalEmbed.unmount(document.getElementById("primary")));
  await expect(primary.locator("h2")).toHaveCount(0);
  assert.deepEqual(errors,[]);
});

test("failed discovery, failed CSS, malformed local anchor and exact component query recover independently", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const {calls} = await fixture(page,main);
  await page.route(theme+endpoint,r => r.fulfill({status:503,headers:{"access-control-allow-origin":website}}),{times:1});
  await page.route("**/website.css*", r => r.abort());
  await page.goto(website + "/invoices/42?q=a%20b~&%=1#100%");
  const primary = page.locator("#primary");
  await primary.getByText("Unable to load this view. Retry").click({timeout:4000});
  await expect(primary.locator(".bp-status")).toContainText("Retry");
  await page.unroute("**/website.css*");
  await primary.getByRole("button",{name:"Retry",exact:true}).click();
  await expect(primary.locator("h1")).toHaveText("Order 42");
  await page.evaluate(() => {
    const box = document.createElement("div");
    box.id = "deferred";
    box.style.marginTop = "3000px";
    box.style.height = "80px";
    box.dataset.bpEmbed = "";
    box.dataset.bpLoading = "lazy";
    box.dataset.bpComponent = "summary";
    document.body.append(box);
  });
  await page.waitForTimeout(100);
  assert.ok(!calls.some(path => path.includes("_c=summary")));
  await page.locator("#deferred").scrollIntoViewIfNeeded();
  await expect(page.locator("#deferred p")).toHaveText("summary");
  assert.ok(calls.includes("GET /base/orders/42?q=a%20b~&%=1&_c=summary"));
  await page.evaluate(() => {
    document.getElementById("deferred")!.dataset.bpComponent = "overview";
  });
  await expect(page.locator("#deferred p")).toHaveText("overview");
  await page.evaluate(() => history.pushState({host:true}, "", "?tag=first&tag=second"));
  await page.evaluate(() => (window as any).BetterPortalEmbed.sync());
  assert.ok(calls.includes("GET /base/orders/42?tag=first&tag=second"));
  assert.deepEqual(await page.evaluate(() => history.state), {host:true});
});

test("scoped bearer refresh retries one read, never replays a write, and logout clears protected content", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const {errors,calls} = await fixture(page,main);
  const scope = "bp.headers:tenant:app";
  await page.addInitScript(key => localStorage.setItem(key,JSON.stringify({
    authorization:{owner:"signin",value:"Bearer sample",refresh:"/refresh",locked:true},
    "x-bp-refresh":{owner:"signin",value:"sample-refresh",scope:"signin"}
  })),scope);
  await page.context().addCookies([{url:service,name:"demo",value:"test"}]);
  let reads = 0, writes = 0, refreshes = 0;
  const cors = {"access-control-allow-origin":website, "access-control-expose-headers":"BP-SetHeader, HX-Refresh"};
  await page.route(service+"/base/**", async r => {
    const req = r.request();
    if (req.method() === "OPTIONS") return r.fallback();
    const headers = await req.allHeaders();
    assert.equal(headers.cookie,undefined);
    if (req.url().endsWith("/refresh")) {
      assert.equal(headers["x-bp-refresh"],"sample-refresh");
      refreshes++;
      return r.fulfill({headers:{...cors,"bp-setheader":"Authorization=Bearer renewed; locked=true; refresh=/refresh"}, json:{}});
    }
    assert.equal(headers["x-bp-refresh"],undefined);
    if (req.method() === "POST") {
      writes++;
      return r.fulfill({status:401,headers:cors});
    }
    if (++reads === 1) return r.fulfill({status:401,headers:cors});
    assert.equal(headers.authorization,"Bearer renewed");
    return r.fulfill({headers:cors,contentType:"text/html",body:'<form hx-post="/action" hx-swap="none"><button>Submit once</button></form>'});
  });
  await page.goto(website + "/private");
  const primary = page.locator("#primary");
  await expect(primary.locator("form")).toBeVisible();
  assert.equal(reads,2);
  assert.equal(calls.filter(s => s === "GET " + endpoint).length,3);
  assert.equal(refreshes,1);
  await primary.locator("form button").click();
  await expect(primary.locator(".bp-status")).toContainText("Retry");
  assert.equal(writes,1);
  assert.equal(refreshes,1);
  await page.evaluate(key => {
    localStorage.removeItem(key);
    window.dispatchEvent(new StorageEvent("storage",{key}));
  }, scope);
  await expect(primary.locator("form")).toHaveCount(0);
  await expect(primary.locator(".bp-status")).toContainText("Sign in");
  assert.equal(writes,1);
  assert.deepEqual(errors.filter(s => !s.includes("401")),[]);
});

test("HX-Refresh keeps the current hash and never replays the triggering mutation", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const {calls} = await fixture(page,main);
  let writes = 0;
  await page.route(service + "/base/action", r => {
    if (r.request().method() !== "POST") return r.fallback();
    writes++;
    return r.fulfill({status:200,headers:{"access-control-allow-origin":website,"access-control-expose-headers":"HX-Refresh","hx-refresh":"true"}});
  });
  await page.goto(website + deep + "#editor");
  const primary = page.locator("#primary");
  await primary.locator("form input").fill("demo");
  await primary.locator("form button").click();
  await expect(primary.locator("form input")).toHaveValue("");
  await expect(primary.locator("h1")).toHaveText("Order 42");
  assert.equal(page.url(),website + deep + "#editor");
  assert.equal(writes,1);
  assert.equal(calls.filter(s => s === "GET /base/orders/42?tab=open&tag=a&tag=b&x=&q=a%2Bb").length,2);
});

test("Retry recovers both routing and controls module downloads without reloading the website", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const {calls} = await fixture(page,main);
  await page.route("**/website.js*", r => r.abort(), {times:1});
  await page.route("**/controls.js*", r => r.abort());
  await page.goto(website + deep);
  const primary = page.locator("#primary");
  await primary.getByText("Unable to load this view. Retry").click({timeout:4000});
  await expect(primary.locator(".bp-status")).toContainText("Retry");
  await page.unroute("**/controls.js*");
  await primary.getByRole("button",{name:"Retry",exact:true}).click();
  await expect(primary.locator("h1")).toHaveText("Order 42");
  assert.equal(calls.filter(path => path.includes("/controls.js?")).length,1);
  assert.equal(calls.filter(path => path.includes("/website.js?")).length,1);
});

test("app preference, system, fixed and live website themes share one page without refetching", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({colorScheme:"light"});
  const {calls,errors} = await fixture(page,main +
    '<section data-theme="light"><div id="follow" data-bp-embed data-bp-theme="host" data-bp-component="summary"></div></section>' +
    '<div id="fixed" data-bp-embed data-bp-theme="light" data-bp-component="fixed"></div>' +
    '<div id="auto" data-bp-embed data-bp-theme="system" data-bp-component="auto"></div>', "dark");
  await page.goto(website + deep);
  const primary = page.locator("#primary");
  await expect(primary.locator("bp-route section p")).toHaveText("nested");
  for (const id of ["follow", "fixed", "auto"]) await expect(page.locator("#"+id+" p")).toBeVisible();
  const initial = calls.slice();
  assert.equal(initial.filter(path => path.endsWith(endpoint)).length, 1);
  const check = async (id:string, dark:boolean) => {
    const panel = page.locator("#"+id+" .bp-website");
    await expect(panel).toHaveCSS("color-scheme",dark ? "dark" : "light");
    await expect(panel).toHaveCSS("background-color",dark ? "rgb(33, 37, 41)" : "rgb(255, 255, 255)");
    await expect(panel).toHaveCSS("color",dark ? "rgb(222, 226, 230)" : "rgb(33, 37, 41)");
  };
  await check("primary", true);
  await check("follow", false);
  await check("fixed", false);
  await check("auto", false);
  await primary.locator("input").fill("Unsaved");
  await page.locator("section[data-theme]").evaluate(el => el.setAttribute("data-theme","brand"));
  await check("follow", true);
  await page.evaluate(() => { document.documentElement.dataset.bsTheme = "light"; });
  await check("follow", false);
  await check("primary", true);
  await page.emulateMedia({colorScheme:"dark"});
  await check("auto", true);
  await check("fixed", false);
  await check("follow", false);
  await page.locator("#follow").evaluate(el => {
    el.setAttribute("data-theme","light");
    el.setAttribute("data-bs-theme","dark");
  });
  await check("follow", true);
  await primary.evaluate(el => el.setAttribute("data-bp-theme","light"));
  await check("primary", false);
  await primary.evaluate(el => el.setAttribute("data-bp-theme","dark"));
  await check("primary", true);
  await primary.evaluate(el => {
    localStorage.setItem("bp.theme.mode:" + location.host, "light");
    el.removeAttribute("data-bp-theme");
  });
  await check("primary", false);
  await expect(primary.locator("input")).toHaveValue("Unsaved");
  assert.deepEqual(calls,initial);
  assert.deepEqual(errors,[]);
  await page.evaluate(() => {
    document.querySelectorAll("[data-bp-embed]").forEach(el => (window as any).BetterPortalEmbed.unmount(el));
  });
  await page.emulateMedia({colorScheme:"light"});
  await expect(page.locator(".bp-website")).toHaveCount(0);
  await page.evaluate(() => (window as any).BetterPortalEmbed.mount(document.querySelector("#auto")));
  await check("auto", false);
  await page.emulateMedia({colorScheme:"dark"});
  await check("auto", true);
});

test("host fallback respects configured system mode when storage is unavailable", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({colorScheme:"light"});
  await page.addInitScript(() => Object.defineProperty(window,"localStorage",{get(){throw Error("blocked");}}));
  await fixture(page,'<div id="primary" data-bp-embed data-bp-theme="host"></div>',"system");
  await page.goto(website + deep);
  const panel = page.locator("#primary .bp-website");
  await expect(panel).toHaveCSS("color-scheme","dark");
  await page.evaluate(() => document.documentElement.removeAttribute("data-bs-theme"));
  await expect(panel).toHaveCSS("color-scheme","light");
  await page.emulateMedia({colorScheme:"dark"});
  await expect(panel).toHaveCSS("color-scheme","dark");
});

test("service images and ordinary GET and POST forms keep their origin and method", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await fixture(page,main);
  const images: string[] = [], requests: string[] = [];
  await page.route("**/*.svg", r => {
    images.push(r.request().url());
    return r.fulfill({contentType:"image/svg+xml",body:'<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>'});
  });
  await page.route(service + "/base/action**", r => {
    const req = r.request();
    const headers = {"access-control-allow-origin":website,"access-control-allow-methods":"GET, POST, OPTIONS",
      "access-control-allow-headers":req.headers()["access-control-request-headers"] || "*"};
    if (req.method() === "OPTIONS") return r.fulfill({status:204, headers});
    requests.push(req.method() + new URL(req.url()).search);
    const body = requests.length === 1
      ? '<img id="map" src="/docs-assets/map.svg"><div bp-no-override><img id="raw" src="/raw.svg"></div>' +
        '<div data-bp-service="signin"><img id="owned" src="mark.svg"></div><form id="other" hx-put="/action"></form>' +
        '<form action="/action"><input name="q" value="open"><button>Filter</button></form>'
      : req.method() === "GET"
        ? '<img id="next" src="next.svg"><form action="/action" method="POST"><button>Save</button></form>'
        : '<b>Saved</b>';
    return r.fulfill({headers,contentType:"text/html",body});
  });
  await page.goto(website + "/action");
  const primary = page.locator("#primary");
  await expect(primary.locator("#map")).toHaveAttribute("src",service+"/base/docs-assets/map.svg");
  await expect(primary.locator("#raw")).toHaveAttribute("src","/raw.svg");
  await expect(primary.locator("#owned")).toHaveAttribute("src",service+"/base/mark.svg");
  await expect(primary.locator("#other")).toHaveAttribute("hx-put",service+"/base/action");
  await expect(primary.locator("#other")).not.toHaveAttribute("hx-get");
  await primary.getByText("Filter").click();
  await expect(primary.locator("#next")).toHaveAttribute("src",service+"/base/next.svg");
  await primary.getByText("Save").click();
  await expect(primary.locator("b")).toHaveText("Saved");
  assert.deepEqual(requests,["GET","GET?q=open","POST"]);
  assert.deepEqual(new Set(images), new Set([website+"/raw.svg",service+"/base/docs-assets/map.svg",
    service+"/base/mark.svg",service+"/base/next.svg"]));
});

test("component and fragment GET forms swap locally and preserve the primary page", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const {calls} = await fixture(page,main +
    '<div id="widget" data-bp-embed data-bp-component="filter"></div>' +
    '<div id="part" data-bp-embed data-bp-fragment="filter"></div>');
  await page.route(service+"/base/orders/42**", r => {
    const url = new URL(r.request().url());
    if (!url.searchParams.has("_c") && !url.searchParams.has("_f") || url.searchParams.has("_c","nested")) return r.fallback();
    return r.fulfill({headers:{"access-control-allow-origin":website},contentType:"text/html",
      body:'<form action="/action"><input name="filter" value="open"><button>Filter</button></form>'});
  });
  await page.goto(website + deep);
  await page.locator("#primary input").fill("Unsaved");
  for (const id of ["#widget","#part"]) {
    await page.locator(id + " button").click();
    await expect(page.locator(id + " b")).toHaveText("Saved once");
    assert.equal(page.url(),website+deep);
    await expect(page.locator("#primary input")).toHaveValue("Unsaved");
  }
  assert.equal(calls.filter(s => s === "GET /base/action?filter=open").length,2);
});

test("service query constraints select the right website mount and survive reload", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await fixture(page,main);
  const routes = [route("/fallback","/report"),route("/reports/:type","/report?type=:type"),
    ...["sales","costs"].map(type => ({...route("/"+type,"/report?type=:type"),fixedParams:{type}})),
    route("/year","/report?range=annual")];
  await page.route(theme+endpoint,r => r.fulfill({headers:{"access-control-allow-origin":website},
    json:{version:1,tenantId:"tenant",appId:"app",authenticated:false,routes}}));
  const requests: string[] = [];
  await page.route(service+"/base/report**", r => {
    requests.push(new URL(r.request().url()).search);
    return r.fulfill({headers:{"access-control-allow-origin":website},contentType:"text/html",body:
      '<a href="/report?type=costs&amp;tag=a%20b&amp;tag=b#price">Costs</a>' +
      '<a href="/report?type=general">General</a><a href="/report?range=annual">Year</a>' +
      '<a href="/report?range=monthly">Other</a>'});
  });
  await page.goto(website+"/sales?type=costs&tag=one&tag=two");
  const panel = page.locator("#primary");
  await expect(panel.getByText("Costs")).toHaveAttribute("href",website+"/costs?type=costs&tag=a%20b&tag=b#price");
  await expect(panel.getByText("General")).toHaveAttribute("href",website+"/reports/general?type=general");
  await expect(panel.getByText("Year")).toHaveAttribute("href",website+"/year?range=annual");
  await expect(panel.getByText("Other")).toHaveAttribute("href",website+"/fallback?range=monthly");
  await panel.getByText("Costs").click();
  await expect.poll(() => requests.length).toBe(2);
  await page.reload();
  await expect(panel.getByText("Year")).toBeVisible();
  assert.deepEqual(requests,["?type=sales&tag=one&tag=two","?type=costs&tag=a%20b&tag=b","?type=costs&tag=a%20b&tag=b"]);
});

test("signed-in login visits follow the default renderer destination without running scripts", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const {errors} = await fixture(page,main);
  await page.addInitScript(() => localStorage.setItem("bp.headers:tenant:app",JSON.stringify({
    authorization:{owner:"signin",value:"Bearer sample"}
  })));
  await page.goto(website + "/login?next=" + encodeURIComponent("/private?tab=a#details"));
  await expect(page.locator("#primary h2")).toHaveText("Signed in");
  assert.equal(page.url(),website+"/private?tab=a#details");
  await page.goto(website + "/login?next=" + encodeURIComponent("/x%zz"));
  await expect(page.getByRole("link",{name:"Continue"})).toHaveAttribute("href","/x%zz");
  assert.deepEqual(errors,[]);
});

test("slow logout clears private views immediately and redirects only the current requester", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const action of ["redirect","navigate","unmount"]) {
    await t.test(action, async t => {
      const page = await browser.newPage();
      t.after(() => page.close());
      const {calls,errors} = await fixture(page,main + '<div id="widget" data-bp-embed data-bp-route="/private"></div>');
      await page.addInitScript(() => localStorage.setItem("bp.headers:tenant:app",JSON.stringify({
        authorization:{owner:"signin",value:"Bearer sample",locked:true}
      })));
      const cors = {"access-control-allow-origin":website};
      await page.route(service+"/base/private", r => r.fulfill({headers:cors,contentType:"text/html",
        body:'<h2>Private</h2><form hx-post="/logout"><button>Log out</button></form>'}));
      let writes = 0;
      await page.route(service+"/base/logout", r => {
        if (r.request().method() === "OPTIONS") return r.fallback();
        assert.equal(r.request().method(),"POST");
        writes++;
        return r.fulfill({headers:{...cors,"access-control-expose-headers":"BP-RemoveHeader, HX-Location",
          "bp-removeheader":"Authorization, X-BP-Refresh","hx-location":"/login?action=logout"},json:{status:"ok"}});
      });
      await page.goto(website + "/private");
      await expect(page.locator("h2")).toHaveCount(2);
      const {promise,resolve} = Promise.withResolvers<void>();
      await page.route(theme+endpoint, async r => { await promise; await r.fallback(); });
      try {
        const discovery = page.waitForRequest(theme+endpoint);
        await page.locator("#primary button").click();
        assert.equal((await discovery).headers().authorization,undefined);
        await expect(page.locator("h2")).toHaveCount(0);
        // Give the fallback timer a turn while anonymous discovery is blocked.
        await page.evaluate(() => new Promise(resolve => setTimeout(resolve,0)));
        if (action === "navigate") await page.evaluate(() => {
          history.pushState({},"","/hello");
          void (window as any).BetterPortalEmbed.sync();
        });
        if (action === "unmount") await page.evaluate(() =>
          (window as any).BetterPortalEmbed.unmount(document.getElementById("primary")));
      } finally { resolve(); }
      await expect(page.locator("#widget .bp-status button")).toBeVisible();
      if (action === "redirect") await expect(page.locator("#primary input[name=username]")).toBeVisible();
      if (action === "navigate") await expect(page.locator("#primary h1")).toHaveText("Hello Sam");
      assert.equal(page.url(),website + (action === "redirect" ? "/login?action=logout" : action === "navigate" ? "/hello" : "/private"));
      assert.equal(calls.filter(s => s === "GET /base/login?action=logout").length,action === "redirect" ? 1 : 0);
      assert.equal(writes,1);
      assert.deepEqual(errors,[]);
    });
  }
});

test("rejected refresh clears all private mounts before anonymous discovery finishes", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await fixture(page,main + '<div id="widget" data-bp-embed data-bp-component="summary"></div>');
  await page.addInitScript(() => localStorage.setItem("bp.headers:tenant:app",JSON.stringify({
    authorization:{owner:"signin",value:"Bearer sample",refresh:"/refresh"},
    "x-bp-refresh":{owner:"signin",value:"sample-refresh",scope:"signin"}
  })));
  await page.goto(website + "/private");
  await expect(page.locator("h2")).toHaveCount(2);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let discoveries = 0;
  await page.route(theme+endpoint, async r => {
    discoveries++;
    await wait;
    await r.fallback();
  });
  await page.route(service+"/base/**", r => {
    if (r.request().method() === "OPTIONS") return r.fallback();
    return r.fulfill({status:401,headers:{"access-control-allow-origin":website,
      "access-control-expose-headers":"BP-RemoveHeader",
      ...(r.request().url().endsWith("/refresh") ? {"bp-removeheader":"Authorization, X-BP-Refresh"} : {})}});
  });
  try {
    await page.evaluate(() => { void (window as any).BetterPortalEmbed.refresh(document.getElementById("primary")); });
    await expect.poll(() => discoveries).toBe(1);
    await expect(page.locator("h2")).toHaveCount(0);
  } finally { release(); }
  await expect(page.locator(".bp-status button")).toHaveText(["Sign in","Sign in"]);
  assert.equal(discoveries,1);
});

test("a rejected scheduled refresh runs anonymous discovery only once", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const {calls} = await fixture(page,main);
  await page.clock.install({time:new Date("2026-01-01T10:00:00Z")});
  await page.clock.pauseAt(new Date("2026-01-01T10:00:01Z"));
  await page.addInitScript(() => localStorage.setItem("bp.headers:tenant:app",JSON.stringify({
    authorization:{owner:"signin",value:"Bearer sample",refresh:"/refresh",expires:Math.floor(Date.now()/1000)+40,refreshBefore:30},
    "x-bp-refresh":{owner:"signin",value:"sample-refresh",scope:"signin"}
  })));
  await page.route(service+"/base/refresh", r => r.request().method()==="OPTIONS" ? r.fallback() :
    r.fulfill({status:401,headers:{"access-control-allow-origin":website,
      "access-control-expose-headers":"BP-RemoveHeader","bp-removeheader":"Authorization, X-BP-Refresh"}}));
  await page.goto(website + "/private");
  await expect(page.locator("h2")).toHaveText("Signed in");
  const count = () => calls.filter(path => path === "GET " + endpoint).length;
  assert.equal(count(),2);
  await page.clock.fastForward(11000);
  await expect.poll(count).toBe(3);
  await page.clock.runFor(100);
  await expect(page.locator(".bp-status button")).toHaveText("Sign in");
  await page.clock.fastForward(45000);
  await page.waitForTimeout(100);
  assert.equal(count(),3);
});

test("hash links scroll inside the owning view without reloading or stealing another history", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const {calls} = await fixture(page,main+'<div id="widget" data-bp-embed data-bp-component="card"></div>');
  await page.route(service+"/base/action**", r => r.fulfill({headers:{"access-control-allow-origin":website},
    contentType:"text/html",body:'<a href="#">Empty</a><a href="#missing">Missing</a><a href="#%">Malformed</a><a href="#section%201">Jump</a><div style="height:1100px"></div><h2 id="section 1">Target</h2>'}));
  await page.goto(website + "/action");
  const primary = page.locator("#primary"), widget = page.locator("#widget");
  await expect(widget.getByText("Jump")).toBeVisible();
  const before = calls.length;
  const entries = await page.evaluate(() => history.length);
  for (const label of ["Empty","Missing","Malformed"]) {
    await widget.getByText(label).click();
    assert.equal(page.url(),website+"/action");
    assert.equal(await page.evaluate(() => history.length),entries);
  }
  await widget.getByText("Jump").click();
  await expect(widget.locator("h2")).toBeInViewport();
  assert.equal(page.url(),website+"/action");
  await primary.getByText("Jump").click();
  await expect(primary.locator("h2")).toBeInViewport();
  assert.equal(page.url(),website+"/action#section%201");
  await page.evaluate(() => { location.hash = ""; window.scrollTo(0,0); });
  await expect(primary.locator("h2")).not.toBeInViewport();
  await page.evaluate(() => { location.hash = "section%201"; });
  await expect(primary.locator("h2")).toBeInViewport();
  assert.equal(calls.length,before);
});

test("downloads honor the explicit name, disposition, and controller lifetime", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await fixture(page,main);
  await page.route(service+"/base/action", r => r.fulfill({headers:{"access-control-allow-origin":website},
    contentType:"text/html",body:'<a hx-download="/hello" download="custom.csv">Custom</a>' +
      '<a hx-download="/hello">Report</a><a href="/orders/43">Next</a>'}));
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let count = 0;
  await page.route(service+"/base/hello", async r => {
    if (r.request().method()==="OPTIONS") return r.fallback();
    count++;
    if (count === 4) await wait;
    await r.fulfill({headers:{"access-control-allow-origin":website,"access-control-expose-headers":"Content-Disposition",
      "content-disposition":count===3 ? "attachment; filename*=UTF-8''new%20report.csv" : 'attachment; filename="report.csv"'},
      contentType:"text/csv", body:"ok"});
  });
  await page.goto(website + "/action");
  const panel = page.locator("#primary");
  for (const [label,name] of [["Custom","custom.csv"],["Report","report.csv"],["Report","new report.csv"]]) {
    const [download] = await Promise.all([page.waitForEvent("download",{timeout:5000}),panel.getByText(label).click()]);
    assert.equal(download.suggestedFilename(),name);
  }
  await panel.getByText("Report").click();
  await expect.poll(() => count).toBe(4);
  await panel.getByText("Next").click();
  await expect(panel.locator("h1")).toHaveText("Order 43");
  release();
  await page.waitForTimeout(100);
  await expect(panel.locator(".bp-status")).toBeEmpty();
});

test("BPRoute status selection prefers exact, then tens, hundreds and fallback", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await fixture(page,main);
  const statuses = [404,409,422,503];
  await page.route(service+"/base/action", r => r.fulfill({headers:{"access-control-allow-origin":website},
    contentType:"text/html",body:statuses.map(s =>
      '<bp-route data-bp-route data-bp-mode="embed" hx-get="/orders/'+s+'" hx-trigger="load" hx-swap="none" hx-target="this">' +
      ["error","status:4xx","status:40x","status:404"].map(key =>
        '<template data-bp-route-state="'+key+'"><b>'+key+'</b></template>').join("") + '</bp-route>').join("")}));
  await page.route(service+"/base/orders/**", r => r.request().method()==="OPTIONS" ? r.fallback() :
    r.fulfill({status:Number(r.request().url().split("/").pop()),headers:{"access-control-allow-origin":website},contentType:"text/html",body:"Error"}));
  await page.goto(website + "/action");
  await expect(page.locator("bp-route b")).toHaveText(["status:404","status:40x","status:4xx","error"]);
});

test("a stalled stylesheet times out and a fresh link can recover", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await fixture(page,main);
  await page.clock.install();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/website.css*",async r => { await wait; await r.abort(); });
  await page.goto(website + "/action",{waitUntil:"domcontentloaded"});
  const panel = page.locator("#primary");
  await expect(panel.locator("link")).toHaveCount(1);
  await page.clock.fastForward(21000);
  await expect(panel.locator("link")).toHaveCount(0);
  await expect(panel.locator(".bp-status")).toContainText("Retry");
  release();
  await page.unroute("**/website.css*");
  await panel.getByRole("button",{name:"Retry",exact:true}).click();
  await expect(panel.locator("b")).toHaveText("Saved once");
});

test("a late primary GET cannot replace a newer in-flight navigation", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await fixture(page,main);
  await page.route(service+"/base/action", r => r.fulfill({headers:{"access-control-allow-origin":website},
    contentType:"text/html",body:'<button hx-get="/hello" hx-target="#bp-main">Old</button><a href="/orders/43">New</a>'}));
  let finishOld!: () => void, finishNew!: () => void;
  const old = new Promise<void>(resolve => { finishOld = resolve; });
  const newer = new Promise<void>(resolve => { finishNew = resolve; });
  await page.route(service+"/base/hello", async r => { await old; await r.fallback(); });
  await page.route(service+"/base/orders/43", async r => { await newer; await r.fallback(); });
  await page.goto(website + "/action");
  const panel = page.locator("#primary");
  await Promise.all([page.waitForRequest(service+"/base/hello"),panel.getByText("Old").click()]);
  await Promise.all([page.waitForRequest(service+"/base/orders/43"),panel.getByText("New").click()]);
  const replied = page.waitForResponse(service+"/base/hello");
  finishOld();
  await replied;
  await page.waitForTimeout(100);
  finishNew();
  await expect(panel.locator("h1")).toHaveText("Order 43");
  assert.equal(page.url(),website+"/invoices/43");
});
