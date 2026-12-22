import { type BetterPortalApp, type NavigationAccess, type BetterPortalRouteMount } from "@betterportal/framework";
import {
  type BSBServiceConstructor,
  createConfigSchema,
  createEventSchemas,
  type Observable
} from "@bsb/base";
import * as av from "anyvali";
import {
  buildOriginPolicy,
  buildThemeAiManifest,
  ThemeLlmsDocumentPaths,
  resolveThemeLlmsContext,
  renderThemeLlmsApi,
  renderThemeLlmsDev,
  renderThemeLlmsIndex,
  renderThemeLlmsUi,
  buildServiceViewUrl,
  routeMountServicePath,
  serviceBaseUrl,
  safeServiceBaseUrl,
  eventHeaders,
  eventObservability,
  redactTelemetryUrl,
  eventSessionId,
  htmlResponse,
  jsonResponse,
  resolveAppRoute,
  resolveRequestContextDetailed,
  resolveServiceForTenant,
  resolveAppServiceOrigins,
  resolveThemeHostname,
  resolveThemeRequestContext,
  withObservedEvent,
  type BetterPortalConfig as PlatformConfig,
  type BetterPortalEvent,
  type BetterPortalRegistry,
  type JsonValue
} from "@betterportal/framework";
import {
  BPService,
  BetterPortalConfigSchema,
  BetterPortalPreviewOverridePaths,
  type BPServiceDefinition,
  type BetterPortalConfig
} from "@betterportal/plugin-bsb";
import { createHash } from "node:crypto";
import { EMBED_DISCOVERY_PATH, embedDiscovery } from "./discovery.js";
import { loadEmbeddedAsset } from "./assets.js";
import { EmbeddedDeveloperResources } from "./resources.js";
import { mode, type ThemeMode } from "./modes.js";
import { EmbeddedConfigSchemas, renderEmbeddedHostPage, type EmbeddedRouteLink } from "./shell/index.js";
import packageJson from "../../../package.json" with { type: "json" };

const PluginConfigSchema = av.object({
  host: av.string().minLength(1).default("0.0.0.0"),
  port: av.int().min(1).default(80),
  betterportal: BetterPortalConfigSchema
});

type SafeServiceTarget =
  | { ok: true; origin: string; path: string; url: string }
  | { ok: false; error: string };

const Config = createConfigSchema(
  {
    envOverridePaths: BetterPortalPreviewOverridePaths,
    name: "service-betterportal-theme-embedded",
    description: "Embedded BetterPortal theme",
    tags: ["betterportal", "theme", "embedded", "htmx"],
    documentation: ["./README.md"],
    image: "./betterportal-logo.png"
  },
  PluginConfigSchema
);

const EventSchemas = createEventSchemas({
  emitEvents: {},
  onEvents: {},
  emitReturnableEvents: {},
  onReturnableEvents: {},
  emitBroadcast: {},
  onBroadcast: {}
});

export class Plugin extends BPService<InstanceType<typeof Config>, typeof EventSchemas> {
  static Config = Config;
  static EventSchemas = EventSchemas;

  constructor(cfg: BSBServiceConstructor<InstanceType<typeof Config>, typeof EventSchemas>) {
    super({ ...cfg, eventSchemas: EventSchemas });
  }

  protected definition(): BPServiceDefinition {
    return {
      manifest: {
        pluginId: "org.betterportal.theme.embedded",
        title: "Embedded Theme",
        description: "Minimal htmx theme for embedding BetterPortal content without iframes.",
        category: "theme",
        capabilities: ["theme", "theme.embed", "theme.htmx", "theme.setup.embedded.v1"],
        shell: { service: "embedded", renderer: "bootstrap5", fragments: [] },
        configSchemas: EmbeddedConfigSchemas,
        developerResources: EmbeddedDeveloperResources
      }
    };
  }

  private themeMode(app: BetterPortalApp): ThemeMode {
    const settings = this.effectiveServiceConfig(app.tenantId, app.id);
    return mode(settings.mode) ?? mode(app.themeConfig?.mode) ?? "system";
  }

  private get betterportal(): BetterPortalConfig {
    return this.bp;
  }

  protected headerTrustOptions(): { trustedProxyHeaders?: boolean; cfProxy?: boolean } {
    return {
      trustedProxyHeaders: this.betterportal.trustedProxyHeaders,
      cfProxy: this.betterportal.cfProxy
    };
  }

