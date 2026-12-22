import type { ThemeMode } from "./modes.js";

export interface Route {
  id: string;
  viewId?: string;
  href: string;
  kind?: "page" | "api" | "fragment";
  serviceId: string;
  serviceBaseUrl: string;
  servicePath: string;
  methods?: string[];
  fixedParams?: Record<string, string>;
}
export interface Snapshot {
  version: 1;
  themeMode?: ThemeMode;
  tenantId: string;
  appId: string;
  authenticated: boolean;
  authServiceId?: string;
  authBaseUrl?: string;
  loginPath?: string;
  routes: Route[];
}

const parts = (path: string) => path.split("?")[0].split("/").filter(Boolean);
const specificity = (path: string) => parts(path).filter(piece => piece.startsWith(":")).length;
const base = (route: Route) => route.serviceBaseUrl.replace(/\/+$/, "");
const dynamic = /^:([a-zA-Z0-9_-]+)$/;
const isPage = (route: Route) => route.kind !== "api" && route.kind !== "fragment" && !route.id.startsWith("fragment:") &&
  (!route.methods || route.methods.includes("GET"));

function match(template: string, path: string) {
  const values: Record<string, string> = Object.create(null);
  const pattern = parts(template), segments = parts(path);
  if (pattern.length !== segments.length) return null;
  for (const [i, key] of pattern.entries()) {
    if (dynamic.test(key)) {
      try { values[key.slice(1)] = decodeURIComponent(segments[i]); }
      catch { return null; }
    } else if (segments[i] !== key) return null;
  }
  return values;
}

// Keep the raw pairs until after detecting whole-value placeholders. Decoding
// first would turn a literal %3Atype into a binding and lose nested URLs.
function queryFields(template: string) {
  const start = template.indexOf("?");
  if (start < 0) return [];
  return template.slice(start + 1).split("&").map(raw => {
    const equals = raw.indexOf("=");
    const param = equals < 0 ? undefined : dynamic.exec(raw.slice(equals + 1))?.[1];
    return { raw, equals, param };
  });
}

function fill(template: string, params: Record<string, unknown>) {
  const value = (name: string) => {
    const item = Object.hasOwn(params, name) ? params[name] : undefined;
    if ((typeof item !== "string" && typeof item !== "number") || ["", ".", ".."].includes(String(item))) throw Error("parameters");
    return encodeURIComponent(String(item));
  };
  const query = queryFields(template).map(({ raw, equals, param }) =>
    param ? raw.slice(0, equals + 1) + value(param) : raw
  ).join("&");
  return "/" + parts(template).map(piece => dynamic.test(piece) ? value(piece.slice(1)) : piece).join("/") +
    (query ? "?" + query : "");
}

export function websiteUrl(path: string) {
  if (!/^\/(?![\\/])/.test(path) || path.includes("\\")) throw Error("path");
  for (const part of parts(path.split("#")[0])) {
    let value: string;
    try { value = decodeURIComponent(part); } catch { throw Error("path"); }
    if (value === "." || value === "..") throw Error("path");
  }
  const url = new URL(path, location.origin);
  if (url.origin !== location.origin) throw Error("path");
  return url;
}

export function destination(snapshot: Snapshot, el: HTMLElement, current: URL) {
  const {bpRoute: pinned, bpView: view, bpComponent: component, bpFragment: fragment, bpParams: params} = el.dataset;
  if ((component != null && fragment != null) || (pinned != null && (component != null || fragment != null || view != null)) ||
      (view != null || params != null) && !(component || fragment)) throw Error("selectors");
  const name = component ?? fragment;
  if (name != null && !/^[\w.-]+$/.test(name)) throw Error("selector");
  const url = pinned != null ? websiteUrl(pinned) : current;
  const pages = snapshot.routes.filter(isPage);
  const hits = view != null ? pages.filter(r => r.viewId === view)
    : pages.filter(r => match(r.href, url.pathname)).sort((a,b) => specificity(a.href) - specificity(b.href));
  if (view != null && hits.length !== 1) throw Error("view");
  const assigned = fragment && !view ? snapshot.routes.filter(r => r.id === "fragment:" + fragment) : [];
  if (assigned.length > 1) throw Error("fragment");
  const route = assigned[0] ?? hits[0];
  if (!route) throw Error("unavailable");
  const values = view || assigned.length ? {} : match(route.href, url.pathname);
  const path = fill(route.servicePath, { ...(params ? JSON.parse(params) : {}), ...route.fixedParams, ...values });
  const target = new URL(base(route) + path);
  if (!view && !assigned.length && url.search) {
    // A reverse-mapped link already carries the service's query. Preserve its
    // raw encoding, along with duplicate website keys, exactly once.
    const mapped = target.searchParams;
    const pairs = url.search.slice(1).split("&").filter(pair => {
      const entry = new URLSearchParams(pair).entries().next().value;
      return !entry || !mapped.has(entry[0]) || mapped.has(entry[0],entry[1]);
    });
    const remaining = Array.from(url.searchParams);
    const extra = target.search.slice(1).split("&").filter(pair => {
      const entry = new URLSearchParams(pair).entries().next().value;
      if (!entry) return false;
      const i = remaining.findIndex(([key, value]) => key === entry[0] && value === entry[1]);
      if (i < 0) return true;
      remaining.splice(i, 1);
      return false;
    });
    target.search = [...extra, ...pairs].join("&");
  }
  if (name && !assigned.length) {
    // Keep website encoding and ordering intact while replacing reserved BP selectors.
    const pairs = target.search ? target.search.slice(1).split("&").filter(pair =>
      !["_c","_f"].some(key => new URLSearchParams(pair).has(key))) : [];
    pairs.push((component ? "_c=" : "_f=") + encodeURIComponent(name));
    target.search = pairs.join("&");
  }
  return {route, target};
}

