import { serviceRoute, type Snapshot } from "./routes.js";

interface Entry {
  value: string;
  owner: string;
  scope: string | null;
  expires: number | null;
  locked: boolean;
  refresh: string | null;
  refreshBefore: number | null;
}
type Store = Record<string, Entry>;
const now = () => Math.floor(Date.now() / 1000);

async function snapshot(response: Response): Promise<Snapshot> {
  if (!response.ok) throw Error("discovery");
  const config: Snapshot = await response.json();
  if (config.version !== 1 || !config.appId || !config.tenantId || !Array.isArray(config.routes)) throw Error("version");
  return config;
}

export async function connect(endpoint: string, initial: Response, invalidate: (except?: HTMLElement, discovery?: Promise<void>) => void) {
  let config = await snapshot(initial);
  const key = "bp.headers:" + config.tenantId + ":" + config.appId;
  let memory: Store = {};
  let persistence = true;
  function read(): Store {
    if (persistence) {
      try { memory = JSON.parse(localStorage.getItem(key) || "{}") ?? {}; }
      catch { persistence = false; }
    }
    return memory;
  }
  function save(entries: Store) {
    memory = entries;
    try { if (persistence) localStorage.setItem(key, JSON.stringify(entries)); }
    catch { persistence = false; }
  }

  function headers(target?: URL, owner?: string) {
    const result = new Headers();
    for (const [name, entry] of Object.entries(read())) {
      if (!entry || !entry.value || (entry.expires && entry.expires <= now())) continue;
      if (!target && name !== "authorization") continue;
      if (entry.scope && entry.scope !== target?.origin && entry.scope !== owner) continue;
      if (["authorization","x-bp-refresh"].includes(name) && entry.owner !== config.authServiceId &&
          entry.owner !== (config.authBaseUrl && new URL(config.authBaseUrl).origin)) continue;
      if (name === "x-bp-refresh" && owner !== config.authServiceId) continue;
      result.set(name, entry.value);
    }
    return result;
  }

  function directives(response: Response, source: URL, owner: string) {
    const entries = read();
    let changed = false;
    function accepts(name: string) {
      if (!/^[\w-]+$/.test(name) || name in Object.prototype) return false;
      if ((name === "authorization" || name === "x-bp-refresh") && owner !== config.authServiceId) return false;
      const previous = entries[name];
      return !previous?.locked || [owner, source.origin].includes(previous.owner);
    }
    for (const raw of response.headers.get("bp-removeheader")?.split(",") ?? []) {
      const name = raw.trim().toLowerCase();
      if (accepts(name) && entries[name]) {
        delete entries[name];
        changed = true;
      }
    }
    for (const raw of response.headers.get("bp-setheader")?.split(/,(?=\s*[^;,=]+=)/) ?? []) {
      const [pair, ...fields] = raw.split(";");
      const pos = pair.indexOf("=");
      const name = pair.slice(0, pos).trim().toLowerCase();
      if (pos < 1 || !accepts(name)) continue;
      const attrs: Record<string, string> = Object.create(null);
      for (const field of fields) {
        const separator = field.indexOf("=");
        if (separator > 0) attrs[field.slice(0, separator).trim().toLowerCase()] = field.slice(separator + 1).trim();
      }
      entries[name] = {
        owner, value: pair.slice(pos + 1).trim(), locked: attrs.locked === "true",
        scope: attrs.scope === "true" ? owner : attrs.scope === "false" ? null : attrs.scope || null,
        expires: Number(attrs.expires) || null, refresh: attrs.refresh || null, refreshBefore: Number(attrs.refreshbefore) || null
      };
      changed = true;
    }
    if (changed) save(entries);
    return changed;
  }

  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let renewal: Promise<boolean> | undefined;
  let reloading: Promise<void> | undefined;
  let lifetime: AbortSignal | undefined;
  let stale = false;
  function timeout(ms: number) {
    const limit = AbortSignal.timeout(ms);
    return lifetime ? AbortSignal.any([lifetime, limit]) : limit;
  }
  const authValue = () => headers().get("authorization");
  async function reload() {
    const epoch = ++generation;
    const updated = await snapshot(await fetch(endpoint, {mode:"cors", credentials:"omit", redirect:"error",
      headers: headers(), signal: timeout(15000), cache:"no-store"}));
    if (updated.tenantId !== config.tenantId || updated.appId !== config.appId) throw Error("context");
    if (epoch !== generation) throw new DOMException("Stale discovery", "AbortError");
    config = updated;
    stale = false;
  }
  function discover() {
    // Drop the previous permission snapshot until the new session is resolved.
    // If discovery fails, the next ready() retries this read, never the form.
    stale = true;
    config = { ...config, authenticated:false, routes:[] };
    const waiting = reload().finally(() => {
      if (reloading === waiting) reloading = undefined;
    });
    reloading = waiting;
    return waiting;
  }
  function ready() {
    return reloading ?? (stale ? discover() : undefined);
  }
  async function renew() {
    const epoch = generation;
    const {authServiceId, authBaseUrl} = config;
    const entry = read().authorization;
    if (!authBaseUrl || !authServiceId || !entry?.refresh || entry.owner !== authServiceId) return false;
    const base = authBaseUrl.replace(/\/+$/, "") + "/";
    const target = new URL(entry.refresh.replace(/^\/+/, ""), base);
    if (!target.href.startsWith(base) || target.username || target.password) return false;
    const auth = headers(target, authServiceId);
    if (!auth.has("x-bp-refresh")) return false;
    auth.set("content-type", "application/json");
    auth.set("accept","application/json");
    const signal = timeout(5000);
    try {
      const response = await fetch(target, {method:"POST", body:"{}", credentials:"omit", redirect:"error", mode:"cors",
        headers:auth, signal, cache:"no-store"});
      // A page restore can start discovery for the same credentials. Don't lose
      // the provider's rotation, but never apply it to a new login or lifetime.
      const current = read();
      if (signal.aborted || authServiceId !== config.authServiceId || authBaseUrl !== config.authBaseUrl ||
          entry.value !== current.authorization?.value ||
          auth.get("x-bp-refresh") !== current["x-bp-refresh"]?.value) return false;
      const changed = directives(response, target, authServiceId);
      // A newer snapshot started with the old credentials, or renewal signed
      // the user out. Replace the whole snapshot before any further requests.
      if (changed && (epoch !== generation || (!authValue() && config.authenticated))) await resync();
      return changed && response.ok && Boolean(authValue());
    } catch { return false; }
  }
  function refresh() {
    if (renewal) return renewal;
    const pending = renew().finally(() => {
      if (renewal === pending) renewal = undefined;
    });
    renewal = pending;
    return pending;
  }
  function schedule() {
    clearTimeout(timer);
    if (!lifetime || lifetime.aborted) return;
    const entry = read().authorization;
    if (!entry?.expires || entry.expires <= now()) return;
    const before = entry.refresh ? entry.refreshBefore ?? 60 : 0;
    const delay = Math.min(2147483000, Math.max(1000, (entry.expires - now() - before) * 1000));
    timer = setTimeout(async () => {
      const epoch = generation;
      const renewed = entry.refresh && await refresh();
      if (epoch !== generation) return; // A rejected renewal already resynced.
      if (renewed) {
        await resync();
      } else if (entry.expires! > now()) {
        timer = setTimeout(() => void resync(), (entry.expires! - now()) * 1000);
      } else await resync();
    }, delay);
  }
  async function resync(afterSignIn = false) {
    const waiting = discover();
    const epoch = generation;
    schedule();
    // Clear private views immediately on logout, but defer the fallback GET
    // until the requesting view can process its redirect with the new routes.
    if (!afterSignIn) invalidate(undefined, waiting);
    await waiting.catch(() => {});
    if (afterSignIn && epoch === generation) invalidate();
  }

  async function request(target: URL, options: RequestInit = {}, requester?: HTMLElement) {
    await ready();
    const method = options.method?.toUpperCase() ?? "GET";
    const route = serviceRoute(config, target, method);
    if (!route) throw Error("unavailable");
    let epoch = generation;
    const send = async () => {
      const outgoing = new Headers(options.headers);
      for (const name of ["authorization", "x-bp-refresh", "hx-current-url"]) outgoing.delete(name);
      const before = authValue();
      const scope = lifetime;
      const {authServiceId, authBaseUrl} = config;
      headers(target, route.serviceId).forEach((value, name) => outgoing.set(name, value));
      const response = await fetch(target, { ...options, headers: outgoing, mode:"cors", credentials:"omit",
        redirect:"error", cache:"no-store", referrerPolicy:"origin" });
      // Concurrent discovery does not undo a write. Retain the result only
      // for the original listener, account, provider and permitted service.
      const write = !["GET","HEAD","OPTIONS"].includes(method);
      if (write && epoch !== generation && reloading) await reloading.catch(() => {});
      const currentWrite = write && epoch !== generation && before === authValue() &&
        authServiceId === config.authServiceId && authBaseUrl === config.authBaseUrl &&
        (route.serviceId === authServiceId || serviceRoute(config, target, method)?.serviceId === route.serviceId);
      if (options.signal?.aborted || scope?.aborted || scope !== lifetime ||
          (epoch !== generation && !currentWrite)) throw new DOMException("Stale response", "AbortError");
      const changed = directives(response, target, route.serviceId);
      if (changed && before !== authValue()) await resync(Boolean(authValue()));
      return response;
    };
    const response = await send();
    if (response.status === 401 && method === "GET" && epoch === generation && await refresh()) {
      if (epoch !== generation) throw new DOMException("Stale response", "AbortError");
      // Recheck the original destination against the renewed permissions. The
      // initiating view owns its single retry, other views reload independently.
      const waiting = discover();
      epoch = generation;
      schedule();
      try { await waiting; }
      catch (error) {
        if (epoch === generation) invalidate();
        throw error;
      }
      if (epoch !== generation) throw new DOMException("Stale response", "AbortError");
      const permitted = config.authenticated && serviceRoute(config, target, method)?.serviceId === route.serviceId;
      invalidate(permitted && !options.signal?.aborted ? requester : undefined);
      if (!permitted) throw Error("unavailable");
      if (options.signal?.aborted) throw new DOMException("Stale response", "AbortError");
      return send();
    }
    return response;
  }

  if (!authValue() && read().authorization?.refresh) await refresh();
  if (authValue()) await reload();
  return {
    get config() { return config; },
    request,
    ready,
    listen(signal: AbortSignal) {
      if (signal.aborted) return;
      lifetime = signal;
      schedule();
      signal.addEventListener("abort", () => {
        if (lifetime !== signal) return;
        // A late renewal belongs to this mount lifetime, even if another
        // listener has already mounted by the time the response settles.
        generation++;
        clearTimeout(timer);
        renewal = undefined;
        reloading = undefined;
        stale = true;
      }, {once:true});
      window.addEventListener("storage", event => {
        if (event.key === key || event.key === null) void resync();
      }, {signal});
      window.addEventListener("pageshow", event => { if (event.persisted) void resync(); }, {signal});
    }
  };
}
