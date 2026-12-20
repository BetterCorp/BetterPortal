import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { WebhookDelivery, allowedWebhookUrl, secureWebhookFetch, type WebhookDeliveryOptions } from "../src/runtime/webhookDelivery.js";
import { uuidv7 } from "../src/runtime/uuid.js";

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "bp-delivery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const scope = { tenantId: uuidv7(), appId: uuidv7(), serviceId: uuidv7(), eventId: "item.changed" };
  const target = { ...scope, id: uuidv7(), createdAt: new Date().toISOString(),
    url: "https://receiver.example/hook", secret: uuidv7(), revision: uuidv7(), enabled: true, maxAttempts: 10 };
  const event = { ...scope, payload: { item: "sensitive" }, idempotencyKey: "event-key" };
  let now = Date.now();
  const options: WebhookDeliveryOptions = {
    directory, now: () => now, authorize: async (_, __, ___, payload) => ({ target, payload }),
    transport: async () => new Response(null, { status: 202 }),
    onError: error => { throw error; }
  };
  return {
    target, event, directory, tick: (minutes: number) => now += minutes * 60_000,
    create: (extra: Partial<WebhookDeliveryOptions> = {}) => new WebhookDelivery({ ...options, ...extra })
  };
}

test("replicas publishing the same event share one claim, ID, signed envelope and sanitized history", async t => {
  const { event, target, create, directory } = await setup(t);
  const sent: RequestInit[] = [];
  const replicas = Array.from({ length: 4 }, () => create({ transport: async (_, request) => {
    sent.push(request);
    await sleep(20);
    return new Response(null, { status: 202 });
  } }));
  const ids = await Promise.all(replicas.map(worker => worker.enqueue(target, event)));
  assert.equal(new Set(ids).size, 1);
  await Promise.all(replicas.map(worker => worker.drain()));
  await replicas[0].enqueue(target, event);
  await replicas[0].drain();
  assert.equal(sent.length, 1);
  const headers = new Headers(sent[0].headers);
  const signature = createHmac("sha256", target.secret).update([
    headers.get("x-bp-webhook-timestamp"), ids[0], event.eventId, JSON.stringify(event.payload)
  ].join(".")).digest("hex");
  assert.equal(headers.get("x-bp-webhook-signature"), "sha256=" + signature);
  assert.equal(headers.get("x-bp-webhook-envelope-signature"), "sha256=" + createHmac("sha256", target.secret)
    .update(headers.get("x-bp-webhook-timestamp") + "." + sent[0].body).digest("hex"));
  assert.equal(headers.get("idempotency-key"), ids[0]);
  assert.equal(headers.get("x-bp-webhook-id"), ids[0]);
  const history = await replicas[1].history(target.id);
  assert.equal(history.length, 1);
  assert.equal((history[0] as { httpStatus: number }).httpStatus, 202);
  const dir = join(directory, (await readdir(directory)).find(name => !name.startsWith("."))!);
  assert.equal((await readdir(dir)).filter(name => name.endsWith(".body")).length, 0);
  const index = await readFile(join(dir, "queue.json"), "utf8");
  for (const forbidden of [target.secret, target.url, event.payload.item, event.idempotencyKey]) {
    assert.ok(!index.includes(forbidden));
  }
});

test("backoff survives restarts, gates the whole target and terminates after nine retries", async t => {
  const { event, target, create, tick } = await setup(t);
  const output: string[] = [];
  const worker = () => create({ transport: async (_, request) => {
    output.push(new Headers(request.headers).get("idempotency-key")!);
    throw new Error("sensitive");
  } });
  const first = await worker().enqueue(target, event);
  await worker().drain();
  const second = await worker().enqueue(target, { ...event, idempotencyKey: "later" });
  for (const [i, delay] of [1, 5, 10, 15, 30, 60, 360, 720, 1440].entries()) {
    tick(delay - 0.5);
    await worker().drain();
    assert.equal(output.length, i + 1);
    tick(0.5);
    await worker().drain();
  }
  assert.deepEqual(output, [...Array(10).fill(first), second]);
  const history = await worker().history(target.id);
  assert.deepEqual(history.slice(0, 2).map(item => (item as { state: string }).state), ["retrying", "failed"]);
  assert.ok(!JSON.stringify(history).includes("sensitive"));
  tick(8 * 1440);
  await worker().drain();
  assert.equal(output.length, 11);
  assert.equal((await worker().history(target.id)).length, 1);
});

