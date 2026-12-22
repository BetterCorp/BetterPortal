import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { connect } from "../src/plugins/service-betterportal-theme-embedded/session.js";

const endpoint = "https://theme.test/.well-known/bp/embed/v1";
const service = "https://service.test";
const start = 1_800_000_000;
const entry = {owner:"auth", value:"Bearer initial", expires:start + 10, refresh:"/renew", refreshBefore:5};
const initialStore = {
  authorization:entry,
  "x-bp-refresh":{owner:"auth", value:"renewal", scope:"auth"}
};

function snapshot(authenticated: boolean) {
  const page = (path: string) => ({
    id:path, href:path, servicePath:path, serviceBaseUrl:service,
    serviceId:"auth", methods:["GET","POST"]
  });
  return Response.json({
    version:1, tenantId:"tenant", appId:"app", authServiceId:"auth", authBaseUrl:service, authenticated,
    routes:[page("/login"), ...(authenticated ? [page("/account"), {...page("/items"), serviceId:"items"}] : [])]
  });
}

function browser(t: TestContext, entries = {}) {
  t.mock.timers.enable({apis:["Date", "setTimeout"], now:start * 1000});
  let store = JSON.stringify(entries);
  const localStorage = { getItem: () => store, setItem: (_key: string, value: string) => { store = value; } };
  for (const [key, value] of Object.entries({localStorage, window:new EventTarget()})) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {configurable:true, value});
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  return () => JSON.parse(store);
}

test("accepted sign-in survives discovery failure and retries only the snapshot", async t => {
  const stored = browser(t);
  const accepted = new Response("Accepted", {headers:{
    "bp-setheader":"Authorization=Bearer signed; expires=" + (start + 8),
    "hx-location":"/account"
  }});
  let writes = 0, discoveries = 0, invalidations = 0;
  t.mock.method(globalThis, "fetch", async (input: URL | string, init: RequestInit) => {
    if (String(input) !== endpoint) {
      writes++;
      return accepted;
    }
    const token = new Headers(init.headers).get("authorization");
    if (++discoveries === 1) return new Response(null, {status:503});
    return snapshot(token === "Bearer signed");
  });
  const session = await connect(endpoint, snapshot(false), () => { invalidations++; });
  const scope = new AbortController();
  session.listen(scope.signal);

  const response = await session.request(new URL("/login", service), {method:"POST"});
  assert.equal(response, accepted);
  assert.equal(response.headers.get("hx-location"), "/account");
  assert.equal(await response.text(), "Accepted");
  assert.equal(stored().authorization.value, "Bearer signed");
  assert.equal(invalidations, 1);
  assert.deepEqual(session.config.routes, []);

  await Promise.all([session.ready(), session.ready()]);
  assert.equal(discoveries, 2);
  assert.equal(session.config.authenticated, true);
  t.mock.timers.tick(8000);
  await setImmediate();
  assert.equal(discoveries, 3);
  assert.equal(invalidations, 2);
  assert.equal(session.config.authenticated, false);
  assert.equal(writes, 1);
  scope.abort();
});

for (const outcome of ["success","refusal","offline"]) {
  test("unmount cancels pending scheduled renewal (" + outcome + ") and a later mount can renew", async t => {
    const stored = browser(t, initialStore);
    const pending = Promise.withResolvers<Response>();
    let renewSignal: AbortSignal | undefined;
    let discoveries = 0, invalidations = 0, renewals = 0;
    const renewed = () => new Response(null, {headers:{"bp-setheader":"Authorization=Bearer renewed"}});
    t.mock.method(globalThis, "fetch", async (input: URL | string, init: RequestInit) => {
      if (String(input) === endpoint) {
        discoveries++;
        return snapshot(true);
      }
      if (++renewals === 1) {
        renewSignal = init.signal ?? undefined;
        return pending.promise;
      }
      return renewed();
    });
    const session = await connect(endpoint, snapshot(false), () => { invalidations++; });
    const first = new AbortController();
    session.listen(first.signal);
    t.mock.timers.tick(5000);
    assert.equal(renewals, 1);
    first.abort();
    if (outcome === "success") pending.resolve(renewed());
    else if (outcome === "refusal") pending.resolve(new Response(null, {status:401, headers:{"bp-removeheader":"Authorization"}}));
    else pending.reject(Error("offline"));
    await setImmediate();
    assert.equal(renewSignal?.aborted, true);
    t.mock.timers.tick(20000);
    await setImmediate();
    assert.equal(invalidations, 0);
    assert.equal(discoveries, 1);
    assert.deepEqual(stored(), initialStore);

    // Reuse the same website session with a fresh listener and valid credentials.
    localStorage.setItem("bp.headers:tenant:app", JSON.stringify({...initialStore,
      authorization:{...entry, expires:start + 35}}));
    const next = new AbortController();
    session.listen(next.signal);
    await session.ready();
    t.mock.timers.tick(5000);
    await setImmediate();
    assert.equal(renewals, 2);
    assert.equal(invalidations, 1);
    assert.equal(stored().authorization.value, "Bearer renewed");
    next.abort();
  });
}

