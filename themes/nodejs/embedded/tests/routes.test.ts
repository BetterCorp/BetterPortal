import assert from "node:assert/strict";
import test from "node:test";
import {
  destination, pageUrl, serviceRoute, type Route, type Snapshot
} from "../src/plugins/service-betterportal-theme-embedded/routes.js";

const website = "https://shop.example";
const serviceBaseUrl = "https://content.example/base";
const page = { dataset: {} } as HTMLElement;
const route = (href: string, servicePath: string, fixedParams?: Record<string, string>): Route =>
  ({ id: href, serviceId: "catalog", href, servicePath, serviceBaseUrl, fixedParams });
const scope = (...routes: Route[]): Snapshot =>
  ({ version: 1, tenantId: "tenant", appId: "app", authenticated: false, routes });

test.before(() => Object.defineProperty(globalThis, "location", { configurable: true, value: new URL(website) }));
test.after(() => Reflect.deleteProperty(globalThis, "location"));

test("nested queries and literal colons round-trip without losing encoding or consuming unrelated parameters", () => {
  const query = "?next=/search?q=tea&sort=created:desc&literal=%3Atype&url=https%3A%2F%2Fexample.org";
  const configured = route("/catalog", "/items" + query);
  const snapshot = scope(route("/other", "/items"), configured);
  const { target } = destination(snapshot, page, new URL(website + "/catalog?tag=a%20b&tag=c"));
  assert.equal(target.href, serviceBaseUrl + "/items" + query + "&tag=a%20b&tag=c");
  const mapped = pageUrl(snapshot, target)!;
  assert.equal(mapped.href, website + "/catalog" + target.search);
  assert.equal(destination(snapshot, page, mapped).target.href, target.href);
  target.searchParams.set("next", "/search?q=coffee");
  assert.equal(pageUrl(snapshot, target)?.pathname, "/other");
});

test("whole-value query bindings select fixed and dynamic pages in both directions", () => {
  const template = "/items?next=/search?q=tea&sort=created:desc&kind=:type&literal=%3Atype";
  const snapshot = scope(route("/catalog/:type", template), route("/fixed", template, { type: "a+b" }));
  const fixed = destination(snapshot, page, new URL(website + "/fixed?kind=wrong")).target;
  assert.equal(fixed.search, "?next=/search?q=tea&sort=created:desc&kind=a%2Bb&literal=%3Atype");
  assert.equal(pageUrl(snapshot, fixed)?.pathname, "/fixed");
  const dynamic = destination(snapshot, page, new URL(website + "/catalog/green%20tea")).target;
  assert.equal(dynamic.searchParams.get("kind"), "green tea");
  assert.equal(pageUrl(snapshot, dynamic)?.pathname, "/catalog/green%20tea");
  dynamic.searchParams.set("literal", "green tea");
  assert.equal(pageUrl(snapshot, dynamic), undefined);
});

test("fragment query bindings keep their selector and reject a different nested value", () => {
  const assignment = route("fragment:summary", "/items?next=/search?q=tea&k=:type&_f=embedded.summary");
  const snapshot = scope(assignment);
  const element = { dataset: { bpFragment: "summary", bpParams: JSON.stringify({ type: "iced tea" }) } } as HTMLElement;
  const { target } = destination(snapshot, element, new URL(website));
  assert.equal(target.search, "?next=/search?q=tea&k=iced%20tea&_f=embedded.summary");
  assert.equal(serviceRoute(snapshot, target, "GET"), assignment);
  target.searchParams.set("next", "/search?q=coffee");
  assert.equal(serviceRoute(snapshot, target, "GET"), undefined);
});

