import assert from "node:assert/strict";
import test from "node:test";
import * as av from "anyvali";
import { H3, HTTPError } from "h3";
import { STATUS_CODES } from "node:http";
import { createBetterPortalApp, createStreamHandler, publicError } from "../src/index.js";
import { emitRouteRuntime } from "../src/codegen/emitter.js";
import { statusService } from "./helpers/statusService.js";

const message = "Choose another name.";
const code = "profile.name_taken";
const body = { error: message, publicError: { code, message } };
const onSubmit = () => publicError(422, code, message);

test("the generated route runtime re-exports the package helper", () => {
  const runtime = emitRouteRuntime({
    routes: [], shellFragments: [], dependencyAliases: {}, generatedDir: ".bp-generated",
    pluginImportPath: "../index.js", pluginExports: [], pluginLifecycleOverrides: []
  });
  assert.ok(runtime.includes('export { publicError } from "@betterportal/framework";'));
});

test("direct handlers opt in and ordinary responses keep their original shape", async () => {
  const app = createBetterPortalApp();
  app.get("/", () => publicError(409, code, message));
  app.get("/raw", () => new Response("Original", { status: 409 }));
  const response = await app.fetch(new Request("https://service.test/"));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), body);
  const raw = await app.fetch(new Request("https://service.test/raw"));
  assert.equal(raw.status, 409);
  assert.equal(await raw.text(), "Original");
});

test("typed handlers retain explicit errors through JSON and configured views", async () => {
  const service = statusService({ onSubmit, renderPublicError(data) {
    assert.deepEqual(data, { status: 422, code, message });
    return "Choose another name.";
  } });
  const response = await service.request("application/json");
  assert.equal(response.status, 422);
  assert.deepEqual(await response.json(), body);
  for (const accept of ["text/html", "text/html; fragment=body.errors"]) {
    const page = await service.request(accept);
    assert.equal(page.status, 422);
    assert.match(await page.text(), /Choose another name/);
  }
  const fallback = await statusService({ onSubmit, statusRenderer: false }).request("text/html");
  assert.equal(fallback.status, 422);
  assert.match(fallback.headers.get("content-type")!, /text\/html; mode=status/);
  const html = await fallback.text();
  assert.ok(html.includes(message) && html.includes(code));
});

test("default HTML renders public fields as text", async () => {
  const app = createBetterPortalApp();
  app.get("/", () => publicError(409, code, "Choose A & B < C."));
  const response = await app.fetch(new Request("https://service.test/", { headers: { accept: "text/html" } }));
  assert.equal(response.status, 409);
  assert.match(response.headers.get("content-type")!, /^text\/html/);
  const html = await response.text();
  assert.match(html, /Choose A &amp; B &lt; C\./);
  assert.ok(html.includes(code));
});

function failingStream(fail: () => never) {
  return createStreamHandler({ item: av.string() }, async function* () {
    yield "first";
    fail();
  });
}

test("buffered streams discard partial data and use the public JSON and status view contracts", async () => {
  for (const app of [new H3(), createBetterPortalApp()]) {
    const service = statusService({ app, stream: failingStream(onSubmit), renderPublicError(data) {
      assert.deepEqual(data, { status: 422, code, message });
      return "Custom validation view";
    } });
    const response = await service.request("application/json");
    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), body);
    for (const query of ["", "?_f=body.errors", "?_c=errors"]) {
      const page = await service.request("text/html", query);
      assert.equal(page.status, 422);
      assert.ok(page.headers.get("content-type")?.includes(query ? "mode=fragment" : "mode=status"));
      assert.equal(await page.text(), "Custom validation view");
    }
  }
  const fallback = await statusService({ stream: failingStream(onSubmit) }).request("text/html");
  assert.equal(fallback.status, 422);
  const html = await fallback.text();
  assert.ok(html.includes(message) && html.includes(code));
});

test("unexpected buffered failures with status fields stay generic", async t => {
  t.mock.method(console, "error", () => {});
  const fail = () => { throw Object.assign(new Error("Internal detail"), { status: 409, statusCode: 409 }); };
  for (const service of [statusService({ onSubmit: fail }), statusService({ stream: failingStream(fail) })]) {
    const json = await service.request("application/json");
    assert.equal(json.status, 500);
    assert.deepEqual(await json.json(), { error: "Internal Server Error" });
    const html = await service.request("text/html");
    assert.equal(html.status, 500);
    assert.equal(await html.text(), "Internal Server Error");
  }
});

test("successful streams still return buffered data or a summary and end frame", async () => {
  const stream = createStreamHandler({ item: av.string(), summary: av.int() }, async function* () {
    yield "first";
    return 1;
  });
  const service = statusService({ stream });
  const json = await service.request("application/json");
  assert.equal(json.status, 200);
  assert.deepEqual(await json.json(), { items: ["first"], summary: 1 });
  const ndjson = await service.request("application/x-ndjson");
  assert.deepEqual((await ndjson.text()).trim().split("\n").map(line => JSON.parse(line)), [
    { kind: "item", data: "first" }, { kind: "summary", data: 1 }, { kind: "end", count: 1 }
  ]);
});

