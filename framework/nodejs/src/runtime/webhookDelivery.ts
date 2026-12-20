import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, stat, statfs, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { WebhookTarget } from "../contracts/platformConfig.js";
import type { JsonValue } from "../contracts/json.js";
import { secureWebhookFetch, type WebhookTransport } from "./webhookTransport.js";

export * from "./webhookTransport.js";

export interface WebhookScope {
  tenantId: string;
  appId?: string;
  serviceId: string;
  eventId: string;
}

export interface WebhookDeliveryOptions {
  /** Private service data directory. Sharing requires atomic POSIX directory and file rename. */
  directory: string;
  /** Resolve the current registration and narrow the already filtered payload before every send. */
  authorize: (
    targetId: string, revision: string | undefined, scope: WebhookScope, payload: JsonValue
  ) => Promise<{ target: WebhookTarget; payload: JsonValue } | "pause" | "cancel">;
  transport?: WebhookTransport;
  now?: () => number;
  onError?: (error: unknown) => void;
}

const RETRY_MINUTES = [1, 5, 10, 15, 30, 60, 360, 720, 1440];
const WEEK = 7 * 86_400_000;
const MINUTE = 60_000;
const LOCK_TTL = 30_000;
const MAX_PENDING = 512;
const MAX_BYTES = 16 * 1024 * 1024;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const folder = (root: string, targetId: string) => join(root, hash(targetId));
const iso = (time: number) => new Date(time).toISOString();

interface Pending {
  id: string;
  file: string;
  bytes: number;
  revision?: string;
  fingerprint: string;
  scope: WebhookScope;
  created: number;
  attempts: number;
}

interface Attempt {
  id: string;
  at: number;
  attempt: number;
  state: "delivered" | "retrying" | "failed" | "cancelled" | "paused";
  httpStatus?: number;
  durationMs?: number;
  error?: string;
}

interface Queue {
  targetId: string;
  pending: Pending[];
  history: Attempt[];
  completed: { id: string; at: number }[];
  next: number;
  claim?: { token: string; until: number };
}

function fingerprint(target: WebhookTarget) {
  return hash([target.tenantId, target.appId, target.serviceId, target.eventId, target.url,
    target.secret, target.revision, target.ownerId, target.permissions]);
}

function prune(queue: Queue, now: number) {
  queue.history = queue.history.filter(item => item.at > now - WEEK).slice(0, 100);
  // Bounded dedupe window: the latest 1024 IDs for at most a week. Receivers
  // must also deduplicate by the stable ID after eviction or a crash.
  queue.completed = queue.completed.filter(item => item.at > now - WEEK).slice(0, 1024);
}

async function readQueue(dir: string): Promise<Queue | undefined> {
  try {
    return JSON.parse(await readFile(join(dir, "queue.json"), "utf8")) as Queue;
  } catch (error) {
    if (code(error) !== "ENOENT") throw error;
  }
}