  protected async onRegistered(_registry: BetterPortalRegistry, obs: Observable): Promise<void> {
    this.registerRoutes();
    await Promise.all(["embedded-core.js", "website.js", "controls.js", "website.css", "embed.js", "bootstrap.css"].map(loadEmbeddedAsset));
    obs.log.info("Embedded theme initialized");
  }

  private requirePortalConfig(): PlatformConfig {
    const cfg = this.getPortalConfig();
    if (!cfg) {
      throw new Error(
        "Embedded theme has no portal config yet - waiting for control-plane sync. Verify the theme is installed and the CP is reachable."
      );
    }
    return cfg;
  }

  private registerRoutes(): void {
    this.app.get(ThemeLlmsDocumentPaths.overview, (event) => this.handleLlmsTxt(event));
    this.app.get("/.well-known/bp/ai.json", (event) => this.handleAiManifest(event));
    this.app.get(ThemeLlmsDocumentPaths.api, (event) => this.handleLlmsApi(event));
    this.app.get(ThemeLlmsDocumentPaths.development, (event) => this.handleLlmsDev(event));
    this.app.get(ThemeLlmsDocumentPaths.ui, (event) => this.handleLlmsUi(event));
    this.app.get("/.well-known/bp/manifest", (event) => this.handleManifest(event));
    this.app.get("/.well-known/bp/public", (event) => this.handlePublicDiscovery(event));
    this.app.get("/.well-known/bp/theme/navigation", (event) => this.handleThemeNavigation(event));
    this.app.get("/**", (event) => this.handleIndex(event));
  }

  private resolveThemeAiContext(activeEvent: BetterPortalEvent): ReturnType<typeof resolveThemeLlmsContext> {
    const portalConfig = this.getPortalConfig();
    return portalConfig
      ? resolveThemeLlmsContext(portalConfig, eventHeaders(activeEvent), activeEvent.url.origin, this.headerTrustOptions())
      : null;
  }

