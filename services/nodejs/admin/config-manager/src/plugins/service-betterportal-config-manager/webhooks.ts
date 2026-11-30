import { readConfigCollections } from "./appQueries.js";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { lookup, type LookupAddress, type LookupOptions } from "node:dns";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import {
  eventHeaders,
  jsonResponse,
  readBoundedJsonBody,
  resolveEmbeddedRequestContext,
  uuidv7,
  type BetterPortalConfig,
  type BetterPortalEvent,
  type BetterPortalH3App,
  type JsonValue,
  type PlatformConfigStore,
  type WebhookTarget
} from "@betterportal/framework";
import { eventObservability } from "@betterportal/framework";
import { getManifestCache } from "./syncApi.js";
import type { PostgresStorage, WebhookDeliveryRecord } from "./storage/postgres.js";

const API_BASE = "/.well-known/bp";
const RELATIVE_URL_PARSE_BASE = "http://betterportal.invalid";

type DeliveryRecord = WebhookDeliveryRecord;
type WebhookTransport = (url: string, options: RequestInit) => Promise<Response>;

const blockedIpv4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
  ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4],
  ["240.0.0.0", 4]
] as const) blockedIpv4.addSubnet(address, prefix, "ipv4");
const blockedIpv6 = new BlockList();
for (const [address, prefix] of [
  ["2001::", 32], ["2001:10::", 28], ["2001:db8::", 32],
  ["2002::", 16], ["3fff::", 20]
] as const) blockedIpv6.addSubnet(address, prefix, "ipv6");

function publicIp(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blockedIpv4.check(address, "ipv4");
  if (family !== 6 || blockedIpv6.check(address, "ipv6")) return false;
  // Global unicast only; this excludes loopback, mapped IPv4, link-local,
  // unique-local, multicast and IPv6 translation ranges.
  const first = Number.parseInt(address.split(":", 1)[0]!, 16);
  return first >= 0x2000 && first <= 0x3fff;
}

type ResolveAll = (host: string, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;
const resolveAll: ResolveAll = (host, callback) => lookup(host, { all: true }, callback);

/** Node requests either a list or a scalar depending on its socket options. */
export function publicWebhookLookup(
  host: string,
  options: LookupOptions,
  callback: (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
  resolve: ResolveAll = resolveAll
): void {
  resolve(host, (error, addresses) => {
    if (error) return callback(error, options.all ? [] : "", 0);
    if (!addresses.length || addresses.some((entry) => !publicIp(entry.address))) {
      return callback(new Error("Webhook destination must be a public HTTPS endpoint"), options.all ? [] : "", 0);
    }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0]!.address, addresses[0]!.family);
  });
}

/** Resolve at connection time and pin the socket to a vetted public address. */
async function secureWebhookFetch(rawUrl: string, options: RequestInit): Promise<Response> {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("Webhook destination must be a public HTTPS endpoint");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname) && !publicIp(hostname)) {
    throw new Error("Webhook destination must be a public HTTPS endpoint");
  }
  return new Promise<Response>((resolve, reject) => {
    const req = httpsRequest(url, {
      method: "POST", agent: false, signal: options.signal ?? undefined,
      headers: Object.fromEntries(new Headers(options.headers).entries()),
      lookup: publicWebhookLookup
    }, (response) => {
      const status = response.statusCode ?? 502;
      response.destroy();
      resolve(new Response(null, { status, statusText: response.statusMessage ?? "" }));
    });
    req.once("error", reject);
    req.end(options.body as string | undefined);
  });
}

function readBearer(event: BetterPortalEvent): string | null {
  const auth = event.req.headers.get("authorization");
  return auth?.startsWith("Bearer ") ? auth.slice(7) : null;
}

async function readJson(event: BetterPortalEvent): Promise<Record<string, unknown> | Response> {
  const parsed = await readBoundedJsonBody(event.req, 1024 * 1024);
  if (parsed instanceof Response) return parsed;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

function allowedWebhookUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" || url.username || url.password) return false;
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    return !isIP(hostname) || publicIp(hostname);
  } catch { return false; }
}