test("auth outage pauses the target, narrowed grants apply on retry and disable/re-enable cancels old work", async t => {
  const { create, event, target, tick } = await setup(t);
  const sent: unknown[] = [];
  let allowed = false;
  const worker = create({
    authorize: async () => allowed ? { target, payload: {} } : "pause",
    transport: async (_, request) => {
      sent.push(JSON.parse(String(request.body)).payload);
      return new Response(null, { status: 500 });
    }
  });
  await worker.enqueue(target, event);
  await worker.drain();
  tick(1);
  await worker.drain();
  assert.equal(sent.length, 0);
  allowed = true;
  tick(1);
  await worker.drain();
  assert.deepEqual(sent, [{}]);
  target.revision = uuidv7();
  tick(1);
  await worker.drain();
  assert.equal(sent.length, 1);
  assert.deepEqual((await worker.history(target.id)).map(item => (item as { state: string }).state),
    ["cancelled", "retrying", "paused"]);
});

test("stale writer and worker claims recover after a crash", async t => {
  const { create, event, target, tick, directory } = await setup(t);
  const worker = create();
  await worker.enqueue(target, event);
  const dir = join(directory, (await readdir(directory)).find(name => !name.startsWith("."))!);
  const lock = join(dir, ".lock", uuidv7());
  await writeFile(lock, "");
  await utimes(lock, 0, 0);
  const path = join(dir, "queue.json");
  const queue = JSON.parse(await readFile(path, "utf8"));
  queue.claim = { token: "expired", until: tick(1) };
  await writeFile(path, JSON.stringify(queue));
  tick(1);
  await worker.drain();
  assert.equal((await worker.history(target.id)).length, 1);
});

test("service validates target scope and size, and transport accepts only public HTTPS", async t => {
  const { target, create, event } = await setup(t);
  const worker = create();
  await assert.rejects(worker.enqueue(target, { ...event, appId: uuidv7() }), /mismatch/);
  await assert.rejects(worker.enqueue(target, { ...event, payload: "x".repeat(1024 * 1024) }), /1 MiB/);
  for (const url of ["https://127.0.0.1", "https://[::1]", "http://example.org"]) {
    assert.equal(allowedWebhookUrl(url), false);
    await assert.rejects(secureWebhookFetch(url, {}), /public HTTPS/);
  }
});

test("frequent discovery preserves the hourly orphan cleanup deadline", async t => {
  const { event, target, create, directory, tick } = await setup(t);
  const worker = create();
  await worker.enqueue(target, event);
  const dir = join(directory, (await readdir(directory)).find(name => !name.startsWith("."))!);
  const orphan = join(dir, "orphan.body");
  await writeFile(orphan, "orphan");
  await worker.drain();
  assert.equal(await readFile(orphan, "utf8"), "orphan");

  // File age uses the filesystem clock. Simulate an orphan past the writer grace period.
  await utimes(orphan, new Date(0), new Date(0));
  for (let scan = 1; scan < 120; scan++) {
    tick(0.5);
    await worker.drain();
  }
  assert.equal(await readFile(orphan, "utf8"), "orphan");
  tick(0.5);
  await worker.drain();
  await assert.rejects(readFile(orphan), { code: "ENOENT" });
  assert.equal((await worker.history(target.id)).length, 1);
});

test("a retained one-attempt registration stops on the first failure, including across restart", async t => {
  const { event, target, create, tick } = await setup(t);
  target.maxAttempts = 1;
  let requests = 0;
  const worker = () => create({ transport: async () => {
    requests++;
    return new Response(null, { status: 503 });
  } });
  await worker().enqueue(target, event);
  await worker().drain();
  const status = await worker().status(target.id) as { pending: number; nextAttemptAt: string | null };
  assert.equal(status.pending, 0);
  assert.equal(status.nextAttemptAt, null);
  tick(24 * 60);
  await worker().drain();
  assert.equal(requests, 1);
  assert.deepEqual((await worker().history(target.id)).map(row => (row as { state: string }).state), ["failed"]);
});

test("a reduced retry limit applies to a job already pending on disk", async t => {
  const { event, target, create, tick } = await setup(t);
  let requests = 0;
  const worker = () => create({ transport: async () => {
    requests++;
    throw new Error("transport unavailable");
  } });
  await worker().enqueue(target, event);
  await worker().drain();
  target.maxAttempts = 1;
  tick(1);
  await worker().drain();
  assert.equal(requests, 1);
  assert.deepEqual((await worker().history(target.id)).map(row => (row as { state: string }).state), ["failed", "retrying"]);
});