async function syncDirectory(dir: string) {
  const handle = await open(dir, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

async function write(path: string, data: string, flags: "wx" | "r+") {
  const handle = await open(path, flags, 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally { await handle.close(); }
}

/**
 * Serialize short index changes, never holding the lock across network IO.
 * Atomic directory rename can only replace an empty lock. A stale writer's unique
 * token is removed on takeover, fencing its final rename even if it resumes.
 */
async function update<T>(dir: string, action: (queue: Queue | undefined) => Promise<{ queue: Queue; value: T } | undefined>) {
  return atomic<T>(dir, async () => action(await readQueue(dir)));
}

async function atomic<T>(dir: string, action: () => Promise<{ queue: object; value: T } | undefined>): Promise<T | undefined> {
  const token = randomUUID();
  const staged = join(dir, ".stage-" + token);
  const lock = join(dir, ".lock");
  const marker = join(lock, token);
  await mkdir(staged, { mode: 0o700 });
  const timeout = Date.now() + 5000;
  try {
    await write(join(staged, token), "", "wx");
    for (;;) {
      try {
        await rename(staged, lock);
        break;
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes(code(error) ?? "") || Date.now() >= timeout) throw error;
        const [owner] = await readdir(lock);
        if (!owner) continue;
        const path = join(lock, owner);
        try {
          if ((await stat(path)).mtimeMs < Date.now() - LOCK_TTL) await unlink(path);
        } catch (reason) { if (code(reason) !== "ENOENT") throw reason; }
        await sleep(5 + Math.random() * 15);
      }
    }
    const result = await action();
    if (!result) return;
    await write(marker, JSON.stringify(result.queue), "r+");
    await rename(marker, join(dir, "queue.json"));
    await syncDirectory(dir);
    return result.value;
  } finally {
    await rm(marker, { force: true });
    await rm(staged, { recursive: true, force: true });
  }
}

// Sixteen independent 64 MiB reservation buckets cap pending service payloads at 1 GiB.
// Update only under the target lock. Failed writes leave conservative reservations
// until the next enqueue or maintenance pass reconciles the actual queue.
async function reserve(dirName: string, bytes: number) {
  const key = basename(dirName);
  const root = dirname(dirName);
  const dir = join(root, ".budget-" + key[0]);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await atomic(dir, async () => {
    let used: Record<string, number> = {};
    try { used = JSON.parse(await readFile(join(dir, "queue.json"), "utf8")); }
    catch (error) { if (code(error) !== "ENOENT") throw error; }
    if ((used[key] ?? 0) === bytes) return;
    if (bytes) used[key] = bytes;
    else delete used[key];
    if (Object.values(used).reduce((sum, n) => sum + n, 0) > 64 * 1024 * 1024) throw new Error("Webhook disk budget exceeded");
    return { queue: used, value: true };
  });
}

function occupied(queue: Queue) {
  return queue.pending.reduce((sum, item) => sum + item.bytes, 0);
}

interface Result { ok: boolean; status?: number; error?: string }

async function deliver(target: WebhookTarget, scope: WebhookScope, id: string, payload: JsonValue, send: WebhookTransport): Promise<Result> {
  const timestamp = new Date().toISOString();
  const body = JSON.stringify({ id, ...scope, payload });
  const signed = [timestamp, id, scope.eventId, JSON.stringify(payload)].join(".");
  try {
    const response = await send(target.url, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: {
        "content-type": "application/json",
        "idempotency-key": id,
        "x-bp-webhook-id": id,
        "x-bp-webhook-event": scope.eventId,
        "x-bp-webhook-timestamp": timestamp,
        "x-bp-webhook-envelope-signature": "sha256=" + createHmac("sha256", target.secret).update(timestamp + "." + body).digest("hex"),
        "x-bp-webhook-signature": "sha256=" + createHmac("sha256", target.secret).update(signed).digest("hex")
      },
      body
    });
    await response.body?.cancel();
    return { ok: response.ok, status: response.status };
  } catch {
    // Network exceptions and HTTP reason phrases can contain credentials or request data.
    return { ok: false, error: "Delivery unavailable" };
  }
}

/** Service-owned, per-target FIFO. A crash after HTTP but before commit can repeat a delivery ID. */
export class WebhookDelivery {
  private timer?: ReturnType<typeof setInterval>;
  private draining?: Promise<void>;
  private readonly now: () => number;
  private readonly send: WebhookTransport;
  private readonly due = new Map<string, number>();
  private discoverAt = 0;
  private cleanupAt = 0;

  constructor(private readonly options: WebhookDeliveryOptions) {
    this.now = options.now ?? Date.now;
    this.send = options.transport ?? secureWebhookFetch;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.wake(), 1000);
    this.timer.unref();
    this.wake();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private wake() {
    if (this.timer) void this.drain().catch(error => this.options.onError?.(error));
  }

  async enqueue(target: WebhookTarget, event: WebhookScope & { payload: JsonValue; idempotencyKey: string }): Promise<string> {
    const { tenantId, appId, serviceId, eventId, idempotencyKey } = event;
    if (!target.enabled || !idempotencyKey || target.tenantId !== tenantId || target.serviceId !== serviceId
      || target.eventId !== eventId || (target.appId && target.appId !== appId)) throw new Error("Webhook scope mismatch");
    const id = hash([target.id, tenantId, appId, serviceId, eventId, idempotencyKey]);
    const dir = folder(this.options.directory, target.id);
    const body = JSON.stringify(event.payload);
    const bytes = Buffer.byteLength(body);
    if (bytes > 1024 * 1024) throw new Error("Webhook payload exceeds 1 MiB");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await update(dir, async existing => {
      const now = this.now();
      const queue: Queue = existing ?? { targetId: target.id, pending: [], history: [], completed: [], next: now };
      prune(queue, now);
      if (queue.completed.some(item => item.id === id) || queue.pending.some(item => item.id === id)) return;
      const fs = await statfs(dir);
      if (queue.pending.length >= MAX_PENDING || occupied(queue) + bytes > MAX_BYTES
        || fs.bavail * fs.bsize < 64 * 1024 * 1024) throw new Error("Webhook queue at capacity");
      await reserve(dir, occupied(queue) + bytes);
      const file = randomUUID() + ".body";
      await write(join(dir, file), body, "wx");
      await syncDirectory(dir);
      if (!queue.pending.length) queue.next = now;
      queue.pending.push({ id, file, bytes, revision: target.revision, fingerprint: fingerprint(target),
        scope: { tenantId, appId, serviceId, eventId }, created: now, attempts: 0 });
      return { queue, value: true };
    });
    this.due.set(dir, this.now());
    this.wake();
    return id;
  }

  async history(targetId: string, limit = 100): Promise<JsonValue[]> {
    const queue = await readQueue(folder(this.options.directory, targetId));
    if (!queue) return [];
    prune(queue, this.now());
    return queue.history.slice(0, Math.max(0, limit)).map(item => ({ ...item, at: iso(item.at) }));
  }

  async status(targetId: string): Promise<JsonValue> {
    const queue = await readQueue(folder(this.options.directory, targetId));
    if (queue) prune(queue, this.now());
    const last = queue?.history[0];
    return {
      pending: queue?.pending.length ?? 0,
      nextAttemptAt: queue?.pending.length ? iso(queue.claim?.until ?? queue.next) : null,
      lastAttempt: last ? { ...last, at: iso(last.at) } : null
    };
  }

  async test(target: WebhookTarget): Promise<Result> {
    if (!target.enabled) return { ok: false, error: "Target disabled" };
    const { tenantId, appId, serviceId, eventId } = target;
    return deliver(target, { tenantId, appId, serviceId, eventId }, randomUUID(), { test: true }, this.send);
  }

  drain(): Promise<void> {
    return this.draining ??= this.tick().finally(() => { this.draining = undefined; });
  }

  private async tick() {
    const now = this.now();
    // Recover unclaimed work on startup and discover other replicas' queues.
    if (now >= this.discoverAt) {
      await mkdir(this.options.directory, { recursive: true, mode: 0o700 });
      const entries = await readdir(this.options.directory);
      const cleanupDue = now >= this.cleanupAt;
      for (const name of entries) {
        if (!/^[a-f0-9]{64}$/.test(name)) continue;
        const dir = join(this.options.directory, name);
        try {
          if (cleanupDue) await this.cleanup(dir, now);
          const queue = await readQueue(dir);
          if (queue?.pending.length) this.due.set(dir, queue.claim?.until ?? queue.next);
        } catch (error) { this.options.onError?.(error); }
      }
      this.discoverAt = now + 30_000;
      if (cleanupDue) this.cleanupAt = now + 60 * MINUTE;
    }

    const ready = [...this.due].filter(([, next]) => next <= now);
    const worker = async () => {
      for (let entry; (entry = ready.pop());) {
        const [dir] = entry;
        this.due.delete(dir);
        try {
          for (let n = 0; n < 16; n++) {
            const next = await this.process(dir);
            if (next === undefined) break;
            this.due.set(dir, next);
            if (next > this.now()) break;
          }
        } catch (error) {
          this.due.set(dir, this.now() + 30_000);
          this.options.onError?.(error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(ready.length, 8) }, worker));
  }

  private async cleanup(dir: string, now: number) {
    // A crash before publishing a queue index, or after a terminal commit,
    // can leave an orphan payload. Exclude active writers while sweeping it.
    await update(dir, async queue => {
      const files = new Set(queue?.pending.map(item => item.file));
      for (const name of await readdir(dir)) {
        if (!name.endsWith(".body") && !name.startsWith(".stage-")) continue;
        if (files.has(name)) continue;
        const path = join(dir, name);
        const info = await stat(path).catch(error => {
          if (code(error) !== "ENOENT") throw error;
          return undefined;
        });
        if (info && info.mtimeMs < Date.now() - 2 * LOCK_TTL) await rm(path, { force: true, recursive: true });
      }
      await reserve(dir, queue ? occupied(queue) : 0);
      if (!queue) return;
      const before = queue.history.length + queue.completed.length;
      prune(queue, now);
      if (before !== queue.history.length + queue.completed.length) return { queue, value: true };
    });
  }

  private async process(dir: string): Promise<number | undefined> {
    const token = randomUUID();
    const claim = await update(dir, async queue => {
      const item = queue?.pending[0];
      const now = this.now();
      if (!queue || !item || queue.next > now || (queue.claim && queue.claim.until > now)) return;
      queue.claim = { token, until: now + MINUTE };
      return { queue, value: { targetId: queue.targetId, item, until: queue.claim.until } };
    });
    if (!claim) return;

    const { item, targetId, until } = claim;
    let attempt: Attempt = { id: item.id, at: this.now(), attempt: item.attempts, state: "paused" };
    if (item.created + WEEK <= this.now()) {
      attempt.state = "failed";
      attempt.error = "Queue entry expired";
    } else {
      const payload = JSON.parse(await readFile(join(dir, item.file), "utf8")) as JsonValue;
      const decision = await this.options.authorize(targetId, item.revision, item.scope, payload).catch(() => "pause" as const);
      if (decision === "cancel") attempt.state = "cancelled";
      else if (decision !== "pause") {
        const { target } = decision;
        const maxAttempts = Math.min(target.maxAttempts, RETRY_MINUTES.length + 1);
        if (target.id !== targetId || !target.enabled || fingerprint(target) !== item.fingerprint) {
          attempt.state = "cancelled";
        } else if (item.attempts >= maxAttempts) {
          // A retained registration may have a lower limit than when the job was queued.
          attempt.state = "failed";
          attempt.error = "Attempt limit reached";
        } else {
          const start = this.now();
          if (start + 10_000 >= until) return until;
          const result = await deliver(target, item.scope, item.id, decision.payload, this.send);
          const count = item.attempts + 1;
          const terminal = count >= maxAttempts;
          attempt = {
            id: item.id, at: this.now(), attempt: count, httpStatus: result.status, error: result.error,
            durationMs: this.now() - start, state: result.ok ? "delivered" : terminal ? "failed" : "retrying"
          };
        }
      }
    }

    const committed = await update(dir, async queue => {
      if (!queue || queue.claim?.token !== token || queue.pending[0]?.id !== item.id) return;
      delete queue.claim;
      if (attempt.state === "paused" && queue.history[0]?.state === "paused" && queue.history[0].id === item.id) queue.history.shift();
      queue.history.unshift(attempt);
      queue.next = this.now();
      const done = attempt.state !== "retrying" && attempt.state !== "paused";
      if (done) {
        queue.completed.unshift({ id: item.id, at: attempt.at });
        queue.pending.shift();
      } else {
        queue.pending[0].attempts = attempt.attempt;
        queue.next += MINUTE * (attempt.state === "paused" ? 1 : RETRY_MINUTES[attempt.attempt - 1]);
      }
      prune(queue, this.now());
      return { queue, value: { done, next: queue.pending.length ? queue.next : undefined } };
    });
    if (committed?.done) {
      await rm(join(dir, item.file), { force: true });
      await update(dir, async queue => {
        if (queue) await reserve(dir, occupied(queue));
        return undefined;
      });
    }
    return committed?.next;
  }
}