for (const permitted of [true, false]) {
  test("401 renewal rechecks discovery before one authorized read retry, permitted=" + permitted, async t => {
    browser(t, initialStore);
    const requester = {} as HTMLElement;
    const invalidations: Array<HTMLElement | undefined> = [];
    const traffic: Array<[string,string | null]> = [];
    let renewed = false;
    t.mock.method(globalThis, "fetch", async (input: URL | string, init: RequestInit) => {
      const token = new Headers(init.headers).get("authorization");
      traffic.push([String(input), token]);
      if (String(input) === endpoint) return snapshot(!renewed || permitted);
      if (String(input) === service + "/renew") {
        renewed = true;
        return new Response(null, {headers:{"bp-setheader":"Authorization=Bearer latest"}});
      }
      return renewed ? new Response("Authorized") : new Response(null, {status:401});
    });
    const session = await connect(endpoint, snapshot(false), except => { invalidations.push(except); });
    const scope = new AbortController();
    session.listen(scope.signal);
    const url = new URL("/account", service);
    const result = session.request(url, {method:"GET"}, requester);
    if (permitted) assert.equal(await (await result).text(), "Authorized");
    else await assert.rejects(result, /unavailable/);
    const expected = [
      [endpoint, "Bearer initial"], [url.href, "Bearer initial"],
      [service + "/renew", "Bearer initial"], [endpoint, "Bearer latest"]
    ];
    if (permitted) expected.push([url.href, "Bearer latest"]);
    assert.deepEqual(traffic, expected);
    assert.deepEqual(invalidations, [permitted ? requester : undefined]);
    assert.equal(session.config.authenticated, permitted);
    scope.abort();
  });
}

test("a write is never renewed or replayed on a 401 and an unauthorized GET stops after one retry", async t => {
  browser(t, initialStore);
  const traffic: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL | string, init: RequestInit) => {
    if (String(input) === endpoint) return snapshot(true);
    traffic.push((init.method ?? "GET") + " " + new URL(input).pathname);
    if (String(input) === service + "/renew") return new Response(null, {headers:{
      "bp-setheader":"Authorization=Bearer latest; refresh=/renew"
    }});
    return new Response(null, {status:401});
  });
  const session = await connect(endpoint, snapshot(false), () => {});
  const scope = new AbortController();
  session.listen(scope.signal);
  const url = new URL("/account", service);
  assert.equal((await session.request(url, {method:"POST"})).status, 401);
  assert.deepEqual(traffic, ["POST /account"]);
  assert.equal((await session.request(url)).status, 401);
  assert.deepEqual(traffic, ["POST /account", "GET /account", "POST /renew", "GET /account"]);
  scope.abort();
});

test("a same-account restore during scheduled renewal retains the rotated credentials", async t => {
  const stored = browser(t, initialStore);
  const pending = Promise.withResolvers<Response>();
  const discoveries: Array<string | null> = [];
  let invalidations = 0;
  t.mock.method(globalThis, "fetch", async (input: URL | string, init: RequestInit) => {
    if (String(input) !== endpoint) return pending.promise;
    discoveries.push(new Headers(init.headers).get("authorization"));
    return snapshot(true);
  });
  const session = await connect(endpoint, snapshot(false), () => { invalidations++; });
  const scope = new AbortController();
  session.listen(scope.signal);
  t.mock.timers.tick(5000);
  window.dispatchEvent(Object.assign(new Event("pageshow"), {persisted:true}));
  await session.ready();
  pending.resolve(new Response(null, {headers:{"bp-setheader":"Authorization=Bearer rotated"}}));
  await setImmediate();
  assert.equal(stored().authorization.value, "Bearer rotated");
  assert.deepEqual(discoveries, ["Bearer initial","Bearer initial","Bearer rotated"]);
  assert.equal(invalidations, 2);
  assert.equal(session.config.authenticated, true);
  scope.abort();
});