test("reverse navigation only ranks pages while requests can also match API and fragment mounts", () => {
  const api: Route = { ...route("/api", "/items"), kind: "api" };
  const fragment: Route = { ...route("fragment:card", "/items?_f=card"), kind: "fragment" };
  const catalog = route("/catalog", "/items");
  const target = new URL(serviceBaseUrl + "/items?tag=green%20tea#results");
  for (const snapshot of [scope(api, catalog), scope(catalog, api)]) {
    assert.equal(pageUrl(snapshot, target)?.href, website + "/catalog?tag=green%20tea#results");
  }
  assert.equal(pageUrl(scope(api), target), undefined);
  assert.equal(serviceRoute(scope(api), target, "GET"), api);
  target.search = "?_f=card";
  const snapshot = scope(fragment, api, catalog);
  assert.equal(serviceRoute(snapshot, target, "GET"), fragment);
  assert.equal(pageUrl(snapshot, target), undefined);
  assert.equal(pageUrl(scope(fragment, api), target), undefined);
  for (const suffix of ["?_c=card", "/__sse"]) {
    assert.equal(pageUrl(snapshot, new URL(serviceBaseUrl + "/items" + suffix)), undefined);
  }
});

test("repeated service query constraints match the entire group for pages and assigned fragments", () => {
  const report = route("/reports", "/items?tag=a%20b&%74ag=c");
  const assignment = route("fragment:card", "/items?tag=a%20b&tag=c&_f=embedded.card");
  for (const mount of [report, assignment]) {
    const snapshot = scope(mount);
    const el = mount === report ? page : { dataset: { bpFragment: "card" } } as HTMLElement;
    const { target } = destination(snapshot, el, new URL(website + "/reports?tag=c&tag=wrong&sort=date"));
    assert.deepEqual(target.searchParams.getAll("tag"), ["a b", "c"]);
    assert.equal(serviceRoute(snapshot, target, "GET"), mount);
    if (mount === report) assert.equal(pageUrl(snapshot, target)?.href, website + "/reports" + target.search);
    target.searchParams.delete("tag");
    target.searchParams.append("tag", "c");
    assert.equal(serviceRoute(snapshot, target, "GET"), undefined);
    target.searchParams.append("tag", "a b");
    assert.equal(serviceRoute(snapshot, target, "GET"), mount);
    target.searchParams.append("tag", "wrong");
    assert.equal(serviceRoute(snapshot, target, "GET"), undefined);
  }
});

test("repeated keys bind dynamic values independently of literals and fixed parameters", () => {
  const configured = route("/reports/:type", "/items?tag=public&tag=:type&tag=:fixed", { fixed: "sales" });
  const snapshot = scope(configured);
  const target = destination(snapshot, page, new URL(website + "/reports/green%20tea?tag=public")).target;
  assert.equal(pageUrl(snapshot, target)?.pathname, "/reports/green%20tea");
  target.searchParams.delete("tag", "sales");
  assert.equal(serviceRoute(snapshot, target, "GET"), undefined);
});

test("identical configured query pairs survive a partial website query and a reload", () => {
  const snapshot = scope(route("/reports", "/items?tag=a&tag=a"));
  const target = destination(snapshot, page, new URL(website + "/reports?tag=a")).target;
  assert.equal(target.search, "?tag=a&tag=a");
  assert.equal(destination(snapshot, page, pageUrl(snapshot, target)!).target.href, target.href);
});

test("repeated keys reserve path and query bindings before assigning the remaining value", () => {
  for (const template of ["/items/:b?tag=:a&tag=:b", "/items/x?tag=:a&tag=:b&id=:b"]) {
    const snapshot = scope(route("/reports/:a/:b", template));
    for (const tags of ["tag=x&tag=y", "tag=y&tag=x"]) {
      const target = new URL(serviceBaseUrl + "/items/x?" + tags + "&id=x");
      assert.equal(pageUrl(snapshot, target)?.pathname, "/reports/y/x");
    }
  }
});

test("repeated groups agree on shared parameters across keys", () => {
  const snapshot = scope(route("/reports/:a/:b/:c", "/items?tag=:a&tag=:b&other=:b&other=:c"));
  const target = new URL(serviceBaseUrl + "/items?tag=y&tag=x&other=z&other=y");
  assert.equal(pageUrl(snapshot, target)?.pathname, "/reports/x/y/z");
  target.search = "?tag=y&tag=x&other=z&other=w";
  assert.equal(serviceRoute(snapshot, target, "GET"), undefined);
});
