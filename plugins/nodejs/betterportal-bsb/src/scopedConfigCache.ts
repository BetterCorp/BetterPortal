import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ScopedServiceConfig, WebhookTarget } from "@betterportal/framework";

export interface ScopedConfigCacheOptions {
  filePath: string;
  idleMs?: number;
  maxBytes?: number;
  now?: () => number;
  onDamage?: () => void;
}

type Row = Record<string, unknown>;
interface Section { hash: string; fields: string[]; index: Row }
interface Group { hash: string; ids: string[] }
interface Snapshot {
  version: 2;
  base: Omit<ScopedServiceConfig, "tenants" | "apps" | "webhookTargets">;
  tenants: Section[];
  apps: Section[];
  events: Record<string, Group>;
}
const digest = (data: string) => createHash("sha256").update(data).digest("hex");
const bucket = (tenant: string, app: string | undefined, event: string) => JSON.stringify([tenant, app, event]);

function atomic(file: string, data: string, flush = false) {
  const temp = file + "." + randomUUID() + ".tmp";
  writeFileSync(temp, data, { mode: 0o600, flag: "wx", flush });
  renameSync(temp, file);
}

/**
 * Private per-replica read cache. The existing sync protocol can still send a
 * complete snapshot. Only its small routing index survives between requests.
 * Immutable content files are committed before their index. A legacy full
 * snapshot remains readable until the first successful refresh.
 */
export class ScopedConfigCache {
  private readonly file: string;
  private readonly dir: string;
  private readonly now: () => number;
  private readonly loaded = new Map<string, { data: unknown; size: number; at: number }>();
  private bytes = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private snapshot?: Snapshot;
  private targets = new Map<string, Group>();

  constructor(private readonly options: ScopedConfigCacheOptions) {
    this.file = resolve(options.filePath);
    this.dir = this.file + ".sections";
    this.now = options.now ?? Date.now;
  }

  private path(hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid configuration section");
    return join(this.dir, hash.slice(0, 2), hash + ".json");
  }

  private save(value: unknown, live: Set<string>) {
    const data = JSON.stringify(value);
    const hash = digest(data);
    live.add(hash);
    const path = this.path(hash);
    if (!existsSync(path) || digest(readFileSync(path, "utf8")) !== hash) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      atomic(path, data);
    }
    return hash;
  }

  private evict() {
    const cutoff = this.now() - (this.options.idleMs ?? 300_000);
    for (const [hash, entry] of this.loaded) {
      if (entry.at > cutoff && this.bytes <= (this.options.maxBytes ?? 16 * 1024 * 1024)) break;
      this.loaded.delete(hash);
      this.bytes -= entry.size;
    }
  }

  private load<T>(hash: string): T {
    this.evict();
    let entry = this.loaded.get(hash);
    if (!entry) {
      try {
        const data = readFileSync(this.path(hash), "utf8");
        if (digest(data) !== hash) throw new Error("Invalid cached section checksum");
        entry = { data: JSON.parse(data), size: Buffer.byteLength(data), at: this.now() };
      } catch {
        this.options.onDamage?.();
        throw new Error("Scoped configuration section unavailable");
      }
      this.bytes += entry.size;
    }
    this.loaded.delete(hash);
    entry.at = this.now();
    this.loaded.set(hash, entry);
    this.evict();
    this.timer ??= setInterval(() => this.evict(), Math.min(60_000, this.options.idleMs ?? 300_000)).unref();
    return entry.data as T;
  }

  get residentBytes() { this.evict(); return this.bytes; }

  private expand<T>({ index, hash, fields }: Section): T {
    const row = { ...index };
    for (const key of fields) Object.defineProperty(row, key, {
      enumerable: true, get: () => this.load<Row>(hash)[key]
    });
    return row as T;
  }

  private open(snapshot: Snapshot): ScopedServiceConfig {
    const targets = new Map<string, Group>();
    for (const group of Object.values(snapshot.events)) {
      for (const id of group.ids) targets.set(id, group);
    }
    const result = {
      ...snapshot.base,
      tenants: snapshot.tenants.map(section => this.expand<ScopedServiceConfig["tenants"][number]>(section)),
      apps: snapshot.apps.map(section => this.expand<ScopedServiceConfig["apps"][number]>(section))
    };
    this.targets = targets;
    this.snapshot = snapshot;
    return result;
  }

  target(id: string) {
    const group = this.targets.get(id);
    return group && this.load<WebhookTarget[]>(group.hash).find(target => target.id === id);
  }

  forEvent(tenant: string, app: string | undefined, event: string): WebhookTarget[] {
    const keys = [bucket(tenant, undefined, event)];
    if (app) keys.push(bucket(tenant, app, event));
    return keys.flatMap(key => {
      const group = this.snapshot?.events[key];
      return group ? this.load<WebhookTarget[]>(group.hash) : [];
    });
  }

  read(): ScopedServiceConfig | null {
    if (!existsSync(this.file)) return null;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      if (raw.version !== 2) return raw;
      // Check the disk snapshot once on restart. Do not retain decoded sections.
      const snapshot: Snapshot = raw;
      const hashes = new Set([...snapshot.tenants, ...snapshot.apps, ...Object.values(snapshot.events)].map(item => item.hash));
      for (const hash of hashes) {
        if (digest(readFileSync(this.path(hash), "utf8")) !== hash) return null;
      }
      return this.open(snapshot);
    } catch { return null; }
  }

  write(config: ScopedServiceConfig): ScopedServiceConfig {
    const live = new Set<string>();
    const split = (row: object, keys: string[]) => {
      const index: Row = {};
      const values: Row = {};
      for (const [key, value] of Object.entries(row)) {
        if (value !== undefined) (keys.includes(key) ? index : values)[key] = value;
      }
      return { index, fields: Object.keys(values), hash: this.save(values, live) };
    };
    const { tenants, apps, webhookTargets = [], ...base } = config;
    const groups = new Map<string, WebhookTarget[]>();
    for (const target of webhookTargets) {
      const key = bucket(target.tenantId, target.appId, target.eventId);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(target);
    }
    const snapshot: Snapshot = {
      version: 2, base,
      tenants: tenants.map(row => split(row, ["id", "active", "slug", "title", "webhooksEnabled", "defaultRoleEnabled"])),
      apps: apps.map(row => split(row, ["id", "tenantId", "slug", "title", "hostnames", "shell", "defaultRoleEnabled", "userWebhooksEnabled"])),
      events: Object.fromEntries([...groups].map(([key, rows]) =>
        [key, { hash: this.save(rows, live), ids: rows.map(row => row.id) }]))
    };
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    atomic(this.file, JSON.stringify(snapshot), true);
    const result = this.open(snapshot);
    // Keep an overlap for in-flight readers of the previous snapshot.
    try {
      for (const prefix of readdirSync(this.dir)) {
        if (!/^[a-f0-9]{2}$/.test(prefix)) continue;
        for (const name of readdirSync(join(this.dir, prefix))) {
          const hash = name.slice(0, -5);
          if (!/^[a-f0-9]{64}\.json$/.test(name) || live.has(hash)) continue;
          const file = this.path(hash);
          if (statSync(file).mtimeMs < this.now() - 3_600_000) unlinkSync(file);
        }
      }
    } catch { /* Reclaim orphaned cache sections on a later successful sync. */ }
    return result;
  }

  clear(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.loaded.clear();
    this.targets.clear();
    this.snapshot = undefined;
    this.bytes = 0;
  }
}