  private handleLlmsDocument(
    event: BetterPortalEvent,
    name: string,
    render: (context: NonNullable<ReturnType<typeof resolveThemeLlmsContext>>) => string
  ): Promise<Response> {
    return withObservedEvent(event, this.observability, `theme.embedded.${name}`, (activeEvent) => {
      const context = this.resolveThemeAiContext(activeEvent);
      if (!context) return new Response("BetterPortal app context is not available yet.\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
      return new Response(render(context), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    });
  }

  private async handleAiManifest(event: BetterPortalEvent): Promise<Response> {
    return withObservedEvent(event, this.observability, "theme.embedded.ai_manifest", (activeEvent, span) => {
      const context = this.resolveThemeAiContext(activeEvent);
      return context
        ? jsonResponse(buildThemeAiManifest(context, EmbeddedDeveloperResources, span.traceId))
        : jsonResponse({ error: "Unable to resolve tenant/app AI context" }, 404);
    });
  }

  private handleLlmsTxt(event: BetterPortalEvent): Promise<Response> {
    return this.handleLlmsDocument(event, "llms_txt", renderThemeLlmsIndex);
  }

  private handleLlmsApi(event: BetterPortalEvent): Promise<Response> {
    return this.handleLlmsDocument(event, "llms_api", renderThemeLlmsApi);
  }

  private handleLlmsDev(event: BetterPortalEvent): Promise<Response> {
    return this.handleLlmsDocument(event, "llms_dev", renderThemeLlmsDev);
  }

  private handleLlmsUi(event: BetterPortalEvent): Promise<Response> {
    return this.handleLlmsDocument(event, "llms_ui", (context) => renderThemeLlmsUi(context, EmbeddedDeveloperResources));
  }

  private async handlePublicDiscovery(event: BetterPortalEvent): Promise<Response> {
    return withObservedEvent(event, this.observability, "theme.embedded.public_discovery", (activeEvent, span) => {
      const context = this.resolveThemeAiContext(activeEvent);
      if (!context) return jsonResponse({ error: "Unable to resolve tenant/app context" }, 404);
      return jsonResponse({
        protocol: "betterportal-automation.v1",
        tenantId: context.tenant.id,
        appId: context.app.id,
        tenantUrl: context.app.url,
        configManagerUrl: context.configManagerUrl,
        catalogUrl: context.catalogUrl,
        apiGuideUrl: context.apiGuideUrl,
        aiManifestUrl: "/.well-known/bp/ai.json",
        resourcesUrl: "/.well-known/bp/resources",
        managementDiscoveryUrl: context.management.discoveryUrl,
        traceId: span.traceId
      } as JsonValue);
    });
  }

  // The generic service middleware resolves the request Host and grants its
  // own CORS policy. These endpoints own their entire response instead.
  protected override async handleWithCors(event: BetterPortalEvent): Promise<unknown> {
    const path = event.url.pathname;
    if (path === EMBED_DISCOVERY_PATH) {
      return withObservedEvent(event, this.observability, "theme.embedded.discovery", () =>
        embedDiscovery(event, this.getPortalConfig(), (tenantId, shellId) => this.ownsServiceBinding(tenantId, shellId),
          app => {
            this.tagRequestContext(event, app.tenantId, app.id);
            return this.navigationAccess(event, app);
          }, app => this.themeMode(app)));
    }
    if (path === "/embed.js" || path.startsWith(EMBEDDED_ASSET_BASE_URL + "/")) {
      return withObservedEvent(event, this.observability, "theme.embedded.asset", () => this.handleAsset(event));
    }
    return super.handleWithCors(event);
  }

  private async handleAsset(event: BetterPortalEvent): Promise<Response> {
    if (!["GET", "HEAD"].includes(event.req.method)) {
      return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
    }
    const loader = event.url.pathname === "/embed.js";
    const path = loader ? "embed.js" : event.url.pathname.slice(EMBEDDED_ASSET_BASE_URL.length + 1);
    const asset = await loadEmbeddedAsset(path);
    if (!asset) return jsonResponse({ error: "Asset not found" }, 404);

    const headers: Record<string, string> = {
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
      "x-content-type-options": "nosniff",
      "cache-control": loader ? "public, max-age=300"
        : event.url.searchParams.get("v") === EMBEDDED_VERSION ? "public, max-age=31536000, immutable" : "no-cache"
    };
    if (loader) {
      headers.etag = '"' + createHash("sha256").update(asset.body).digest("base64url") + '"';
      if (event.req.headers.get("if-none-match") === headers.etag) return new Response(null, { status: 304, headers });
    }
    return htmlResponse(event.req.method === "HEAD" ? "" : asset.body, 200, asset.contentType, headers);
  }

  private logThemeContextResolutionFailure(event: BetterPortalEvent, error?: unknown): void {
    const obs = eventObservability(event);
    if (!obs) return;

    const normalizedError = error instanceof Error ? error : null;
    const portalConfig = this.getPortalConfig();
    const resolution = portalConfig
      ? resolveRequestContextDetailed(portalConfig, eventHeaders(event), "theme", this.headerTrustOptions())
      : null;
    obs.logger.warn(
      "BetterPortal embedded context not resolved: host={host} authority={authority} origin={origin} referer={referer} altUsed={altUsed} candidates={candidates}: {reason}",
      {
        host: event.req.headers.get("host") ?? "",
        authority: event.req.headers.get("authority") ?? "",
        origin: event.req.headers.get("origin") ?? "",
        referer: redactTelemetryUrl(event.req.headers.get("referer")),
        altUsed: event.req.headers.get("alt-used") ?? "",
        candidates: resolution?.candidates.map((candidate) =>
          `${candidate.source}:${candidate.host}${candidate.matchedAppId ? `->${candidate.matchedAppId}` : ""}`
        ).join(",") ?? "",
        reason: normalizedError?.message ?? "no active app matched request host/origin/referer"
      }
    );
  }

  private tagRequestContext(event: BetterPortalEvent, tenantId: string, appId: string): void {
    (event as unknown as { __bpTenantId?: string; __bpAppId?: string }).__bpTenantId = tenantId;
    (event as unknown as { __bpTenantId?: string; __bpAppId?: string }).__bpAppId = appId;
  }

  private buildRouteLinks(portalConfig: any, context: any, currentPath: string, origin: string, access: NavigationAccess): EmbeddedRouteLink[] {
    const links: EmbeddedRouteLink[] = context.app.routes.filter((route: BetterPortalRouteMount) => route.enabled &&
      (route.kind === "api" ? (route.resolvedMethods ?? []).some(method => access.canAccess(route, method)) : access.canAccess(route)))
      .flatMap((route: BetterPortalRouteMount) => {
        const binding = resolveServiceForTenant(portalConfig, route.serviceId, context);
        if (!binding) return [];
        const target = resolveSafeServiceViewTarget(binding.service, route, route.path, origin);
        return [{ id: route.id, kind: route.kind, href: route.path, requestUrl: target.ok ? target.url : undefined,
          servicePath: routeMountServicePath(route), serviceBaseUrl: safeServiceBaseUrl(binding.service),
          methods: (route.resolvedMethods ?? []).filter(method => access.canAccess(route, method)), fixedParams: route.fixedParams,
          serviceId: route.serviceId, active: route.path === currentPath }];
      });
    for (const fragment of context.app.fragments.embedded ?? []) {
      if (!access.canAccessFragment(fragment)) continue;
      const binding = resolveServiceForTenant(portalConfig, fragment.serviceId, context);
      if (!binding) continue;
      const target = resolveSafeServiceTarget(binding.service, fragment.targetPath, origin);
      if (target.ok) links.push({ id: `fragment:${fragment.fragmentId}`, href: fragment.targetPath,
        requestUrl: target.url, serviceId: fragment.serviceId, active: false });
    }
    return links;
  }

  private async handleThemeNavigation(event: BetterPortalEvent): Promise<Response> {
    const config = this.requirePortalConfig();
    const context = resolveThemeRequestContext(config, eventHeaders(event),
      resolveThemeHostname(eventHeaders(event), this.headerTrustOptions()) ?? undefined, this.headerTrustOptions());
    if (!context) return jsonResponse({ error: "Portal not found" }, 404);
    const access = await this.navigationAccess(event, context.app);
    if (access.status === "unknown") return jsonResponse({ error: "Navigation configuration changed. Retry the request." }, 503, { "cache-control": "no-store" });
    const currentPath = new URL(event.req.headers.get("hx-current-url") ?? event.url.href, event.url.origin).pathname;
    return jsonResponse({ routes: this.buildRouteLinks(config, context, currentPath, event.url.origin, access),
      authenticated: Boolean(access.user), principal: access.user ? JSON.stringify([access.user.iss, access.user.tenantId, access.user.appId, access.user.sub]) : null } as unknown as JsonValue, 200,
      { "cache-control": "no-store", vary: "Authorization, Origin, HX-Current-URL" });
  }

  private async handleIndex(event: BetterPortalEvent): Promise<Response> {
    return withObservedEvent(event, this.observability, "theme.embedded.index", async (activeEvent) => {
      const sourceHostname = resolveThemeHostname(eventHeaders(activeEvent), this.headerTrustOptions());
      const portalConfig = this.getPortalConfig();
      if (!portalConfig) {
        return new Response(
          "<!doctype html><html><body style=\"font-family:sans-serif;padding:1rem;\">" +
          "<strong>BetterPortal embedded theme is waiting for control-plane sync.</strong>" +
          "</body></html>",
          { status: 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } }
        );
      }

      const requestContext = resolveThemeRequestContext(
        portalConfig,
        eventHeaders(activeEvent),
        resolveThemeHostname(eventHeaders(activeEvent), this.headerTrustOptions()) ?? undefined,
        this.headerTrustOptions()
      );

      if (!requestContext) {
        this.logThemeContextResolutionFailure(activeEvent);
        return jsonResponse({
          error: "Unable to resolve tenant/app context for embedded theme request"
        }, 404);
      }
      this.tagRequestContext(activeEvent, requestContext.tenant.id, requestContext.app.id);

      const themeOrigin = activeEvent.url.origin;
      const currentRoute = resolveAppRoute(requestContext.app, activeEvent.url.pathname) ??
        resolveAppRoute(requestContext.app, requestContext.app.defaultRoute);

      const access = await this.navigationAccess(activeEvent, requestContext.app);
      const routeLinks = this.buildRouteLinks(portalConfig, requestContext, activeEvent.url.pathname, themeOrigin, access);
      const initialAllowed = currentRoute && access.canAccess(currentRoute);
      const initialRouteBinding = currentRoute && initialAllowed
        ? resolveServiceForTenant(portalConfig, currentRoute.serviceId, requestContext)
        : null;
      const initialSafeTarget = currentRoute && initialRouteBinding
        ? resolveSafeServiceViewTarget(
          initialRouteBinding.service,
          currentRoute,
          activeEvent.url.pathname,
          themeOrigin
        )
        : null;
      const initialRouteUrl = initialSafeTarget?.ok
        ? initialSafeTarget.url + activeEvent.url.search
        : undefined;
      const initialRouteError = initialSafeTarget && !initialSafeTarget.ok
        ? initialSafeTarget.error
        : undefined;

      const originPolicy = buildOriginPolicy(requestContext);
      const discoveryUrls = this.resolveThemeAiContext(activeEvent);

      return new Response(
        renderEmbeddedHostPage({
          title: requestContext.app.title,
          themeMode: this.themeMode(requestContext.app),
          assetBaseUrl: EMBEDDED_ASSET_BASE_URL,
          assetVersion: EMBEDDED_VERSION,
          initialRouteUrl,
          initialRouteError,
          initialServiceId: initialAllowed ? currentRoute?.serviceId : undefined,
          navigationUrl: "/.well-known/bp/theme/navigation",
          routeLinks,
          serviceOrigins: resolveAppServiceOrigins(portalConfig, requestContext),
          authServiceId: requestContext.app.auth?.serviceId,
          chrome: initialAllowed ? currentRoute?.chrome : undefined,
          aiManifestUrl: "/.well-known/bp/ai.json",
          automationCatalogUrl: discoveryUrls?.catalogUrl,
          managementDiscoveryUrl: discoveryUrls?.management.discoveryUrl,
          sessionId: eventSessionId(activeEvent)
        }),
        {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            ...(sourceHostname ? { "x-bp-source-hostname": sourceHostname } : {}),
            "cache-control": "no-store",
            "x-bp-allowed-origin": originPolicy.allowedOrigins[0] ?? ""
          }
        }
      );
    });
  }