export function serviceUrl(input: string, route: Route, current: URL) {
  if (!input) return current;
  return input.startsWith("/") && !input.startsWith("//")
    ? new URL(base(route) + input) : new URL(input, current);
}

interface QueryGroup { required: string[]; bindings: string[]; values: string[] }

function bindQuery(groups: QueryGroup[], args: Record<string, string>) {
  // A name shared across keys must take a value present under every key.
  // Limit exploration of ambiguous assignments on the browser main thread.
  const uses = new Map<string, QueryGroup[]>();
  for (const group of groups) {
    for (const param of group.bindings) {
      if (Object.hasOwn(args, param)) group.required.push(args[param]);
      else {
        const list = uses.get(param) ?? [];
        list.push(group);
        uses.set(param, list);
      }
    }
    for (const value of group.required) {
      const i = group.values.indexOf(value);
      if (i < 0) return false;
      group.values.splice(i, 1);
    }
  }
  const names = [...uses].sort((a,b) => b[1].length - a[1].length);
  let alternatives = 128;
  function assign(index: number): boolean {
    if (index === names.length) return groups.every(group => group.values.every(value =>
      group.required.includes(value) || group.bindings.some(name => args[name] === value)));
    const [name, list] = names[index];
    const choices = new Set(list[0].values);
    for (const value of choices) {
      // Unconstrained names take remaining values in template order.
      if (list.length > 1 && --alternatives < 0) return false;
      const taken: number[] = [];
      for (const group of list) {
        const i = group.values.indexOf(value);
        if (i < 0) break;
        group.values.splice(i, 1);
        taken.push(i);
      }
      if (taken.length === list.length) {
        args[name] = value;
        if (assign(index + 1)) return true;
        delete args[name];
      }
      for (let i = taken.length - 1; i >= 0; i--) list[i].values.splice(taken[i], 0, value);
      if (list.length === 1) break;
    }
    return false;
  }
  return assign(0);
}

function serviceMatch(routes: Route[], target: URL, method: string) {
  if (target.username || target.password) return;
  const candidates = routes.flatMap(route => {
    if (!target.href.startsWith(base(route) + "/") || !route.servicePath) return [];
    if (!(route.methods ?? ["GET"]).includes(method)) return [];
    const relative = target.pathname.slice(new URL(base(route) + "/").pathname.length);
    const args = match(route.servicePath, relative.replace(/\/__sse$/, ""));
    if (!args) return [];
    // Reserve literals and fixed values before binding the remaining query
    // values. A key can have several required values in any order.
    const groups = new Map<string, QueryGroup>();
    let constrained = 0, keys = 0;
    for (const { raw, param } of queryFields(route.servicePath)) {
      if (!raw) continue;
      const [key, template] = new URLSearchParams("?" + raw).entries().next().value!;
      let group = groups.get(key);
      if (!group) groups.set(key, group = { required: [], bindings: [], values: target.searchParams.getAll(key) });
      keys++;
      if (param && !Object.hasOwn(route.fixedParams ?? {}, param)) group.bindings.push(param);
      else {
        group.required.push(param ? route.fixedParams![param] : template);
        constrained++;
      }
    }
    if (groups.size && !bindQuery([...groups.values()], args)) return [];
    if (Object.entries(route.fixedParams ?? {}).some(([k,v]) => k in args && args[k] !== v)) return [];
    return [{route, args, constrained, keys, path: specificity(route.servicePath)}];
  });
  return candidates.sort((a,b) => a.path - b.path || b.constrained - a.constrained || b.keys - a.keys)[0];
}

export function serviceRoute(snapshot: Snapshot, target: URL, method: string) {
  return serviceMatch(snapshot.routes, target, method)?.route;
}

export function pageUrl(snapshot: Snapshot, target: URL): URL | undefined {
  if (target.pathname.endsWith("/__sse") || target.searchParams.has("_f") || target.searchParams.has("_c")) return;
  const hit = serviceMatch(snapshot.routes.filter(isPage), target, "GET");
  if (!hit) return;
  try { return websiteUrl(fill(hit.route.href, hit.args) + target.search + target.hash); }
  catch { return; }
}