test("NDJSON and SSE retain one terminal error frame and omit private text", async () => {
  for (const fail of [onSubmit, () => { throw new Error("Internal detail"); }]) {
    const service = statusService({ stream: failingStream(fail) });
    const frame = { kind: "error", error: "stream_failed", message: fail === onSubmit ? message : "Stream failed" };
    const ndjson = await service.request("application/x-ndjson");
    assert.equal(ndjson.status, 200);
    assert.deepEqual((await ndjson.text()).trim().split("\n").map(line => JSON.parse(line)), [
      { kind: "item", data: "first" }, frame
    ]);
    const sse = await service.app.fetch(new Request("https://service.test/save/__sse", { headers: { accept: "text/event-stream" } }));
    assert.equal(sse.status, 200);
    const events = await sse.text();
    assert.deepEqual([...events.matchAll(/^event: *(\w+)/gm)].map(match => match[1]), ["item", "error"]);
    assert.ok(events.includes(JSON.stringify(frame)));
    assert.ok(!events.includes("Internal detail"));
  }
});

test("unexpected errors and invalid public fields are generic and logged internally", async t => {
  const logged = t.mock.method(console, "error", () => {});
  for (const fail of [
    () => { throw new Error("Internal detail"); },
    () => publicError(200, code, message),
    () => publicError(400, "invalid", message),
    () => publicError(400, code, "x".repeat(257)),
    () => publicError(400, code, " ")
  ]) {
    const response = await statusService({ onSubmit: fail }).request("application/json");
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "Internal Server Error" });
  }
  assert.equal(logged.mock.callCount(), 5);
});

test("legacy status renderers only receive the method response", async () => {
  const calls: unknown[] = [];
  const render = (data: { message: string }) => {
    calls.push(data);
    return data.message;
  };
  const legacy = statusService({ render, onSubmit });
  for (const accept of ["text/html", "text/html; fragment=body.errors"]) {
    const response = await legacy.request(accept);
    assert.equal(response.status, 422);
    const html = await response.text();
    assert.ok(html.includes(message) && html.includes(code));
  }
  assert.deepEqual(calls, []);
  const ordinary = statusService({ render, renderPublicError: () => assert.fail("ordinary response") });
  assert.equal((await ordinary.request("text/html")).status, 422);
  assert.deepEqual(calls, [{ message: "Choose a different related record." }]);
});

function pause(): never {
  throw new HTTPError({
    status: 429, message: "Internal capacity detail", statusText: "Capacity detail",
    data: { note: "internal" }, headers: { "Retry-After": "30", "Content-Type": "text/html" }
  });
}

async function assertPaused(response: Response) {
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "30");
  assert.match(response.headers.get("content-type")!, /^application\/json/);
  assert.deepEqual(await response.json(), { error: "Too Many Requests" });
}

test("intentional H3 status and protocol headers survive handlers, policies and middleware", async () => {
  const app = createBetterPortalApp();
  app.use("/middleware", pause);
  app.use("/pass", (_event, next) => next());
  app.get("/direct", pause);
  app.on("GET", "/other", pause);
  app.get("/policy", () => "unused", { middleware: [pause] });
  app.get("/pass", () => new Response("success", { status: 201 }));
  for (const path of ["middleware", "direct", "other", "policy"]) {
    await assertPaused(await app.fetch(new Request("https://service.test/" + path)));
  }
  const success = await app.fetch(new Request("https://service.test/pass"));
  assert.equal(success.status, 201);
  assert.equal(await success.text(), "success");
  const html = await app.fetch(new Request("https://service.test/direct", { headers: { accept: "text/html" } }));
  assert.equal(html.status, 429);
  assert.equal(await html.text(), STATUS_CODES[429]);
});

test("returned H3 errors and route misses use safe standard text", async () => {
  const app = createBetterPortalApp();
  app.all("/limited", () => HTTPError.status(405, "Method restricted", { headers: { Allow: "POST" } }));
  const limited = await app.fetch(new Request("https://service.test/limited"));
  assert.equal(limited.status, 405);
  assert.equal(limited.headers.get("allow"), "POST");
  assert.deepEqual(await limited.json(), { error: "Method Not Allowed" });
  const missing = await app.fetch(new Request("https://service.test/missing"));
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "Not Found" });
});

test("plain H3 hosts and BetterPortal apps handle method errors consistently", async () => {
  for (const app of [new H3(), createBetterPortalApp()]) {
    const service = statusService({ app, onSubmit: pause });
    await assertPaused(await service.request("application/json"));
  }
});

test("unknown exceptions outside verb wrappers stay generic", async t => {
  const logged = t.mock.method(console, "error", () => {});
  const app = createBetterPortalApp();
  app.use(() => { throw new Error("Policy failed"); });
  app.all("/", () => "unused");
  const response = await app.fetch(new Request("https://service.test/"));
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "Internal Server Error" });
  assert.equal(logged.mock.callCount(), 1);
});