test("a refused 401 renewal clears private routes and returns the original denial once", async t => {
  const stored = browser(t, initialStore);
  const denied = new Response(null, {status:401});
  let invalidations = 0, reads = 0;
  t.mock.method(globalThis, "fetch", async (input: URL | string, init: RequestInit) => {
    if (String(input) === endpoint) return snapshot(new Headers(init.headers).has("authorization"));
    if (String(input) === service + "/renew") return new Response(null, {
      status:401, headers:{"bp-removeheader":"Authorization, X-BP-Refresh"}
    });
    reads++;
    return denied;
  });
  const session = await connect(endpoint, snapshot(false), () => { invalidations++; });
  const scope = new AbortController();
  session.listen(scope.signal);
  assert.equal(await session.request(new URL("/account", service)), denied);
  assert.equal(session.config.authenticated, false);
  assert.deepEqual(stored(), {});
  assert.equal(invalidations, 1);
  assert.equal(reads, 1);
  scope.abort();
});

test("last unmount discards a pending sign-in snapshot while preserving the original form result", async t => {
  browser(t);
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<AbortSignal>();
  const accepted = new Response(null, {status:204, headers:{"bp-setheader":"Authorization=Bearer signed; expires=" + (start + 8)}});
  let invalidations = 0, discoveries = 0;
  t.mock.method(globalThis, "fetch", async (input: URL | string, init: RequestInit) => {
    if (String(input) !== endpoint) return accepted;
    discoveries++;
    started.resolve(init.signal!);
    return pending.promise;
  });
  const session = await connect(endpoint, snapshot(false), () => { invalidations++; });
  const scope = new AbortController();
  session.listen(scope.signal);
  const response = session.request(new URL("/login", service), {method:"POST"});
  const signal = await started.promise;
  const before = session.config;
  scope.abort();
  assert.equal(signal.aborted, true);
  pending.resolve(snapshot(true));
  assert.equal(await response, accepted);
  t.mock.timers.tick(20000);
  await setImmediate();
  assert.equal(session.config, before);
  assert.equal(invalidations, 0);
  assert.equal(discoveries, 1);
});

test("a same-account restore does not lose a concurrently accepted sign-in", async t => {
  const stored = browser(t);
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<Response>();
  let writes = 0;
  t.mock.method(globalThis, "fetch", async (input: URL | string, init: RequestInit) => {
    if (String(input) === endpoint) return snapshot(new Headers(init.headers).has("authorization"));
    writes++;
    started.resolve();
    return pending.promise;
  });
  const session = await connect(endpoint, snapshot(false), () => {});
  const scope = new AbortController();
  session.listen(scope.signal);
  const response = session.request(new URL("/login", service), {method:"POST"});
  await started.promise;
  window.dispatchEvent(Object.assign(new Event("pageshow"), {persisted:true}));
  await session.ready();
  const accepted = new Response(null, {status:204, headers:{
    "bp-setheader":"Authorization=Bearer signed", "hx-location":"/account"
  }});
  pending.resolve(accepted);
  assert.equal(await response, accepted);
  assert.equal(stored().authorization.value, "Bearer signed");
  assert.equal(session.config.authenticated, true);
  assert.equal(writes, 1);
  scope.abort();
});

test("same-session discovery preserves an accepted write to a still-permitted app service", async t => {
  const stored = browser(t, initialStore);
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<Response>();
  let writes = 0;
  t.mock.method(globalThis, "fetch", async (input: URL | string) => {
    if (String(input) === endpoint) return snapshot(true);
    writes++;
    started.resolve();
    return pending.promise;
  });
  const session = await connect(endpoint, snapshot(false), () => {});
  const scope = new AbortController();
  session.listen(scope.signal);
  const response = session.request(new URL("/items", service), {method:"POST"});
  await started.promise;
  window.dispatchEvent(Object.assign(new Event("pageshow"), {persisted:true}));
  await session.ready();
  const accepted = new Response(null, {status:204, headers:{"bp-setheader":"X-Item=7; scope=true"}});
  pending.resolve(accepted);
  assert.equal(await response, accepted);
  assert.equal(stored()["x-item"].value, "7");
  assert.equal(stored()["x-item"].owner, "items");
  assert.equal(writes, 1);
  scope.abort();
});