  private async handleManifest(event: BetterPortalEvent): Promise<Response> {
    return withObservedEvent(event, this.observability, "theme.embedded.manifest", (_activeEvent, span) => {
      return jsonResponse({
        ...this.manifest,
        traceId: span.traceId
      } as JsonValue);
    });
  }

}

const EMBEDDED_ASSET_BASE_URL = "/_themes/embedded/assets";
const EMBEDDED_VERSION = packageJson.version;

function parseAbsoluteHttpUrl(value: string): URL | null {
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function normalizeOrigin(value: string): string | null {
  return parseAbsoluteHttpUrl(value)?.origin ?? null;
}

function sameOrigin(a: string, b: string): boolean {
  if (a.toLowerCase() === b.toLowerCase()) return true;
  try {
    return new URL(a).host.toLowerCase() === new URL(b).host.toLowerCase();
  } catch {
    return false;
  }
}

function resolveSafeServiceViewTarget(
  service: { hostname: string } | { endpointBaseUrl: string },
  route: Parameters<typeof buildServiceViewUrl>[1],
  currentPath: string,
  themeOrigin: string
): SafeServiceTarget {
  const viewUrl = buildServiceViewUrl(service, route, currentPath);
  if (!viewUrl) {
    return {
      ok: false,
      error: "Invalid BetterPortal route: required route parameters are unresolved."
    };
  }
  const parsed = parseAbsoluteHttpUrl(viewUrl);
  if (!parsed) {
    return {
      ok: false,
      error: "Invalid BetterPortal route: content service must use an absolute http(s) origin."
    };
  }

  if (sameOrigin(parsed.origin, themeOrigin)) {
    return {
      ok: false,
      error: "Invalid BetterPortal route: content service resolves to the theme origin."
    };
  }

  return {
    ok: true,
    origin: parsed.origin,
    path: `${parsed.pathname}${parsed.search}`,
    url: viewUrl
  };
}

function resolveSafeServiceTarget(
  service: { hostname: string } | { endpointBaseUrl: string },
  path: string,
  themeOrigin: string
): SafeServiceTarget {
  const baseUrl = serviceBaseUrl(service);
  const serviceOrigin = normalizeOrigin(baseUrl);
  if (!serviceOrigin) {
    return {
      ok: false,
      error: "Invalid BetterPortal route: content service must use an absolute http(s) origin."
    };
  }

  if (sameOrigin(serviceOrigin, themeOrigin)) {
    return {
      ok: false,
      error: "Invalid BetterPortal route: content service resolves to the theme origin."
    };
  }

  const resolvedPath = path.startsWith("/") ? path : `/${path}`;
  return {
    ok: true,
    origin: serviceOrigin,
    path: resolvedPath,
    url: `${baseUrl}${resolvedPath}`
  };
}

export { Config, EventSchemas };