const MAX_EVENT_BYTES = 1024 * 1024;

async function readEventJson(event: BetterPortalEvent): Promise<Record<string, unknown> | Response> {
  const length = event.req.headers.get("content-length");
  if (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > MAX_EVENT_BYTES)) {
    return /^[0-9]+$/.test(length)
      ? jsonResponse({ error: "Webhook payload exceeds 1 MiB" }, 413)
      : jsonResponse({ error: "Invalid Content-Length" }, 400);
  }
  const reader = event.req.body?.getReader();
  if (!reader) return jsonResponse({ error: "JSON object required" }, 400);
  // Bound memory even when Content-Length is absent or dishonest, including
  // streams made of arbitrarily many tiny chunks.
  const buffer = new Uint8Array(MAX_EVENT_BYTES);
  let used = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > MAX_EVENT_BYTES - used) {
        void reader.cancel().catch(() => undefined);
        return jsonResponse({ error: "Webhook payload exceeds 1 MiB" }, 413);
      }
      buffer.set(value, used);
      used += value.byteLength;
    }
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used)));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* Do not expose parser or transport details. */ }
  finally { reader.releaseLock(); }
  return jsonResponse({ error: "JSON object required" }, 400);
}

function stringValue(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function currentAppFromRequest(config: BetterPortalConfig, event: BetterPortalEvent) {
  const url = new URL(event.req.url, RELATIVE_URL_PARSE_BASE);
  const appId = url.searchParams.get("appId") ?? event.req.headers.get("x-bp-app-id") ?? "";
  return appId
    ? config.apps.find((entry) => entry.id === appId)
    : resolveEmbeddedRequestContext(config, eventHeaders(event))?.app;
}

function matchingTargets(config: BetterPortalConfig, serviceId: string, eventId: string, tenantId: string, appId?: string): WebhookTarget[] {
  const tenant = config.tenants.find((entry) => entry.id === tenantId && entry.active);
  if (!tenant) return [];
  return config.webhooks.targets.filter((target) =>
    target.enabled
    && target.serviceId === serviceId
    && target.eventId === eventId
    && target.tenantId === tenantId
    && (!target.appId || target.appId === appId)
  );
}

function sign(target: WebhookTarget, record: DeliveryRecord, timestamp: string): string {
  const body = `${timestamp}.${record.id}.${record.eventId}.${JSON.stringify(record.payload)}`;
  return `sha256=${createHmac("sha256", target.secret).update(body).digest("hex")}`;
}

function backoff(attempts: number): number {
  return Math.min(60 * 60, 2 ** Math.max(0, attempts - 1) * 30);
}

async function deliver(target: WebhookTarget, record: DeliveryRecord, transport: WebhookTransport): Promise<{ ok: boolean; status?: number; error?: string }> {
  const timestamp = new Date().toISOString();
  try {
    const response = await transport(target.url, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: {
        "content-type": "application/json",
        "x-bp-webhook-id": record.id,
        "x-bp-webhook-event": record.eventId,
        "x-bp-webhook-timestamp": timestamp,
        "x-bp-webhook-signature": sign(target, record, timestamp)
      },
      body: JSON.stringify({
        id: record.id,
        serviceId: record.serviceId,
        eventId: record.eventId,
        tenantId: record.tenantId,
        appId: record.appId,
        payload: record.payload
      })
    });
    // Do not buffer an unbounded error body or leave a successful body unread.
    await response.body?.cancel();
    return { ok: response.ok, status: response.status, error: response.ok ? undefined : response.statusText };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function processDeliveries(
  store: PlatformConfigStore,
  postgres: PostgresStorage | undefined,
  owner: string,
  memoryQueue: DeliveryRecord[],
  transport: WebhookTransport
): Promise<void> {
  const config = postgres ? undefined : await store.loadConfig();
  const targets = new Map(config?.webhooks.targets.map((target) => [target.id, target]));
  const now = Date.now();
  const records = postgres
    ? (async function* () {
      for (let count = 0; count < 25; count++) {
        const claimed = await postgres.claimWebhookDeliveries(owner, 1);
        if (!claimed.length) return;
        yield claimed[0];
      }
    })()
    : memoryQueue.filter((record) => record.status === "pending" && Date.parse(record.nextAttemptAt) <= now);

  for await (const record of records) {
    let target = targets.get(record.targetId);
    if (postgres) {
      const { pool, scope, entities } = postgres.database;
      const result = await pool.query<{ value: WebhookTarget }>(`select target.value from ${entities} target
        join ${entities} tenant on tenant.scope_id=target.scope_id and tenant.kind='tenants'
          and tenant.entity_id=target.value->>'tenantId'
        where target.scope_id=$1 and target.kind='webhookTargets' and target.entity_id=$2
          and target.value->>'enabled'='true' and tenant.value->>'active'='true'`, [scope, record.targetId]);
      target = result.rows[0]?.value;
    }
    if (!target?.enabled || (config && !config.tenants.some((tenant) => tenant.id === target!.tenantId && tenant.active))) {
      record.status = "failed";
      record.lastError = "target disabled or tenant inactive";
      if (postgres) await postgres.finishWebhookDelivery(owner, record);
      continue;
    }

    record.attempts += 1;
    const result = await deliver(target, record, transport);
    record.lastStatus = result.status;
    record.lastError = result.error;
    record.status = result.ok ? "delivered" : record.attempts >= record.maxAttempts ? "failed" : "pending";
    record.nextAttemptAt = new Date(Date.now() + backoff(record.attempts) * 1000).toISOString();
    if (postgres) await postgres.finishWebhookDelivery(owner, record);
  }
  if (postgres) await postgres.cleanupWebhookDeliveries();
  else {
    for (let index = memoryQueue.length - 1; index >= 0; index -= 1) {
      if (memoryQueue[index].status !== "pending") memoryQueue.splice(index, 1);
    }
  }
}

export function registerWebhookRoutes(
  app: BetterPortalH3App,
  store: PlatformConfigStore,
  postgres?: PostgresStorage,
  owner = "single",
  transport: WebhookTransport = secureWebhookFetch
): { start(): void; stop(): void; drain(): Promise<void> } {
  const memoryQueue: DeliveryRecord[] = [];
  // Keep bounded delivery IDs after successful drain, matching PostgreSQL's
  // seven-day deduplication window without retaining delivered payloads.
  const accepted = new Map<string, Map<string, number>>();
  const publisher = (record: DeliveryRecord) => JSON.stringify([record.serviceId, record.tenantId]);
  let timer: ReturnType<typeof setInterval> | undefined;
  let draining: Promise<void> | undefined;
  const enqueue = async (records: DeliveryRecord[]) => {
    if (postgres) { await postgres.enqueueWebhookDeliveries(records); return true; }
    const now = Date.now();
    const pending = new Set(memoryQueue.map(record => record.id));
    for (const [scope, ids] of accepted) {
      for (const [id, expires] of ids) if (expires <= now && !pending.has(id)) ids.delete(id);
      if (!ids.size) accepted.delete(scope);
    }
    const fresh = records.filter(record => !accepted.get(publisher(record))?.has(record.id));
    const additions = new Map<string, Set<string>>();
    for (const record of fresh) {
      const scope = publisher(record);
      if (!additions.has(scope)) additions.set(scope, new Set());
      additions.get(scope)!.add(record.id);
    }
    // Check the complete batch before mutation; one publisher cannot exhaust another.
    for (const [scope, ids] of additions) {
      if ((accepted.get(scope)?.size ?? 0) + ids.size > 10_000) return false;
    }
    for (const [scope, ids] of additions) {
      if (!accepted.has(scope)) accepted.set(scope, new Map());
      for (const id of ids) accepted.get(scope)!.set(id, now + 7 * 24 * 60 * 60 * 1000);
    }
    memoryQueue.push(...fresh);
    return true;
  };
  const drain = () => draining ??= processDeliveries(store, postgres, owner, memoryQueue, transport).finally(() => { draining = undefined; });

  app.get(`${API_BASE}/admin/webhooks/events`, async () => {
    const manifests = [...getManifestCache().entries()].map(([serviceId, manifest]) => ({
      serviceId,
      title: manifest.title,
      webhooks: manifest.webhooks
    }));
    return jsonResponse(manifests as unknown as JsonValue);
  });

  app.get(`${API_BASE}/admin/webhooks/targets`, async () => {
    const config = postgres ? await readConfigCollections(postgres.database, ["webhookTargets"]) : await store.loadConfig({ readOnly: true });
    return jsonResponse(config.webhooks.targets.map(({ secret: _secret, ...target }) => target) as unknown as JsonValue);
  });

  app.get(`${API_BASE}/manage/webhooks/events`, async (event) => {
    const config = postgres ? await readConfigCollections(postgres.database, ["apps", "tenants", "tenantServices", "sharedServiceCatalog", "sharedServiceActivations", "webhookTargets"]) : await store.loadConfig({ readOnly: true });
    const appDef = currentAppFromRequest(config, event);
    if (!appDef) return jsonResponse({ error: "Unable to resolve current BetterPortal app" }, 404);
    const services = new Set([
      ...(config.tenants.find((tenant) => tenant.id === appDef.tenantId)?.services.map((service) => service.id) ?? []),
      ...config.sharedServiceActivations
        .filter((activation) => activation.enabled && activation.tenantId === appDef.tenantId && (!activation.appId || activation.appId === appDef.id))
        .map((activation) => activation.id)
    ]);
    return jsonResponse([...getManifestCache().entries()]
      .filter(([serviceId]) => services.has(serviceId))
      .map(([serviceId, manifest]) => ({ serviceId, title: manifest.title, webhooks: manifest.webhooks })) as unknown as JsonValue);
  });

  app.get(`${API_BASE}/manage/webhooks/targets`, async (event) => {
    const config = postgres ? await readConfigCollections(postgres.database, ["apps", "tenants", "tenantServices", "sharedServiceCatalog", "sharedServiceActivations", "webhookTargets"]) : await store.loadConfig({ readOnly: true });
    const appDef = currentAppFromRequest(config, event);
    if (!appDef) return jsonResponse({ error: "Unable to resolve current BetterPortal app" }, 404);
    return jsonResponse(config.webhooks.targets
      .filter((target) => target.tenantId === appDef.tenantId && (!target.appId || target.appId === appDef.id))
      .map(({ secret: _secret, ...target }) => target) as unknown as JsonValue);
  });

  app.post(`${API_BASE}/manage/webhooks/targets`, async (event) => {
    const config = await store.loadConfig();
    const appDef = currentAppFromRequest(config, event);
    if (!appDef) return jsonResponse({ error: "Unable to resolve current BetterPortal app" }, 404);
    const body = await readJson(event);
    if (body instanceof Response) return body;
    const serviceId = stringValue(body, "serviceId");
    const eventId = stringValue(body, "eventId");
    const url = stringValue(body, "url");
    if (!serviceId || !eventId || !url) return jsonResponse({ error: "serviceId, eventId and url are required" }, 400);
    if (!allowedWebhookUrl(url)) return jsonResponse({ error: "Webhook destination must be a public HTTPS endpoint" }, 400);
    const manifest = getManifestCache().get(serviceId);
    if (!manifest?.webhooks.some((entry) => entry.id === eventId)) return jsonResponse({ error: "Webhook event is not declared by service manifest" }, 400);
    const target: WebhookTarget = {
      id: uuidv7(),
      tenantId: appDef.tenantId,
      appId: appDef.id,
      serviceId,
      eventId,
      url,
      secret: randomBytes(32).toString("hex"),
      createdAt: new Date().toISOString(),
      enabled: true,
      maxAttempts: typeof body.maxAttempts === "number" ? body.maxAttempts : 10
    };
    config.webhooks.targets.push(target);
    await store.saveConfig(config);
    return jsonResponse(target as unknown as JsonValue, 201);
  });

  app.delete(`${API_BASE}/manage/webhooks/targets/:targetId`, async (event) => {
    const targetId = event.context.params?.targetId;
    const config = await store.loadConfig();
    const appDef = currentAppFromRequest(config, event);
    if (!appDef) return jsonResponse({ error: "Unable to resolve current BetterPortal app" }, 404);
    const target = config.webhooks.targets.find((entry) => entry.id === targetId);
    if (!target || target.tenantId !== appDef.tenantId || (target.appId && target.appId !== appDef.id)) {
      return jsonResponse({ error: "Webhook target not found" }, 404);
    }
    config.webhooks.targets = config.webhooks.targets.filter((entry) => entry.id !== targetId);
    await store.saveConfig(config);
    return jsonResponse({ ok: true });
  });

  app.post(`${API_BASE}/manage/webhooks/targets/:targetId/test`, async (event) => {
    const targetId = event.context.params?.targetId;
    const config = await store.loadConfig();
    const appDef = currentAppFromRequest(config, event);
    if (!appDef) return jsonResponse({ error: "Unable to resolve current BetterPortal app" }, 404);
    const target = config.webhooks.targets.find((entry) => entry.id === targetId);
    if (!target || target.tenantId !== appDef.tenantId || (target.appId && target.appId !== appDef.id)) {
      return jsonResponse({ error: "Webhook target not found" }, 404);
    }
    const record: DeliveryRecord = {
      id: uuidv7(),
      targetId: target.id,
      serviceId: target.serviceId,
      eventId: target.eventId,
      tenantId: target.tenantId,
      appId: target.appId,
      payload: { test: true },
      attempts: 0,
      maxAttempts: 1,
      nextAttemptAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      status: "pending"
    };
    const result = await deliver(target, record, transport);
    return jsonResponse({ ok: result.ok, status: result.status, error: result.error } as JsonValue, result.ok ? 202 : 502);
  });

  app.post(`${API_BASE}/admin/webhooks/targets`, async (event) => {
    const body = await readJson(event);
    if (body instanceof Response) return body;
    const tenantId = stringValue(body, "tenantId");
    const serviceId = stringValue(body, "serviceId");
    const eventId = stringValue(body, "eventId");
    const url = stringValue(body, "url");
    if (!tenantId || !serviceId || !eventId || !url) return jsonResponse({ error: "tenantId, serviceId, eventId and url are required" }, 400);
    if (!allowedWebhookUrl(url)) return jsonResponse({ error: "Webhook destination must be a public HTTPS endpoint" }, 400);

    const manifest = getManifestCache().get(serviceId);
    if (!manifest?.webhooks.some((entry) => entry.id === eventId)) return jsonResponse({ error: "Webhook event is not declared by service manifest" }, 400);

    const config = await store.loadConfig();
    if (!config.tenants.some((tenant) => tenant.id === tenantId && tenant.active)) return jsonResponse({ error: "Tenant not found or disabled" }, 404);

    const target: WebhookTarget = {
      id: uuidv7(),
      tenantId,
      appId: stringValue(body, "appId"),
      serviceId,
      eventId,
      url,
      secret: randomBytes(32).toString("hex"),
      createdAt: new Date().toISOString(),
      enabled: true,
      maxAttempts: typeof body.maxAttempts === "number" ? body.maxAttempts : 10
    };
    config.webhooks.targets.push(target);
    await store.saveConfig(config);
    return jsonResponse(target as unknown as JsonValue, 201);
  });

  app.delete(`${API_BASE}/admin/webhooks/targets/:targetId`, async (event) => {
    const targetId = event.context.params?.targetId;
    const config = await store.loadConfig();
    config.webhooks.targets = config.webhooks.targets.filter((target) => target.id !== targetId);
    await store.saveConfig(config);
    return jsonResponse({ ok: true });
  });

  app.post(`${API_BASE}/admin/webhooks/targets/:targetId/test`, async (event) => {
    const targetId = event.context.params?.targetId;
    const config = await store.loadConfig();
    const target = config.webhooks.targets.find((entry) => entry.id === targetId);
    if (!target) return jsonResponse({ error: "Webhook target not found" }, 404);
    const record: DeliveryRecord = {
      id: uuidv7(),
      targetId: target.id,
      serviceId: target.serviceId,
      eventId: target.eventId,
      tenantId: target.tenantId,
      appId: target.appId,
      payload: { test: true },
      attempts: 0,
      maxAttempts: 1,
      nextAttemptAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      status: "pending"
    };
    const result = await deliver(target, record, transport);
    return jsonResponse({ ok: result.ok, status: result.status, error: result.error } as JsonValue, result.ok ? 202 : 502);
  });

  app.post(`${API_BASE}/webhooks/events`, async (event) => {
    try {
      const obs = eventObservability(event);
      const apiKey = readBearer(event);
      if (!apiKey) return jsonResponse({ error: "Bearer token required" }, 401);
      const validated = await store.validateApiKey(apiKey);
      if (!validated?.serviceId) return jsonResponse({ error: "Invalid service token" }, 403);

      const body = await readEventJson(event);
      if (body instanceof Response) return body;
      const eventId = stringValue(body, "eventId");
      const requestedTenant = stringValue(body, "tenantId");
      if (validated.scope !== "platform" && (!validated.tenantId || (requestedTenant !== undefined && requestedTenant !== validated.tenantId))) {
        return jsonResponse({ error: "Tenant scope mismatch" }, 403);
      }
      const tenantId = validated.scope === "platform" ? requestedTenant : validated.tenantId;
      const appId = stringValue(body, "appId");
      const idempotencyKey = event.req.headers.get("idempotency-key")?.trim() || stringValue(body, "idempotencyKey");
      if (!eventId || !tenantId) return jsonResponse({ error: "eventId and tenantId are required" }, 400);
      if (!idempotencyKey) return jsonResponse({ error: "Idempotency-Key header or idempotencyKey is required" }, 400);

      const manifest = getManifestCache().get(validated.serviceId);
      if (!manifest?.webhooks.some((entry) => entry.id === eventId)) return jsonResponse({ error: "Webhook event is not declared by service manifest" }, 400);

      const config = await store.loadConfig();
      const targets = matchingTargets(config, validated.serviceId, eventId, tenantId, appId);
      const createdAt = new Date().toISOString();
      const records = targets.map((target): DeliveryRecord => ({
        id: deterministicDeliveryId(validated.serviceId!, eventId, tenantId, appId, idempotencyKey, target.id),
        targetId: target.id,
        serviceId: validated.serviceId!,
        eventId,
        tenantId,
        appId,
        payload: (body.payload ?? null) as JsonValue,
        attempts: 0,
        maxAttempts: target.maxAttempts,
        nextAttemptAt: createdAt,
        createdAt,
        status: "pending"
      }));
      if (!await enqueue(records)) return jsonResponse({ error: "Webhook queue is at capacity" }, 503);
      obs?.logger.info("BP WEBHOOK: queued service={serviceId} event={eventId} tenant={tenantId} app={appId} targets={targets}", {
        serviceId: validated.serviceId,
        eventId,
        tenantId,
        appId: appId ?? "",
        targets: records.length
      });
      if (!postgres) await drain();
      return jsonResponse({ queued: records.length } as JsonValue, 202);
    } finally {
      // Close unread uploads on every exit, including credential/store failures.
      void event.req.body?.cancel().catch(() => undefined);
    }
  });

  return {
    start() {
      timer ??= setInterval(() => {
        void drain().catch(() => undefined);
      }, 30_000);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    drain
  };
}

function deterministicDeliveryId(...parts: Array<string | undefined>): string {
  return `wh_${createHash("sha256").update(parts.map((part) => part ?? "").join("\0")).digest("hex")}`;
}
