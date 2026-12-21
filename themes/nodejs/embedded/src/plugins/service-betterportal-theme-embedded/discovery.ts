import {
  buildOriginPolicy, inferServicePathFromViewId, resolveAppShell, resolveServiceForTenant,
  routeMountServicePath, safeServiceBaseUrl,
  type BetterPortalApp, type BetterPortalConfig, type BetterPortalEvent,
  type BetterPortalResolvedRequestContext, type BetterPortalRouteMount, type NavigationAccess
} from "@betterportal/framework";
import type { ThemeMode } from "./modes.js";
import type { EmbeddedRouteLink } from "./shell/index.js";

export const EMBED_DISCOVERY_PATH = "/.well-known/bp/embed/v1";
const noStore = { "cache-control": "private, no-store", vary: "Origin, Referer, Authorization" };

function websiteUrl(value: string): URL | undefined {
  try {
    if (!/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) return undefined;
    const url = new URL(value);
    if (url.username || url.password) return undefined;
    if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

// Only the caller identifies the website. Host is the Embedded installation.
function websiteOrigin(headers: Headers): URL | undefined {
  const origin = headers.get("origin");
  const referer = headers.get("referer");
  const website = websiteUrl(origin ?? referer ?? "");
  if (!website || (origin !== null && origin !== website.origin)) return undefined;
  if (referer !== null && websiteUrl(referer)?.origin !== website.origin) return undefined;
  return website;
}

function resolveWebsite(config: BetterPortalConfig, website: URL): BetterPortalResolvedRequestContext | undefined {
  // Ordinary service routing also compares hosts without their ports. Multiple
  // apps sharing that host cannot be disambiguated consistently downstream.
  const matches = config.apps.filter(app => app.hostnames.some(value => {
    try {
      return new URL(value.includes("://") ? value : "https://" + value).hostname === website.hostname;
    } catch { return false; }
  }));
  if (matches.length !== 1) return;
  const app = matches[0];
  const tenant = config.tenants.find(t => t.active && t.id === app.tenantId);
  const shell = resolveAppShell(config, app);
  if (!tenant || shell?.service !== "embedded" || shell.renderer !== "bootstrap5") return;
  const context = { tenant, app: { ...app, shell } };
  const declared = app.hostnames.some(value => websiteUrl(value.includes("://")
    ? value : website.protocol + "//" + value)?.origin === website.origin);
  if (!declared || !buildOriginPolicy(context).allowedOrigins.includes(website.origin)) return;
  return context;
}

function parts(path: string): string[] {
  return path.split("/").filter(Boolean);
}

function parameter(value: string): boolean {
  return value.startsWith(":") && value.length > 1;
}

// Do not let a filtered-out static or more specific route fall through to a
// broader pattern. Do not send the hidden path as a client-side exclusion.
function collides(route: BetterPortalRouteMount, hidden: BetterPortalRouteMount[]): boolean {
  const path = parts(route.path);
  const dynamic = path.filter(parameter).length;
  return hidden.some(other => {
    const pattern = parts(other.path);
    return pattern.length === path.length && pattern.filter(parameter).length <= dynamic
      && pattern.every((part, i) => part === path[i] || parameter(part) || parameter(path[i]));
  });
}

function snapshot(config: BetterPortalConfig, context: BetterPortalResolvedRequestContext,
  access: NavigationAccess, themeOrigin: string) {
  const { app, tenant } = context;
  const bases = new Map<string, string | undefined>();
  const serviceBase = (id: string) => {
    if (!bases.has(id)) {
      const binding = resolveServiceForTenant(config, id, context);
      const base = binding && safeServiceBaseUrl(binding.service);
      const url = base && websiteUrl(base);
      bases.set(id, url && url.host !== new URL(themeOrigin).host ? base : undefined);
    }
    return bases.get(id);
  };
  const routes: EmbeddedRouteLink[] = [];
  const hidden: BetterPortalRouteMount[] = [];
  const candidates = app.routes.filter(route => route.enabled).map(route => {
    const registered = route.resolvedMethods ?? route.resolvedAuth?.map(auth => auth.method);
    const methods = (registered ?? []).filter(method => access.canAccess(route, method));
    const serviceBaseUrl = methods.length ? serviceBase(route.serviceId) : undefined;
    if (route.kind === "page" && (!registered?.length || registered.includes("GET"))
      && (!serviceBaseUrl || !methods.includes("GET"))) hidden.push(route);
    return { route, methods, serviceBaseUrl };
  });
  for (const { route, methods, serviceBaseUrl } of candidates) {
    if (!serviceBaseUrl || (route.kind === "page" && methods.includes("GET") && collides(route, hidden))) continue;
    routes.push({
      id: route.id, viewId: route.viewId, kind: route.kind, href: route.path, serviceId: route.serviceId,
      serviceBaseUrl, servicePath: routeMountServicePath(route) ?? inferServicePathFromViewId(route.viewId),
      methods, fixedParams: route.fixedParams, active: false
    });
  }
  for (const fragment of app.fragments.embedded ?? []) {
    if (!access.canAccessFragment(fragment)) continue;
    const serviceBaseUrl = serviceBase(fragment.serviceId);
    if (!serviceBaseUrl) continue;
    // Keep literal encoding and raw :placeholders intact for the browser matcher.
    const start = fragment.targetPath.indexOf("?");
    const path = start < 0 ? fragment.targetPath : fragment.targetPath.slice(0, start);
    const pairs = start < 0 ? [] : fragment.targetPath.slice(start + 1).split("&")
      .filter(pair => !new URLSearchParams("?" + pair).has("_f"));
    pairs.push("_f=" + encodeURIComponent("embedded." + fragment.fragmentId));
    routes.push({
      id: "fragment:" + fragment.fragmentId, kind: "fragment", viewId: fragment.resolvedPolicy?.viewId,
      serviceId: fragment.serviceId, servicePath: path + "?" + pairs.join("&"), href: fragment.targetPath,
      methods: ["GET"], serviceBaseUrl, active: false
    });
  }
  const auth = app.auth;
  const login = auth && routes.find(route => route.kind === "page" && route.methods?.includes("GET") && route.serviceId === auth.serviceId
    && (auth.loginViewId ? route.viewId === auth.loginViewId : route.servicePath === "/login"));
  return {
    version: 1, tenantId: tenant.id, appId: app.id, authenticated: Boolean(access.user), routes,
    authServiceId: auth?.serviceId, authBaseUrl: auth && serviceBase(auth.serviceId), loginPath: login?.href
  };
}

export async function embedDiscovery(event: BetterPortalEvent, config: BetterPortalConfig | null,
  owns: (tenantId: string, serviceId: string) => boolean, navigation: (app: BetterPortalApp) => Promise<NavigationAccess>,
  themeMode: (app: BetterPortalApp) => ThemeMode
): Promise<Response> {
  const deny = () => Response.json({ error: "Website unavailable" }, { status: 403, headers: noStore });
  const { headers, method } = event.req;
  if (method !== "GET" && method !== "OPTIONS") {
    return new Response(null, { status: 405, headers: { ...noStore, allow: "GET, OPTIONS" } });
  }
  const website = websiteOrigin(headers);
  if (!website) return deny();
  if (!config) return Response.json({ error: "Awaiting configuration" }, { status: 503, headers: noStore });
  const context = resolveWebsite(config, website);
  if (!context?.app.shell || !owns(context.tenant.id, context.app.shell.serviceId)) return deny();
  const cors = { ...noStore, "access-control-allow-origin": website.origin };
  if (method === "OPTIONS") {
    const requested = (headers.get("access-control-request-headers") ?? "").toLowerCase().split(",").map(s => s.trim());
    if (!headers.has("origin") || headers.get("access-control-request-method") !== "GET"
      || requested.some(header => header && header !== "authorization" && header !== "accept")) return deny();
    return new Response(null, { status: 204, headers: { ...cors, "access-control-allow-methods": "GET",
      "access-control-allow-headers": "Authorization, Accept", "access-control-max-age": "600" } });
  }
  const access = await navigation(context.app);
  if (access.status === "unknown") {
    return Response.json({ error: "Configuration changed. Retry." }, { status: 503, headers: cors });
  }
  return Response.json({ ...snapshot(config, context, access, event.url.origin), themeMode: themeMode(context.app) }, { headers: cors });
}
