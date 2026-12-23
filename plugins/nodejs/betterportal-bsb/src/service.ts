import { ServiceWebhooks, UserChecks } from "@betterportal/framework";
import { registerServiceWebhooks } from "./webhookRoutes.js";
import { createNavigationAccess, parseAcceptHeader, resolveRequestedRepresentation, resolveRequestPermissionServiceId, type BetterPortalApp, type NavigationAccess } from "@betterportal/framework";
import { resolveThemeAuth } from "@betterportal/framework";
import {
  BSBService,
  pveOverridable,
  type BSBServiceConstructor,
  type BSBEventSchemas,
  type BSBPluginConfig,
  type BSBReferencePluginConfigType,
  type Observable
} from "@bsb/base";
import * as av from "anyvali";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import { resolve, dirname } from "node:path";
import {
  FileBackedBetterPortalConfigProvider,
  FileBackedServiceConfigStore,
  InMemoryServiceConfigStore,
  buildOriginPolicy,
  buildHostCandidates,
  findAppByHost,
  buildManifestFromRegistry,
  buildBpSchema,
  buildPreviewConfigSchema,
  decryptPreviewConfigValue,
  assertManifestOnlyDefinition,
  authorizeServiceToken,
  isServiceToken,
  isStreamHandler,
  createJwksVerifier,
  createStaticJwksVerifier,
  describeEmbeddedContextResolution,
  hostFromHeaderValue,
  registerBpWellKnownRoutes,
  registerServiceConfigRoutes,
  loadOrGenerateKeyPair,
  loadGeneratedRegistry,
  signServiceToken,
  resolveDefaultUserRoleEnabled,
  resolveEmbeddedSourceHeader,
  resolveEmbeddedRequestContext,
  resolveThemeSourceHeader,
  resolveThemeLlmsContext,
  readBoundedJsonBody,
  verifySetupToken,
  verifyServiceConfigTicket,
  ElevationRequirementSchema,
  AuthElevationError,
  ScopedServiceConfigSchema,
  type ElevationRequirement,
  type JwtClaims,
  type BpTokenIssuer,
  type AppAuthConfig,
  type AppAuthRole,
  type AuthProviderRuntimeMetadata,
  type BetterPortalResolvedRequestContext,
  type BetterPortalObservability,
  type ObservabilityAttributes,
  type BetterPortalRegistry,
  type BetterPortalShellFragmentItem,
  type RegisteredShellFragment,
  type RegisteredRoute,
  type BetterPortalThemeConfig,
  type JwtVerifier,
  type ManifestBaseFields,
  type M2MCallerMode,
  type PluginManifest,
  type PublicJwks,
  type ScopedApp,
  type ScopedServiceConfig,
  type RsaKeyPair,
  type ServiceTokenVerifier,
  type ScopedTenant,
  type BetterPortalSseContracts,
  type BetterPortalConfig as PlatformConfig,
  type ServiceConfigAction,
  type ServiceConfigStore,
  type ServiceConfigTicketClaims,
  type RouteHandlerContext,
  type RouteSitemapEntry,
  type JsonValue,
  type TenantAppValidation,
  formatTraceParent,
  toHtmlString
} from "@betterportal/framework";
import { createH3Router, MaxJsonBodyBytesSchema, isBpManagementAuthPath, isBpManagementAuthRoute, type H3AuthContext } from "@betterportal/framework/lib/adapters/h3.js";
import { BootstrapStateStore } from "./bootstrapState.js";
import { ScopedConfigCache } from "./scopedConfigCache.js";
import { ProtocolEndpointRegistry, type BetterPortalProtocolEndpoint } from "./protocolEndpoints.js";
import {
  createBetterPortalApp,
  createBetterPortalNodeHandler,
  annotateCoreHttpOutcome,
  eventObservability,
  eventTracePropagation,
  eventHeaders,
  getEventPeerIp,
  handleCorsRequest,
  htmlResponse,
  jsonResponse,
  withCoreHttpOutcome,
  type BetterPortalEvent,
  type BetterPortalH3App
} from "@betterportal/framework/lib/runtime/h3.js";
import { createBsbObservability } from "./index.js";
import {
  buildSeoDocuments,
  buildSitemapChunks,
  buildSitemapIndex,
  type RuntimeSitemapRoute
} from "./seo.js";

// Config constraint

const DEFAULT_BOOTSTRAP_STATE_PATH = "./.bp-bootstrap/state.enc";
const DEFAULT_SCOPED_CONFIG_CACHE_PATH = "./.bp-sync-cache/scoped.json";

function boundedDiagnosticList(values: ReadonlyArray<string>, limit = 4096): string {
  return values.join(",").slice(0, limit);
}

function coreJsonResponse(
  body: JsonValue,
  status: number,
  code: string,
  reason: string,
  attributes?: ObservabilityAttributes
): Response {
  return withCoreHttpOutcome(jsonResponse(body, status), { code, reason, attributes });
}

export interface BPServiceConfig {
  maxJsonBodyBytes?: number;
  host: string;
  port: number;
  betterportal?: BetterPortalConfig;
  bpConfigPath?: string;
  configApiToken?: string;
  allowDevConfigToken?: boolean;
  previewConfigKey?: string;
  controlPlaneUrl?: string;
  serviceApiKey?: string;
  bootstrapStatePath?: string;
  trustedProxyHeaders?: boolean;
  cfProxy?: boolean;
  trustedProxyIps?: string[];
}

type BPServicePluginConfig = BSBPluginConfig<av.BaseSchema<unknown, BPServiceConfig>>;

export interface BetterPortalConfig {
  /** Host-owned encoded non-multipart write-body limit; defaults to 1 MiB. */
  maxJsonBodyBytes?: number;
  bpConfigPath?: string;
  configApiToken?: string;
  allowDevConfigToken?: boolean;
  previewConfigKey?: string;
  controlPlaneUrl?: string;
  serviceApiKey?: string;
  bootstrapStatePath?: string;
  /**
   * Local cache of the scoped platform config delivered by the CP. Persisted
   * on each sync so the service can serve requests immediately on restart,
   * without sharing CM's source-of-truth bp-config.yaml. Default is per-service.
   */
  scopedConfigCachePath?: string;
  scopedConfigIdleMs?: number;
  scopedConfigMaxBytes?: number;
  webhookDirectory?: string;
  trustedProxyHeaders?: boolean;
  cfProxy?: boolean;
  trustedProxyIps?: string[];
}

// The control plane accepts the same settings but has no preview credentials to inject.
function serviceConfigSchema(preview: boolean) {
  const eligible = preview ? pveOverridable : <T>(schema: T) => schema;
  return av.optional(av.object({
    maxJsonBodyBytes: MaxJsonBodyBytesSchema,
    bpConfigPath: av.optional(av.string().minLength(1)),
    // Optional dev-only shared secret for the static config-token fallback. NOT
    // set by default - production verifies CP-signed tickets via the CP JWKS and
    // never needs this. The fallback requires allowDevConfigToken in BSB config.
    configApiToken: av.optional(av.string().minLength(1)),
    allowDevConfigToken: av.bool().default(false),
    previewConfigKey: eligible(av.optional(av.string().minLength(1).describe("Preview configuration encryption key", { sensitive: true, writeonly: true }))),
    // NOTE: there is deliberately no operator-supplied config encryption key.
    // The key is generated (256-bit, CSPRNG) at install and persisted in the
    // bootstrap state; see resolveConfigEncryptionKey.
    controlPlaneUrl: eligible(av.optional(av.string().minLength(1))),
    serviceApiKey: eligible(av.optional(av.string().minLength(1).describe("Control-plane service credential", { sensitive: true, writeonly: true }))),
    bootstrapStatePath: av.string().minLength(1).default(DEFAULT_BOOTSTRAP_STATE_PATH),
    scopedConfigIdleMs: av.optional(av.int().min(1000).max(86_400_000)),
    scopedConfigMaxBytes: av.optional(av.int().min(1024)),
    webhookDirectory: av.optional(av.string().minLength(1)),
    scopedConfigCachePath: av.string().minLength(1).default(DEFAULT_SCOPED_CONFIG_CACHE_PATH),
    trustedProxyHeaders: av.bool().default(false),
    cfProxy: av.bool().default(false),
    // Proxy-supplied host headers (X-Forwarded-Host, Forwarded, CF-*) are only
    // honoured when the direct socket peer IP is in this allowlist. Empty list
    // (the default) means proxy headers are never trusted, even if
    // trustedProxyHeaders/cfProxy are enabled.
    trustedProxyIps: av.array(av.string().minLength(1)).default([])
  }));
}

export const BetterPortalConfigSchema = serviceConfigSchema(true);
export const BetterPortalManagerConfigSchema = serviceConfigSchema(false);

/** Validate the credential destination shared by sync, install, and management requests. */
function normalizeControlPlaneUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error("Control-plane URL must be an absolute HTTPS URL (HTTP is allowed only on loopback)"); }
  const authority = value.split("://")[1]?.split(/[/?#]/)[0] ?? "";
  const host = authority.startsWith("[") ? authority.slice(0, authority.indexOf("]") + 1) : authority.split(":")[0];
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(host.toLowerCase());
  if (url.username || url.password || url.search || url.hash
    || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) {
    throw new Error("Control-plane URL must use HTTPS without userinfo, query or fragment (HTTP is allowed only on loopback)");
  }
  // Issuer matching is exact; validation must not rewrite configured ports or paths.
  return value.trim().replace(/\/+$/, "");
}

// Service definition

export type AuthoritativeServiceType = "auth" | "theme";

export type AuthoritativeServiceMutation<T extends AuthoritativeServiceType> =
  T extends "auth"
    ? { roles: AppAuthRole[] }
    : { themeConfig: BetterPortalThemeConfig };

export interface BPServiceDefinition {
  manifest: ManifestBaseFields;
}

export interface BPServiceClientRuntime {
  readonly baseUrl: string;
  readonly headers: Record<string, string> | (() => Record<string, string>);
  readonly token: () => string;
  readonly fetch: typeof globalThis.fetch;
}

export interface BetterPortalSseEmitScope {
  readonly tenantId: string;
  readonly appId: string;
}

export interface BetterPortalRuntime {
  readonly sse: {
    emit<TViewId extends Extract<keyof BetterPortalSseContracts, string>>(
      viewId: TViewId,
      scope: BetterPortalSseEmitScope,
      input: BetterPortalSseContracts[TViewId]
    ): void;
  };
}

// Base class

export abstract class BPService<
  TConfig extends BSBReferencePluginConfigType & BPServicePluginConfig = BPServicePluginConfig,
  TEvents extends BSBEventSchemas = BSBEventSchemas
> extends BSBService<TConfig, TEvents> {

  /** Build-time metadata extraction without constructing or starting the service. */
  static getBPDefinition(this: { prototype: { definition(): BPServiceDefinition } }): BPServiceDefinition {
    const definition = this.prototype.definition.call(Object.create(this.prototype));
    assertManifestOnlyDefinition(definition);
    return definition;
  }

  private readonly bpPluginVersion: string;

  private get service(): BPServiceConfig {
    return this.config;
  }

  protected get bp(): BetterPortalConfig {
    const cfg = this.service;
    if (cfg.betterportal) {
      return cfg.betterportal;
    }

    return {
      maxJsonBodyBytes: cfg.maxJsonBodyBytes,
      bpConfigPath: cfg.bpConfigPath,
      configApiToken: cfg.configApiToken,
      allowDevConfigToken: cfg.allowDevConfigToken,
      previewConfigKey: cfg.previewConfigKey,
      controlPlaneUrl: cfg.controlPlaneUrl,
      serviceApiKey: cfg.serviceApiKey,
      trustedProxyHeaders: cfg.trustedProxyHeaders,
      cfProxy: cfg.cfProxy,
      trustedProxyIps: cfg.trustedProxyIps
    };
  }

  /**
   * Resolve header-trust options for a request. Proxy-supplied host headers are
   * only honoured when the request's direct socket peer IP is in the configured
   * `trustedProxyIps` allowlist - otherwise an attacker connecting directly
   * could spoof X-Forwarded-Host/Forwarded/CF-* to impersonate another tenant.
   */
  protected headerTrustOptions(event: BetterPortalEvent): { trustedProxyHeaders?: boolean; cfProxy?: boolean } {
    const peerIp = getEventPeerIp(event);
    const allowlist = this.bp.trustedProxyIps ?? [];
    const peerIsTrustedProxy = !!peerIp && allowlist.includes(peerIp);
    if (!peerIsTrustedProxy) {
      return { trustedProxyHeaders: false, cfProxy: false };
    }
    return {
      trustedProxyHeaders: this.bp.trustedProxyHeaders,
      cfProxy: this.bp.cfProxy
    };
  }
  readonly initBeforePlugins: string[] = [];
  readonly initAfterPlugins: string[] = [];
  readonly runBeforePlugins: string[] = [];
  readonly runAfterPlugins: string[] = [];
  protected readonly requireBetterPortalConfigSource: boolean = true;

  protected app!: BetterPortalH3App;
  protected server!: Server;
  protected observability!: BetterPortalObservability;
  protected manifest!: PluginManifest;
  protected configStore: ServiceConfigStore = new InMemoryServiceConfigStore();
  private runtimeConfigEncryptionKey: string | undefined;
  private previewConfigRevision: string | undefined;
  private configProvider: FileBackedBetterPortalConfigProvider | null = null;
  /** Most recent local configuration read during app/tenant validation. */
  private localRoleConfig?: Pick<PlatformConfig, "apps" | "tenants">;
  private scopedConfig: ScopedServiceConfig | null = null;
  private registeredRoutes: ReadonlyArray<RegisteredRoute> = [];
  private scopedConfigCache!: ScopedConfigCache;
  private webhookRuntime?: ServiceWebhooks;
  private lastSync?: number;
  private webhookConfigFresh(): boolean {
    return this.lastSync !== undefined && performance.now() - this.lastSync < 60_000;
  }
  protected readonly userChecks = new UserChecks((id, tenant, app) => this.m2mClient(id, tenant, app));
  private s2sKeyPair: RsaKeyPair | null = null;
  private s2sIdentityReady = false;
  private sseAbortController: AbortController | null = null;
  private syncReconnectTimer?: ReturnType<typeof setTimeout>;
  /** Manifest acceptance is separate from receiving a cached config over SSE. */
  private manifestSync: { state: "pending" | "retrying" | "synced"; lastAttemptAt?: string; lastSuccessAt?: string; outcome?: string; correlationId?: string } = { state: "pending" };
  private readonly seoProbeCache = new Map<string, {
    expiresAt: number;
    data?: RuntimeSitemapRoute[];
    error?: Error;
    pending?: Promise<RuntimeSitemapRoute[]>;
  }>();
  protected bootstrapState!: BootstrapStateStore;

  /**
   * Synthesize a BetterPortalConfig-shaped view from the synced scoped config.
   * Lets shell services that need the full-portal-config API (for
   * `resolveThemeRequestContext` / `resolveServiceForTenant`) operate without
   * sharing CM's bp-config.yaml. Returns null until the first sync completes.
   */
  protected getPortalConfig(): PlatformConfig | null {
    const s = this.scopedConfig;
    if (!s) return null;
    const manifestCache = [...new Map(s.apps
      .filter((app) => app.shell)
      .map((app) => [app.shell!.serviceId, {
        serviceId: app.shell!.serviceId,
        shell: {
          service: app.shell!.service,
          renderer: app.shell!.renderer,
          fragments: []
        }
      }])).values()];
    return {
      configManagement: {
        adminTenantId: s.configManagement?.adminTenantId,
        managementAppId: s.configManagement?.managementAppId,
        auth: { mechanism: "none", requiredPermissions: [] }
      } as any,
      platformServices: [],
      sharedServiceCatalog: [],
      sharedServiceActivations: [],
      manifestCache,
      tenants: s.tenants.map((t) => ({
        id: t.id,
        slug: t.slug,
        title: t.title,
        active: t.active,
        defaultRoleEnabled: t.defaultRoleEnabled,
        get branding() { return t.branding; },
        get services() { return (t.services ?? []).map((svc) => ({ ...svc, apiKeyHash: "" })) as any; },
        get activatedPlatformServices() { return [...(t.activatedPlatformServices ?? [])]; }
      })) as any,
      apps: s.apps.map((a) => ({
        id: a.id,
        tenantId: a.tenantId,
        defaultRoleEnabled: a.defaultRoleEnabled,
        slug: a.slug,
        title: a.title,
        hostnames: [...a.hostnames],
        get originOverrides() { return [...(a.originOverrides ?? [])]; },
        get refererOverrides() { return [...(a.refererOverrides ?? [])]; },
        shell: a.shell ? { serviceId: a.shell.serviceId } : undefined,
        get themeConfig() { return a.themeConfig; },
        get defaultRoute() { return a.defaultRoute ?? "/"; },
        get routes() { return [...a.routes]; },
        get menu() { return [...(a.menu ?? [])]; },
        get slots() { return [...(a.slots ?? [])]; },
        get fragments() { return a.fragments; },
        get shellFragments() { return a.shellFragments; },
        get managementAuthServiceOrigins() { return a.managementAuthServiceOrigins; },
        get auth() { return a.auth; }
      })) as any
    } as unknown as PlatformConfig;
  }
  protected isDefaultUserRoleEnabled(tenantId: string, appId: string): boolean {
    if (this.scopedConfig) {
      return this.scopedConfig.apps.some(app =>
        app.tenantId === tenantId && app.id === appId && app.defaultRoleEnabled === true
      );
    }
    const tenant = this.localRoleConfig?.tenants.find(candidate => candidate.id === tenantId && candidate.active);
    const app = this.localRoleConfig?.apps.find(candidate => candidate.id === appId && candidate.tenantId === tenantId);
    return !!tenant && !!app && resolveDefaultUserRoleEnabled(app, tenant);
  }

  private resolvedApiKey: string | null = null;
  private resolvedCpUrl: string | null = null;
  private installInProgress = false;
  private setupVerifications = 0;
  private inSetupMode: boolean = false;

  protected abstract definition(): BPServiceDefinition;

  protected onRegistered?(registry: BetterPortalRegistry, obs: Observable): void | Promise<void>;

  private protocolEndpoints?: ProtocolEndpointRegistry;

  /** Register an independently authenticated native protocol and its narrow CORS policy.
   * Call in onRegistered. This never creates a BP caller context or bypasses a generated BP route.
   * The handler owns protocol authorization, resource validation, readiness and request limits.
   */
  protected registerProtocolEndpoint(endpoint: BetterPortalProtocolEndpoint): void {
    this.protocolEndpoints ??= new ProtocolEndpointRegistry();
    this.protocolEndpoints.register(endpoint, this.registeredRoutes.flatMap(route => [route.path,
      ...(route.sse || isStreamHandler(route.handlers.GET) ? [`${route.path}/__sse`] : [])]));
  }

  private registerShellFragmentRoutes(registry: BetterPortalRegistry): void {
    if (!registry.shellFragments?.length) return;
    this.app.get("/.well-known/bp/shell/fragment/**", async (event) => {
      let id: string;
      try {
        id = decodeURIComponent(event.url.pathname.slice("/.well-known/bp/shell/fragment/".length));
      } catch {
        return withCoreHttpOutcome(new Response("", { status: 400 }), {
          code: "fragment.request_invalid",
          reason: "Shell fragment identifier is not valid URL encoding"
        });
      }
      const definition = registry.shellFragments!.find((fragment) => fragment.id === id);
      if (!definition) {
        return withCoreHttpOutcome(new Response("", { status: 404 }), {
          code: "fragment.definition_not_found",
          reason: "Shell fragment is not defined by this service",
          attributes: { "bp.fragment.id": id }
        });
      }
      const requestContext = this.resolveHandlerContext(event);
      const activeShell = (requestContext.app as BetterPortalResolvedRequestContext["app"] | undefined)?.shell;
      if (!requestContext.tenant || !requestContext.app || activeShell?.service !== this.manifest.shell?.service) {
        return withCoreHttpOutcome(new Response("", { status: 404 }), {
          code: "fragment.shell_mismatch",
          reason: "Shell fragment is unavailable for the resolved app shell",
          attributes: {
            "bp.fragment.id": id,
            "bp.shell.requested": activeShell?.service ?? "",
            "bp.shell.service": this.manifest.shell?.service ?? ""
          }
        });
      }
      const app = requestContext.app;
      const auth = await resolveThemeAuth(app, event.req.headers);
      const activeShellServiceId = app.shell!.serviceId;
      const settings = app.shellFragments?.[activeShellServiceId] ?? {};
      const setting = settings[id];
      if (setting?.mode === "none") return new Response(null, { status: 204 });

      const renderBuiltIn = (fragment: RegisteredShellFragment): string => toHtmlString(fragment.render({
        auth,
        tenant: requestContext.tenant!,
        app,
        config: this.effectiveServiceConfig(requestContext.tenant!.id, app.id),
        request: { url: event.url.toString() },
        fragmentId: fragment.id,
        items: []
      }));
      const renderItem = (item: any): string => {
        if (item?.source === "shell") {
          const child = registry.shellFragments!.find((fragment) => fragment.id === item.fragmentId && fragment.kind === "fragment");
          return child ? renderBuiltIn(child) : "";
        }
        if (item?.source !== "service") return "";
        if (typeof item.targetPath !== "string" || !item.targetPath.startsWith("/")) return "";
        const service = requestContext.tenant!.services.find((candidate) => candidate.enabled && candidate.id === item.serviceId);
        const mounted = app.routes.some((route) => route.enabled !== false
          && route.serviceId === item.serviceId
          && (route.resolvedServicePath ?? route.targetPath) === item.targetPath);
        if (!service || !mounted) return "";
        const serviceUrl = new URL(service.hostname);
        const target = new URL(item.targetPath, serviceUrl);
        if (target.origin !== serviceUrl.origin) return "";
        target.searchParams.set("_f", item.fragmentId);
        const escape = (value: string) => value.replace(/[&<>"']/g, (character) => ({
          "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
        })[character]!);
        return `<bp-route data-bp-route data-bp-mode="embed" data-bp-state="loading" aria-busy="true" data-bp-service="${escape(item.serviceId)}" hx-get="${escape(target.toString())}" hx-trigger="load, bp:route-retry" hx-target="this" hx-swap="none" style="display:contents"><template data-bp-route-state="ok"><template data-bp-route-insertion></template></template></bp-route>`;
      };

      if (definition.kind === "fragment") {
        const html = setting?.mode === "override" ? renderItem(setting.item) : renderBuiltIn(definition);
        return htmlResponse(html, 200, "text/html; mode=fragment", { "cache-control": "no-store" });
      }
      const legacyFragments = app.fragments[definition.id] ?? [];
      const legacySlots = app.slots.flatMap((slot) => {
        if (!slot.enabled || !slot.slotId.startsWith(`${definition.id}.`)) return [];
        const route = app.routes.find((candidate) => candidate.enabled !== false
          && candidate.serviceId === slot.serviceId
          && candidate.viewId === slot.viewId);
        const targetPath = route?.resolvedServicePath ?? route?.targetPath;
        return targetPath ? [{ source: "service" as const, serviceId: slot.serviceId, fragmentId: slot.slotId, targetPath }] : [];
      });
      let configuredItems: BetterPortalShellFragmentItem[];
      if (setting?.mode === "items") configuredItems = setting.items;
      else if (setting?.mode === "override") configuredItems = [setting.item];
      else if (setting === undefined && legacyFragments.length > 0) configuredItems = legacyFragments
        .filter((item) => item.enabled)
        .map((item) => ({
          source: "service" as const,
          ...item,
          fragmentId: item.fragmentId.includes(".") ? item.fragmentId : `${definition.id}.${item.fragmentId}`
        }));
      else if (setting === undefined && legacySlots.length > 0) configuredItems = legacySlots;
      else configuredItems = (definition.defaultItems ?? []).map((fragmentId) => ({ source: "shell" as const, fragmentId }));
      const html = toHtmlString(definition.render({
        auth,
        tenant: requestContext.tenant,
        app,
        config: this.effectiveServiceConfig(requestContext.tenant.id, app.id),
        request: { url: event.url.toString() },
        fragmentId: definition.id,
        items: configuredItems.map(renderItem)
      }));
      return htmlResponse(html, 200, "text/html; mode=fragment", { "cache-control": "no-store" });
    });
  }

  protected readonly betterPortal: BetterPortalRuntime = {
    sse: {
      emit: (viewId, scope, input) => this.emitSse(viewId, scope, input)
    }
  };

  protected controlPlaneCredentials(): { url: string; apiKey: string } | null {
    if (!this.resolvedCpUrl || !this.resolvedApiKey) return null;
    return { url: normalizeControlPlaneUrl(this.resolvedCpUrl), apiKey: this.resolvedApiKey };
  }

  /**
   * Resolve an installed-service dependency from the last-known-good snapshot.
   * The returned shape is accepted directly by generated BP clients.
   */
  public m2mClient(
    requestId: string,
    ctx: Pick<RouteHandlerContext, "tenant" | "app" | "obs" | "rawEvent">
  ): BPServiceClientRuntime;
  public m2mClient(requestId: string, tenantId: string, appId: string): BPServiceClientRuntime;
  public m2mClient(
    requestId: string,
    tenantOrContext: string | Pick<RouteHandlerContext, "tenant" | "app" | "obs" | "rawEvent">,
    appIdArgument?: string
  ): BPServiceClientRuntime {
    const tenantId = typeof tenantOrContext === "string" ? tenantOrContext : tenantOrContext.tenant.id;
    const appId = typeof tenantOrContext === "string" ? appIdArgument : tenantOrContext.app.id;
    if (!appId) throw new Error("BetterPortal app id is required for S2S calls");
    const parent = typeof tenantOrContext === "string" ? undefined : tenantOrContext.obs;
    const event = typeof tenantOrContext === "string" ? undefined : tenantOrContext.rawEvent as BetterPortalEvent | undefined;
    const { keyPair, binding, target } = this.resolveM2MClient(requestId, tenantId, appId, "service");
    return {
      baseUrl: target.hostname.replace(/\/+$/, ""),
      headers: {
        "X-BP-Service-Id": binding.sourceServiceId,
        "X-BP-Tenant-Id": tenantId,
        "X-BP-App-Id": appId
      },
      token: () => signServiceToken({
        keyPair,
        sourceServiceId: binding.sourceServiceId,
        targetServiceId: binding.targetServiceId,
        tenantId,
        appId,
        bindingId: binding.id
      }),
      fetch: this.m2mFetch({ requestId, mode: "service", tenantId, appId, binding, target }, parent, event)
    };
  }

  /** Resolve an installed-service dependency while preserving the current BP user identity. */
  public delegatedM2mClient(requestId: string, ctx: Pick<RouteHandlerContext, "tenant" | "app" | "user" | "obs" | "rawEvent">): BPServiceClientRuntime {
    if (!ctx.user) throw new Error("Delegated S2S calls require an authenticated BP user");
    const event = ctx.rawEvent as BetterPortalEvent | undefined;
    const authorization = event?.req.headers.get("authorization") ?? "";
    const userToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    if (!userToken || isServiceToken(userToken)) throw new Error("Delegated S2S calls require the original BP user bearer token");

    const tenantId = ctx.tenant.id;
    const appId = ctx.app.id;
    const { keyPair, binding, target } = this.resolveM2MClient(requestId, tenantId, appId, "delegated");
    return {
      baseUrl: target.hostname.replace(/\/+$/, ""),
      headers: () => ({
        "X-BP-Service-Authorization": `Bearer ${signServiceToken({
          keyPair,
          sourceServiceId: binding.sourceServiceId,
          targetServiceId: binding.targetServiceId,
          tenantId,
          appId,
          bindingId: binding.id
        })}`,
        "X-BP-Service-Id": binding.sourceServiceId,
        "X-BP-Tenant-Id": tenantId,
        "X-BP-App-Id": appId
      }),
      token: () => userToken,
      fetch: this.m2mFetch({ requestId, mode: "delegated", tenantId, appId, binding, target }, ctx.obs, event)
    };
  }

  private m2mFetch(
    context: {
      requestId: string;
      mode: M2MCallerMode;
      tenantId: string;
      appId: string;
      binding: { sourceServiceId: string; targetServiceId: string };
      target: { hostname: string };
    },
    parent?: BetterPortalObservability,
    event?: BetterPortalEvent
  ): typeof globalThis.fetch {
    return async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const attributes = {
        "http.request.method": request.method,
        "server.address": url.host,
        "url.path": url.pathname,
        "bp.s2s.request_id": context.requestId,
        "bp.s2s.mode": context.mode,
        "bp.s2s.source_service_id": context.binding.sourceServiceId,
        "bp.s2s.target_service_id": context.binding.targetServiceId,
        "bp.tenant.id": context.tenantId,
        "bp.app.id": context.appId
      };
      const span = parent?.startSpan("bp.s2s.request", attributes)
        ?? createBsbObservability(this.createTrace("bp.s2s.request", attributes));
      const propagation = event ? eventTracePropagation(event) : {};
      const headers = new Headers(request.headers);
      headers.set("traceparent", formatTraceParent({
        traceId: span.traceId,
        spanId: span.spanId,
        traceFlags: propagation.parent?.traceFlags ?? 1
      }));
      if (propagation.parent?.traceState) headers.set("tracestate", propagation.parent.traceState);
      else headers.delete("tracestate");
      if (propagation.baggage) headers.set("baggage", propagation.baggage);
      else headers.delete("baggage");
      const tracedRequest = new Request(request, { headers });
      const startedAt = performance.now();
      try {
        const response = await globalThis.fetch(tracedRequest);
        span.end({
          "http.response.status_code": response.status,
          "duration.ms": Math.round((performance.now() - startedAt) * 100) / 100
        });
        return response;
      } catch (error) {
        const normalized = error instanceof Error ? error : new Error(String(error));
        span.error(normalized, { "error.name": normalized.name });
        span.end({ "duration.ms": Math.round((performance.now() - startedAt) * 100) / 100 });
        throw error;
      }
    };
  }

  private resolveM2MClient(requestId: string, tenantId: string, appId: string, mode: M2MCallerMode) {
    const policy = this.scopedConfig?.m2m;
    const keyPair = this.s2sKeyPair;
    if (!policy || !keyPair || !this.s2sIdentityReady) {
      throw new Error("BetterPortal S2S identity is not registered in the current config snapshot");
    }
    const binding = policy.bindings.find((candidate) =>
      candidate.enabled
      && candidate.mode === mode
      && candidate.requestId === requestId
      && candidate.tenantId === tenantId
      && (!candidate.appId || candidate.appId === appId)
      && policy.localServiceIds.includes(candidate.sourceServiceId)
    );
    if (!binding) throw new Error(`No enabled ${mode} S2S binding for request ${requestId}`);
    const grant = policy.grants.find((candidate) =>
      candidate.enabled
      && candidate.bindingId === binding.id
      && candidate.tenantId === tenantId
      && (!candidate.appId || candidate.appId === appId)
    );
    if (!grant) throw new Error(`No enabled ${mode} S2S grant for request ${requestId}`);
    const target = policy.services.find((candidate) => candidate.id === binding.targetServiceId);
    if (!target) throw new Error("S2S target service is missing from the current config snapshot");
    return { keyPair, binding, target };
  }
  private initializeS2SIdentity(obs: Observable): void {
    if (!this.requireBetterPortalConfigSource || this.inSetupMode || this.s2sKeyPair) return;
    const bootstrapPath = resolve(this.bp.bootstrapStatePath ?? DEFAULT_BOOTSTRAP_STATE_PATH);
    const keyPath = resolve(dirname(bootstrapPath), "s2s-key.json");
    this.s2sKeyPair = loadOrGenerateKeyPair(keyPath);
    this.updateS2SIdentityState(obs);
  }

  private updateS2SIdentityState(obs: Observable): void {
    const registered = this.scopedConfig?.serviceIdentity;
    this.s2sIdentityReady = Boolean(
      this.s2sKeyPair
      && registered?.publicKeyPem === this.s2sKeyPair.publicKeyPem
      && registered?.keyId === this.s2sKeyPair.kid
    );
    if (registered?.publicKeyPem && this.s2sKeyPair && !this.s2sIdentityReady) {
      obs.log.error("Local S2S key does not match the registered service identity; outbound S2S calls are disabled");
    }
  }

  private getServiceTokenVerifier(): ServiceTokenVerifier | undefined {
    const policy = this.scopedConfig?.m2m;
    if (!policy) return undefined;
    return {
      verify: async (token, context) => {
        const authorized = await authorizeServiceToken(token, {
          policy,
          tenantId: context.tenantId,
          appId: context.appId,
          viewId: context.viewId,
          method: context.method,
          mode: context.mode,
          sourceServiceId: context.sourceServiceId,
          requiredPermissions: context.requiredPermissions
        });
        return authorized.claims;
      }
    };
  }

  protected isAuthoritativeService(tenantId: string, appId: string, serviceType: AuthoritativeServiceType): boolean {
    const scoped = this.scopedConfig;
    if (!scoped) return false;
    const tenant = scoped.tenants.find((candidate) => candidate.id === tenantId && candidate.active);
    const app = scoped.apps.find((candidate) => candidate.id === appId && candidate.tenantId === tenantId);
    if (!tenant || !app) return false;

    const mountedServiceId = serviceType === "auth" ? app.auth?.serviceId : app.shell?.serviceId;
    if (!mountedServiceId) return false;
    const identityId = scoped.serviceIdentity?.id;

    return tenant.services.some((service) =>
      service.enabled !== false
      && service.id === mountedServiceId
      && (
        service.serviceId === this.manifest.pluginId
        || service.sharedServiceId === this.manifest.pluginId
        || (identityId !== undefined && (service.id === identityId || service.sharedServiceId === identityId))
      )
    );
  }

  protected async updateAuthoritativeService<T extends AuthoritativeServiceType>(
    tenantId: string,
    appId: string,
    serviceType: T,
    mutation: AuthoritativeServiceMutation<T>
  ): Promise<void> {
    const credentials = this.controlPlaneCredentials();
    if (!credentials) throw new Error("BetterPortal control-plane credentials are unavailable.");

    const response = await fetch(`${credentials.url}/.well-known/bp/admin/services/self-mutation`, {
      redirect: "error",
      method: "PUT",
      headers: {
        Accept: "application/json",
        "content-type": "application/json",
        Authorization: `Bearer ${credentials.apiKey}`
      },
      body: JSON.stringify({
        tenantId,
        appId,
        type: serviceType,
        mutation
      })
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Config Manager self-mutation failed: ${response.status} ${body}`);
    }
  }

  /**
   * Override to provide a JWT verifier for incoming requests.
   * Receives the resolved tenant/app context. Missing verifiers fail closed for protected operations and yield anonymous optional-auth context.
   */
  protected getJwtVerifier(_tenantId: string, _appId: string): JwtVerifier | undefined {
    return this.getConfiguredJwtVerifier(_tenantId, _appId);
  }

  /** Verify the caller once before projecting menus and route metadata. Never trust browser role hints. */
  protected async navigationAccess(event: BetterPortalEvent, app: BetterPortalApp): Promise<NavigationAccess> {
    const snapshot = this.scopedConfig;
    let user: import("@betterportal/framework").JwtClaims | undefined;
    const bearer = event.req.headers.get("authorization");
    if (bearer?.startsWith("Bearer ")) {
      try {
        user = await this.getJwtVerifier(app.tenantId, app.id)?.verify(bearer.slice(7), { tenantId: app.tenantId, appId: app.id });
      } catch { /* Invalid, expired or unavailable credentials yield the anonymous projection. */ }
    }
    if (snapshot !== this.scopedConfig) return { status: "unknown", permissions: [], canAccess: () => false, canAccessFragment: () => false };
    return createNavigationAccess(app, user, this.getServiceIdAliases(app.tenantId), {
      tenantId: this.scopedConfig?.configManagement?.adminTenantId,
      appId: this.scopedConfig?.configManagement?.managementAppId
    });
  }

  private configuredJwtVerifiers?: Map<string, { metadata: string; verifier: JwtVerifier }>;

  private getConfiguredJwtVerifier(tenantId: string, appId: string): JwtVerifier | undefined {
    const auth = this.getAppAuthConfig(tenantId, appId);
    if (!auth) return undefined;
    const key = `${tenantId}:${appId}`;
    const metadata = JSON.stringify([auth.expectedIssuer, auth.expectedAudience, auth.jwksUri, auth.publicKeys]);
    const verifiers = this.configuredJwtVerifiers ??= new Map();
    const cached = verifiers.get(key);
    if (cached?.metadata === metadata) return cached.verifier;
    const common = { expectedIssuer: auth.expectedIssuer, expectedAudience: auth.expectedAudience, expectedTokenType: "access" as const };
    const verifier = auth.publicKeys
      ? createStaticJwksVerifier({ ...common, jwks: auth.publicKeys })
      : createJwksVerifier({ ...common, jwksUri: auth.jwksUri });
    if (verifiers.size >= 256) verifiers.delete(verifiers.keys().next().value!);
    verifiers.set(key, { metadata, verifier });
    return verifier;
  }

  /**
   * Override to provide the app's resolved auth config (roles[], expectedIssuer, etc).
   * Default: reads from scopedConfig synced from the control plane.
   */
  protected getAppAuthConfig(tenantId: string, appId: string): AppAuthConfig | undefined {
    if (!this.scopedConfig) return undefined;
    const managementApp = this.scopedConfig.configManagement?.context?.app;
    const app = managementApp?.id === appId && managementApp.tenantId === tenantId
      ? managementApp
      : this.scopedConfig.apps.find((candidate) => candidate.id === appId && candidate.tenantId === tenantId);
    return (app as unknown as { auth?: AppAuthConfig })?.auth;
  }

  /**
   * Override to provide the service-instance-id → pluginId alias map used by the
   * permission check (role grants use instance ids, route auth uses pluginIds).
   * Default: reads the tenant's service bindings from scopedConfig.
   */
  protected getServiceIdAliases(tenantId: string): Record<string, string> | undefined {
    const managementTenant = this.scopedConfig?.configManagement?.context?.tenant;
    const tenant = managementTenant?.id === tenantId
      ? managementTenant
      : this.scopedConfig?.tenants.find((candidate) => candidate.id === tenantId);
    if (!tenant) return undefined;
    const aliases: Record<string, string> = {};
    for (const svc of tenant.services) {
      if (svc.serviceId) aliases[svc.id] = svc.serviceId;
    }
    return aliases;
  }

  /**
   * Override to validate that a given (tenantId, appId) is allowed to consume this service.
   *
   * Default behavior: auto-single-tenant via lock. On first request from a tenant, the
   * tenant is stored as the lock. Subsequent requests from other tenants are blocked
   * with 426 Upgrade Required. Services wanting shared/multi-tenant behavior must override.
   */
  protected async validateTenantApp(tenantId: string, _appId: string): Promise<TenantAppValidation> {
    const state = this.bootstrapState.read();
    if (!state.tenantLock) {
      this.bootstrapState.write({ tenantLock: tenantId });
      return { allowed: true };
    }
    if (state.tenantLock === tenantId) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: `Service locked to tenant ${state.tenantLock}; received request for ${tenantId}. Override validateTenantApp() to allow multi-tenant.`
    };
  }

  /**
   * Register this service as an auth provider by exposing a JWKS endpoint.
   *
   * Mounts `GET /.well-known/jwks.json` returning the supplied JWK set.
   * Call this from `init()` AFTER `super.init()` so the H3 app exists.
   */
  /** Runtime auth metadata published when this service acts as an auth provider.
   *  Sent during install and sync so config-manager can configure app verifiers
   *  without guessing issuer/audience/JWKS from hostnames. */
  private publishedJwks: PublicJwks | null = null;
  private publishedAuthProvider: AuthProviderRuntimeMetadata | null = null;

  protected registerAsAuthProvider(input: {
    issuer: string;
    audience: string;
    jwksUri: string;
    jwks: PublicJwks;
    cacheMaxAgeSeconds?: number;
    tokenIssuer?: BpTokenIssuer;
  }): void {
    if (input.tokenIssuer) this.registerElevationEndpoint(input.tokenIssuer);
    const cacheMaxAge = input.cacheMaxAgeSeconds ?? 600;
    const payload = JSON.stringify(input.jwks);
    this.publishedJwks = input.jwks;
    this.publishedAuthProvider = {
      issuer: input.issuer.replace(/\/+$/, ""),
      audience: input.audience,
      jwksUri: input.jwksUri,
      publicKeys: { keys: input.jwks.keys.map((key) => ({ ...key })) }
    };
    this.app.get("/.well-known/jwks.json", () =>
      new Response(payload, {
        status: 200,
        headers: {
          "content-type": "application/jwk-set+json",
          "cache-control": `public, max-age=${cacheMaxAge}`
        }
      })
    );
  }

  private elevationIssuer?: BpTokenIssuer;

  /** Providers may override these two hooks to persist challenges and require enrolled factors. */
  protected async beginAuthElevation(user: JwtClaims, requirement: ElevationRequirement, _event: BetterPortalEvent, _actionContext: Record<string, string> = {}): Promise<Record<string, unknown>> {
    if (requirement.minimum === "mfa") throw new Error("This provider does not support MFA elevation");
    if (!this.elevationIssuer) throw new Error("Elevation issuer unavailable");
    const challengeId = this.elevationIssuer.signConfirmationChallenge(user);
    return { challengeId, method: "confirm" };
  }

  protected async finishAuthElevation(user: JwtClaims, body: Record<string, unknown>, _event: BetterPortalEvent): Promise<{ user: JwtClaims; assurance: "confirmed" | "mfa"; verifiedAt?: number }> {
    if (!this.elevationIssuer || body.confirm !== true || typeof body.challengeId !== "string") throw new Error("Elevation challenge invalid or expired");
    const verifiedAt = this.elevationIssuer.verifyConfirmationChallenge(user, body.challengeId);
    return { user, assurance: "confirmed", verifiedAt };
  }

  private registerElevationEndpoint(issuer: BpTokenIssuer): void {
    this.elevationIssuer = issuer;
    this.app.post("/.well-known/bp/auth/elevate", async (event) => {
      event.res.headers.set("Cache-Control", "no-store");
      const context = await this.resolveRequestContext(event);
      if (!context || !await this.validateConfigScope(context.tenant.id, context.app.id)) return jsonResponse({ error: "App unavailable" }, 403);
      const validation = await this.validateTenantApp(context.tenant.id, context.app.id);
      if (!validation.allowed) return jsonResponse({ error: "Tenant unavailable" }, 426);
      let user: JwtClaims;
      try {
        const token = event.req.headers.get("authorization");
        if (!token?.startsWith("Bearer ") || event.req.headers.has("x-bp-service-authorization")) throw new Error("User token required");
        user = await issuer.verifier().verify(token.slice(7), { tenantId: context.tenant.id, appId: context.app.id });
        if (user.tenantId !== context.tenant.id || user.appId !== context.app.id) throw new Error("Wrong app");
      } catch { return jsonResponse({ error: "Authentication required" }, 401); }
      try {
        if (!event.req.headers.get("content-type")?.startsWith("application/json")) return jsonResponse({ error: "JSON required" }, 415);
        const text = await event.req.text();
        if (text.length > 65536) return jsonResponse({ error: "Request too large" }, 413);
        const body = JSON.parse(text);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid request");
        if (body.action === "start") {
          const requirement = ElevationRequirementSchema.parse(body.requirement);
          const actionContext: Record<string, string> = {};
          if (body.context && typeof body.context === "object") for (const key of ["serviceId", "operationId", "method"]) if (typeof body.context[key] === "string") actionContext[key] = body.context[key].slice(0, 256);
          return jsonResponse(await this.beginAuthElevation(user, requirement, event, actionContext) as any);
        }
        if (body.action !== "complete") throw new Error("Invalid elevation action");
        const verified = await this.finishAuthElevation(user, body, event);
        const now = Math.floor(Date.now() / 1000);
        const verifiedAt = verified.verifiedAt ?? now;
        // Generic providers cannot revalidate the underlying session. Never extend it.
        const expiresInSeconds = Math.min(user.exp - now, verifiedAt + issuer.accessTokenSeconds - now);
        const elevation = { assurance: verified.assurance, verifiedAt, expiresAt: now + expiresInSeconds };
        const accessToken = issuer.signElevatedAccessToken(verified.user, elevation, expiresInSeconds);
        return jsonResponse({ accessToken, expiresInSeconds, elevation });
      } catch (error) {
        if (error instanceof AuthElevationError) return jsonResponse({ error: error.code, message: error.message }, 403);
        return jsonResponse({ error: "Elevation unavailable or verification failed" }, 400);
      }
    });
  }

  constructor(cfg: BSBServiceConstructor<TConfig, TEvents>) {
    super(cfg);
    this.bpPluginVersion = cfg.pluginVersion;
  }

  async init(obs: Observable): Promise<void> {
    const def = this.definition();
    assertManifestOnlyDefinition(def);
    const registry = await loadGeneratedRegistry(this.pluginCwd);
    this.registeredRoutes = registry.routes;
    const span = createBsbObservability(obs).startSpan("bp.plugin.init", {
      "bp.plugin.id": def.manifest.pluginId,
      "bp.plugin.category": "service"
    });
    try {

    this.bootstrapState = new BootstrapStateStore({
      filePath: this.bp.bootstrapStatePath ?? DEFAULT_BOOTSTRAP_STATE_PATH
    });

    this.scopedConfigCache = new ScopedConfigCache({
      filePath: this.bp.scopedConfigCachePath ?? DEFAULT_SCOPED_CONFIG_CACHE_PATH,
      idleMs: this.bp.scopedConfigIdleMs, maxBytes: this.bp.scopedConfigMaxBytes,
      onDamage: () => {
        if (this.lastSync === undefined || !this.sseAbortController || this.sseAbortController.signal.aborted) return;
        this.lastSync = undefined;
        obs.log.warn("Scoped configuration cache damaged. Requesting a fresh snapshot.");
        void this.connectToControlPlane(obs).catch(() => obs.log.warn("Scoped configuration refresh failed"));
      }
    });
    // Pre-load cached scoped config so the service can serve requests
    // immediately on restart, before the first sync push from the CP completes.
    const cached = this.scopedConfigCache.read();
    if (cached) {
      this.scopedConfig = cached as ScopedServiceConfig;
      obs.log.info("Loaded scoped config from local cache ({tenants} tenants, {apps} apps)", {
        tenants: this.scopedConfig?.tenants?.length ?? 0,
        apps: this.scopedConfig?.apps?.length ?? 0
      });
    }

    this.resolveCredentials(obs);
    this.initializeS2SIdentity(obs);
    this.validateBetterPortalConfig(obs);
    this.runtimeConfigEncryptionKey = this.resolveConfigEncryptionKey();

    this.observability = createBsbObservability(obs).setAttributes({
      "bp.plugin.id": def.manifest.pluginId,
      "bp.plugin.category": "service"
    });
    this.app = createBetterPortalApp({
      createRequestObservability: (name, attributes, parent) => parent
        ? createBsbObservability(this.createObservable({ t: parent.traceId, s: parent.spanId }, attributes).startSpan(name, attributes))
        : createBsbObservability(this.createTrace(name, attributes))
    });
    this.server = createServer(createBetterPortalNodeHandler(this.app));
    if (this.bp.bpConfigPath) {
      this.configProvider = new FileBackedBetterPortalConfigProvider(this.bp.bpConfigPath);
    }

    this.manifest = buildManifestFromRegistry(registry, { version: this.bpPluginVersion }, def.manifest);

    if (this.manifest.configSchemas.length > 0 && this.runtimeConfigEncryptionKey) {
      this.configStore = new FileBackedServiceConfigStore({
        filePath: this.serviceConfigStorePath(def.manifest.pluginId),
        configSchemas: this.manifest.configSchemas,
        encryptionKey: this.runtimeConfigEncryptionKey
      });
    }

    this.app.use("/**", (event) => this.handleWithCors(event));
    this.app.use("/**", (event) => this.requireTenantConfigSource(event));

    if (this.manifest.configSchemas.length > 0) {
      this.registerDefaultConfigRoutes();
    }

    if (def.manifest.webhooks?.length) {
      const current = () => this.scopedConfig ?? undefined;
      const fresh = () => this.webhookConfigFresh();
      const target = (id: string) => this.scopedConfig?.webhookTargets
        ? this.scopedConfig.webhookTargets.find(row => row.id === id) : this.scopedConfigCache.target(id);
      this.webhookRuntime = new ServiceWebhooks({
        current, fresh, target,
        directory: this.bp.webhookDirectory ?? resolve(dirname(this.bp.scopedConfigCachePath ?? DEFAULT_SCOPED_CONFIG_CACHE_PATH), "deliveries"),
        events: def.manifest.webhooks,
        forEvent: (tenant, app, event) => this.scopedConfig?.webhookTargets?.filter(row =>
          row.tenantId === tenant && (!row.appId || row.appId === app) && row.eventId === event)
          ?? this.scopedConfigCache.forEvent(tenant, app, event),
        check: (tenant, app, user, service) => {
          const { binding } = this.resolveM2MClient("auth.users.check", tenant, app, "service");
          if (binding.sourceServiceId !== service || binding.targetServiceId !== this.getAppAuthConfig(tenant, app)?.serviceId) {
            throw new Error("Missing check binding for webhook publisher");
          }
          return this.userChecks.check(tenant, app, user);
        },
        onError: () => obs.log.warn("Local webhook processing failed")
      });
      registerServiceWebhooks(this.app, {
        runtime: this.webhookRuntime, config: current, fresh, target,
        verifier: (tenant, app) => this.getJwtVerifier(tenant, app),
        allowed: async (tenant, app) => (await this.validateTenantApp(tenant, app)).allowed,
        authority: () => this.bootstrapState.read(), origin: () => this.controlPlaneCredentials()?.url
      });
    }
    this.registerInstallEndpoint(obs);
    this.registerHostnameChangeEndpoint(obs);

    createH3Router(registry, this.app, {
      maxJsonBodyBytes: this.bp.maxJsonBodyBytes,
      serviceId: def.manifest.pluginId,
      resolveRouteServiceId: () => this.scopedConfig?.serviceIdentity?.id,
      resolveAuth: (event, route) => this.resolveAuthForRequest(event, route),
      validateTenantApp: (tenantId, appId) => this.validateTenantApp(tenantId, appId),
      resolveContext: (event, route) => this.resolveHandlerContext(event, route)
    });

    const bpSchema = buildBpSchema(registry, this.manifest);
    registerBpWellKnownRoutes(this.app, this.manifest, bpSchema, {
      health: async (event) => this.renderHealth(this.inSetupMode || await this.canReadHealthDiagnostics(event)),
      llmsContext: (event) => {
        const config = this.getPortalConfig();
        return config ? resolveThemeLlmsContext(config, eventHeaders(event), event.url.origin, this.headerTrustOptions(event)) : null;
      }
    });
    this.registerShellFragmentRoutes(registry);
    this.registerSeoRoutes();

    if (this.onRegistered) {
      const registeredSpan = this.observability.startSpan("bp.plugin.on_registered", {
        "bp.plugin.id": def.manifest.pluginId
      });
      try {
        await this.onRegistered(registry, obs);
        registeredSpan.end();
      } catch (error) {
        const normalizedError = error instanceof Error ? error : new Error(String(error));
        registeredSpan.error(normalizedError, { "error.name": normalizedError.name });
        registeredSpan.end();
        throw error;
      }
    }

    if (this.inSetupMode) {
      obs.log.warn("{pluginId} initialized in SETUP MODE - awaiting POST to /.well-known/bp/install", {
        pluginId: def.manifest.pluginId
      });
    } else {
      obs.log.info("{pluginId} initialized", { pluginId: def.manifest.pluginId });
    }
    span.end({ "bp.plugin.setup_mode": this.inSetupMode });
    } catch (error) {
      const normalizedError = error instanceof Error ? error : new Error(String(error));
      span.error(normalizedError, { "error.name": normalizedError.name });
      span.end({ "bp.plugin.setup_mode": this.inSetupMode });
      throw error;
    }
  }

  async run(obs: Observable): Promise<void> {
    const pluginId = this.manifest?.pluginId ?? this.definition().manifest.pluginId;
    const span = createBsbObservability(obs).startSpan("bp.plugin.run", {
      "bp.plugin.id": pluginId,
      "bp.plugin.category": "service"
    });
    try {
    if (this.server.listening) {
      span.end({ "bp.plugin.already_listening": true });
      return;
    }

    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.service.port, this.service.host, () => {
        this.server.off("error", reject);
        resolve();
      });
    });

    if (this.resolvedApiKey && this.resolvedCpUrl) {
      const syncSpan = createBsbObservability(obs).startSpan("bp.plugin.connect_control_plane", {
        "bp.plugin.id": pluginId,
        "bp.control_plane.url": this.resolvedCpUrl
      });
      try {
        this.connectToControlPlane(obs);
        syncSpan.end();
      } catch (error) {
        const normalizedError = error instanceof Error ? error : new Error(String(error));
        syncSpan.error(normalizedError, { "error.name": normalizedError.name });
        syncSpan.end();
        throw error;
      }
    }

    obs.log.info("{pluginId} serving at http://{host}:{port}{mode}", {
      pluginId: this.manifest.pluginId,
      host: this.service.host,
      port: this.service.port,
      mode: this.inSetupMode ? " [SETUP MODE]" : ""
    });
    span.end({
      "server.address": this.service.host,
      "server.port": this.service.port,
      "bp.plugin.setup_mode": this.inSetupMode
    });
    } catch (error) {
      const normalizedError = error instanceof Error ? error : new Error(String(error));
      span.error(normalizedError, { "error.name": normalizedError.name });
      span.end({
        "server.address": this.service.host,
        "server.port": this.service.port,
        "bp.plugin.setup_mode": this.inSetupMode
      });
      throw error;
    }
  }

  async dispose(): Promise<void> {
    this.webhookRuntime?.delivery.stop();
    this.scopedConfigCache?.clear?.();
    this.userChecks?.clear();
    this.sseAbortController?.abort();
    clearTimeout(this.syncReconnectTimer);
    if (this.server.listening) {
      await new Promise<void>((resolve, reject) => {
        this.server.close((err?: Error) => err ? reject(err) : resolve());
      });
    }
  }

  // Control plane sync

  private connectToControlPlane(obs: Observable): Promise<boolean> {
    this.sseAbortController?.abort();
    clearTimeout(this.syncReconnectTimer);
    const baseUrl = normalizeControlPlaneUrl(this.resolvedCpUrl!);
    const controller = this.sseAbortController = new AbortController();
    this.manifestSync = { state: "pending" };
    const url = `${baseUrl}/.well-known/bp/sync`;
    const pollUrl = `${url}/poll`;
    const apiKey = this.resolvedApiKey!;

    let lastAppliedConfig: string | undefined;
    const applyScopedConfig = (rawConfig: unknown, source: "poll" | "stream"): void => {
      const nextConfig = ScopedServiceConfigSchema.parse(rawConfig) as unknown as ScopedServiceConfig;
      const serialized = createHash("sha256").update(JSON.stringify(nextConfig)).digest("hex");
      this.lastSync = performance.now();
      if (serialized === lastAppliedConfig) return;
      this.applyPreviewConfig(nextConfig);
      this.scopedConfig = nextConfig;
      this.userChecks?.clear();
      this.configuredJwtVerifiers?.clear();
      this.seoProbeCache.clear();
      this.updateS2SIdentityState(obs);
      // Persist for restart resilience - the service owns its cache; CM's
      // bp-config.yaml is never shared.
      try {
        this.scopedConfig = this.scopedConfigCache.write(nextConfig) ?? nextConfig;
        lastAppliedConfig = serialized;
      } catch (err) {
        obs.log.warn("Failed to persist scoped config cache: {msg}", { msg: (err as Error).message });
      }
      this.webhookRuntime?.delivery.start();
      obs.log.info("BP SYNC CLIENT: config applied service={serviceId} source={source} tenants={tenants} apps={apps} managementOrigins={managementOrigins}", {
        serviceId: this.manifest.pluginId,
        source,
        tenants: this.scopedConfig?.tenants.length ?? 0,
        apps: this.scopedConfig?.apps.length ?? 0,
        managementOrigins: this.scopedConfig?.managementOrigins?.length ?? 0
      });
      if ((this.scopedConfig?.apps.length ?? 0) === 0) {
        obs.log.warn("Control plane sync returned no apps for this service; tenant/app requests will not resolve until the service is mounted in an app route or fragment.");
      }
    };

    let failures = 0;
    let attempt = 0;
    let retryAfterMs = 0;
    let started = 0;
    let status = 0;
    let outcome = "network_failure";
    const bootstrapFromPoll = async (): Promise<boolean> => {
      started = Date.now();
      attempt++;
      status = 0;
      retryAfterMs = 0;
      outcome = "network_failure";
      this.manifestSync.correlationId = randomUUID();
      this.manifestSync.lastAttemptAt = new Date(started).toISOString();
      obs.log.debug("BP SYNC CLIENT: starting bootstrap attempt={attempt} correlationId={correlationId} deadlineMs={deadlineMs}", { attempt, correlationId: this.manifestSync.correlationId, deadlineMs: 30000 });
      // POST manifest with the poll so CP can cache it for resolvedServicePath injection
      // AND surface per-view permission requirements to the admin role editor.
      const viewIndex: Record<string, unknown> = {};
      const componentsByView = new Map((this.registeredRoutes ?? []).map(route => [
        route.viewId, [...new Set((route.renderers.bootstrap5?.components ?? [])
          .filter(component => component.method === "GET").map(component => component.rendererId))]
      ]));
      for (const view of this.manifest.views) {
        const fragments: Array<{ fragmentId: string; targetPath: string; operationId: string; method: string }> = [];
        const seenFragments = new Set<string>();
        for (const operation of view.operations) {
          for (const theme of Object.values(operation.html.renderers)) {
            for (const renderer of theme.renderers) {
              const key = `${renderer.slotId}:${operation.operationId}:${operation.method}`;
              if (renderer.slotId === "main" || seenFragments.has(key)) continue;
              seenFragments.add(key);
              fragments.push({
                fragmentId: renderer.slotId,
                targetPath: view.path,
                operationId: operation.operationId,
                method: operation.method
              });
            }
          }
        }
        viewIndex[view.viewId] = {
          viewId: view.viewId,
          title: view.title,
          description: view.description,
          path: view.path,
          pathVariants: [...view.pathVariants],
          paramsSchema: view.paramsSchema,
          operations: view.operations.map((operation) => ({
            operationId: operation.operationId,
            method: operation.method,
            title: operation.title,
            description: operation.description,
            renderers: Object.keys(operation.html.renderers),
            renderModes: [...new Set(Object.values(operation.html.renderers).flatMap((renderer) => renderer.renderModes))],
            ...(operation.role ? { role: operation.role } : {}),
            authRequired: operation.auth.required || Boolean(operation.auth.elevation),
            auth: operation.auth,
            ...(operation.sitemap ? { sitemap: operation.sitemap } : {}),
            robots: [...operation.robots],
            ...(operation.menu !== undefined ? { menu: operation.menu } : {}),
            ...(operation.chrome ? { chrome: operation.chrome } : {}),
            dependencies: [...operation.dependencies],
            permissions: operation.auth.permissions,
            renderable: operation.renderable,
            schemas: {
              query: operation.querySchema,
              headers: operation.headersSchema,
              request: operation.bodySchema,
              response: operation.jsonResponseSchema,
              metadataResponse: operation.metadataResponseSchema
            },
            ...(operation.raw === true ? { raw: true } : {}),
            apiContracts: [...operation.apiContracts],
            demoScenarios: [...operation.demoScenarios]
          })),
          ...(componentsByView.get(view.viewId)?.length ? { components: componentsByView.get(view.viewId) } : {}),
          ...(fragments.length ? { fragments } : {})
        };
      }
      const response = await fetch(pollUrl, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
        headers: {
          Accept: "application/json",
          "x-bp-sync-id": this.manifestSync.correlationId,
          "content-type": "application/json",
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          manifestVersion: this.manifest.version,
          ...(this.s2sKeyPair ? {
            publicKeyPem: this.s2sKeyPair.publicKeyPem,
            keyId: this.s2sKeyPair.kid
          } : {}),
          title: this.manifest.title,
          capabilities: this.manifest.capabilities,
          configSchemas: this.manifest.configSchemas,
          permissions: this.manifest.permissions,
          webhooks: this.manifest.webhooks,
          apiContracts: this.manifest.apiContracts,
          m2mRequests: this.manifest.m2mRequests,
          developerResources: this.manifest.developerResources,
          shell: this.manifest.shell,
          ...(this.publishedAuthProvider ? { authProvider: this.publishedAuthProvider } : {}),
          viewIndex
        })
      });

      status = response.status;
      if (!response.ok) {
        const retry = response.headers.get("retry-after");
        if (retry) {
          const ms = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
          if (Number.isFinite(ms)) retryAfterMs = Math.max(0, Math.min(60000, ms));
        }
        outcome = status === 401 || status === 403 ? "authentication_error"
          : status === 429 || status === 503 ? "server_busy" : "http_error";
        // The correlation ID links to server stage diagnostics. Never log response bodies.
        await response.body?.cancel();
        return false;
      }

      outcome = "invalid_configuration";
      const config = await response.json();
      if (controller.signal.aborted) return false;
      applyScopedConfig(config, "poll");
      if (failures) obs.log.info("BP SYNC CLIENT: bootstrap recovered serviceId={serviceId} correlationId={correlationId} attempt={attempt} elapsedMs={elapsedMs}", {
        serviceId: this.manifest.pluginId, correlationId: this.manifestSync.correlationId, attempt, elapsedMs: Date.now() - started
      });
      failures = 0;
      this.manifestSync = { ...this.manifestSync, outcome: "success", state: "synced", lastSuccessAt: new Date().toISOString() };
      return true;
    };

    const connect = async (): Promise<boolean> => {
      if (controller.signal.aborted) return false;
      const bootstrap = await bootstrapFromPoll().catch((error: unknown) => {
        if (error instanceof Error && error.name === "TimeoutError") outcome = "timeout";
        return false;
      });
      if (controller.signal.aborted) return false;
      if (!bootstrap) {
        // Preserve ordinary request state but suspend delivery on a failed registration refresh.
        this.lastSync = undefined;
        failures++;
        this.manifestSync.outcome = outcome;
        this.manifestSync.state = "retrying";
        scheduleReconnect();
        return false;
      }
      obs.log.info("BP SYNC CLIENT: opening SSE update stream service={serviceId} url={url}", {
        serviceId: this.manifest.pluginId,
        url
      });

      // A stalled connection may never produce another frame or a close event.
      const expired = new AbortController();
      const streamSignal = AbortSignal.any([controller.signal, expired.signal]);
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const renewWatchdog = () => {
        if (!this.webhookRuntime) return;
        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          if (streamSignal.aborted) return;
          this.lastSync = undefined;
          expired.abort();
          scheduleReconnect();
        }, 60_000);
        watchdog.unref();
      };
      renewWatchdog();
      fetch(url, {
        redirect: "error",
        headers: {
          Accept: "text/event-stream",
          Authorization: `Bearer ${apiKey}`
        },
        signal: streamSignal
      }).then(async (response) => {
        if (streamSignal.aborted) { await response.body?.cancel(); return; }
        if (!response.ok || !response.body) {
          this.lastSync = undefined;
          await response.body?.cancel();
          obs.log.warn("BP SYNC CLIENT: stream rejected status={status}", { status: response.status });
          scheduleReconnect();
          return;
        }

        obs.log.info("BP SYNC CLIENT: SSE update stream connected service={serviceId} status={status}; awaiting config changes", {
          serviceId: this.manifest.pluginId,
          status: response.status
        });
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let eventType = "";
        let dataLines: string[] = [];

        const dispatchEvent = async (): Promise<void> => {
          if (streamSignal.aborted) return;
          const data = dataLines.join("\n");
          if (eventType === "config" && dataLines.length > 0) {
            obs.log.info("BP SYNC CLIENT: SSE config event received service={serviceId} bytes={bytes} lines={lines}", {
              serviceId: this.manifest.pluginId,
              bytes: data.length,
              lines: dataLines.length
            });
            try {
              const parsed: unknown = JSON.parse(data);
              applyScopedConfig(parsed, "stream");
              renewWatchdog();
            } catch (error) {
              this.lastSync = undefined;
              obs.log.warn("BP SYNC CLIENT: invalid streamed configuration");
              await reader.cancel().catch(() => {});
              throw error;
            }
          } else if (eventType === "heartbeat" && data === "keepalive" && this.lastSync !== undefined) {
            if (this.webhookRuntime && !this.webhookConfigFresh()) {
              // A delayed heartbeat cannot vouch for a missed policy change.
              this.lastSync = undefined;
              await reader.cancel().catch(() => {});
              throw new Error("Webhook configuration expired");
            }
            this.lastSync = performance.now();
            renewWatchdog();
          } else if (dataLines.length > 0) {
            obs.log.warn("BP SYNC CLIENT: ignored SSE event service={serviceId} event={event} bytes={bytes}", {
              serviceId: this.manifest.pluginId,
              event: eventType,
              bytes: data.length
            });
          }
          eventType = "";
          dataLines = [];
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            const normalizedLine = line.endsWith("\r") ? line.slice(0, -1) : line;
            if (normalizedLine.startsWith("event:")) {
              eventType = normalizedLine.slice(6).trim();
            } else if (normalizedLine.startsWith("data:")) {
              const value = normalizedLine.slice(5);
              dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
            } else if (normalizedLine === "") {
              await dispatchEvent();
            }
          }
        }

        if (streamSignal.aborted) return;
        obs.log.warn("BP SYNC CLIENT: SSE update stream closed service={serviceId}; reconnecting", {
          serviceId: this.manifest.pluginId
        });
        scheduleReconnect();
      }).catch(() => {
        if (streamSignal.aborted) return;
        obs.log.warn("BP SYNC CLIENT: stream connection failed service={serviceId}", { serviceId: this.manifest.pluginId });
        scheduleReconnect();
      }).finally(() => clearTimeout(watchdog));
      return bootstrap;
    };

    const scheduleReconnect = () => {
      if (controller.signal.aborted) return;
      clearTimeout(this.syncReconnectTimer);
      const backoff = Math.min(30000, 4000 * 2 ** Math.min(3, Math.max(0, failures - 1)));
      const retryDelayMs = Math.max(backoff, retryAfterMs) + Math.floor(Math.random() * 1000);
      if (failures) obs.log.warn("BP SYNC CLIENT: bootstrap retry serviceId={serviceId} correlationId={correlationId} attempt={attempt} outcome={outcome} elapsedMs={elapsedMs} deadlineMs={deadlineMs} status={status} retryAfterMs={retryAfterMs} retryDelayMs={retryDelayMs}", {
        serviceId: this.manifest.pluginId, correlationId: this.manifestSync.correlationId ?? "", attempt, outcome,
        elapsedMs: Date.now() - started, deadlineMs: 30000, status, retryAfterMs, retryDelayMs
      });
      this.syncReconnectTimer = setTimeout(() => void connect(), retryDelayMs);
    };

    return connect();
  }

  // CORS

  protected async resolveRequestContext(event: BetterPortalEvent): Promise<BetterPortalResolvedRequestContext | null> {
    if (this.scopedConfig) {
      // Resolve against the in-memory routing index without loading every tenant.
      for (const { host } of buildHostCandidates(eventHeaders(event), "service", this.headerTrustOptions(event))) {
        const app = findAppByHost(this.scopedConfig, host);
        if (app) {
          const context = this.resolveScopedContextById(app.tenantId, app.id);
          if (context) return context;
        }
      }
      return null;
    }

    if (!this.configProvider) {
      return null;
    }

    const portalConfig = await this.configProvider.loadConfig();
    return resolveEmbeddedRequestContext(portalConfig, eventHeaders(event), this.headerTrustOptions(event));
  }

  private resolveAuthForRequest(event: BetterPortalEvent, route: RegisteredRoute): H3AuthContext | undefined {
    const ctx = event as unknown as { __bpTenantId?: string; __bpAppId?: string; __bpApp?: BetterPortalResolvedRequestContext["app"] };
    const managementRoute = isBpManagementAuthRoute(route);
    const management = managementRoute ? this.managementRequestContext() : null;
    const tenantId = management?.tenant.id ?? ctx.__bpTenantId;
    const appId = management?.app.id ?? ctx.__bpAppId;
    if (!tenantId || !appId) return undefined;
    const verifier = managementRoute
      ? this.getConfiguredJwtVerifier(tenantId, appId)
      : this.getJwtVerifier(tenantId, appId);
    const serviceVerifier = this.getServiceTokenVerifier();
    if (!verifier && !serviceVerifier) return undefined;
    const localIds = new Set(this.scopedConfig?.m2m?.localServiceIds ?? []);
    if (this.scopedConfig?.serviceIdentity?.id) localIds.add(this.scopedConfig.serviceIdentity.id);
    const aliases = this.getServiceIdAliases(tenantId);
    const storedApp = !this.scopedConfig && this.requireBetterPortalConfigSource === false
      && ctx.__bpApp?.id === appId && ctx.__bpApp.tenantId === tenantId ? ctx.__bpApp : undefined;
    if (storedApp) {
      // A storage-backed control plane has no scoped sync identity. Resolve concrete
      // candidates only from its trusted tenant aliases and matched app operations.
      for (const [id, plugin] of Object.entries(aliases ?? {})) if (plugin === this.manifest.pluginId) localIds.add(id);
    }
    const app = management?.app ?? this.scopedConfig?.apps.find(candidate => candidate.id === appId && candidate.tenantId === tenantId) ?? storedApp;
    const identityId = this.scopedConfig?.serviceIdentity?.id;
    const activations = new Set(this.scopedConfig?.tenants?.find(tenant => tenant.id === tenantId)?.services
      .filter(service => service.enabled !== false && service.sharedServiceId === identityId).map(service => service.id) ?? []);
    const requestUrl = new URL(event.req.url);
    const accept = event.req.headers.get("accept") ?? undefined;
    let html = false;
    try { html = resolveRequestedRepresentation(accept).kind === "html"; } catch { /* Invalid representations are rejected by negotiation. */ }
    const fragment = html || route.sse && requestUrl.pathname.endsWith("/__sse")
      ? requestUrl.searchParams.get("_f") ?? parseAcceptHeader(accept)
        .find(entry => entry.mediaType === "text/html" && entry.parameters.fragment)?.parameters.fragment
      : undefined;
    const permissionServiceId = resolveRequestPermissionServiceId(app, route, event.req.method,
      requestUrl.pathname, localIds, { identityId, activationIds: activations, fragment });
    return {
      permissionServiceId,
      ...(verifier ? { verifier } : {}),
      ...(serviceVerifier ? { serviceVerifier } : {}),
      tenantId,
      appId,
      appAuthConfig: this.getAppAuthConfig(tenantId, appId),
      serviceIdAliases: aliases,
      platformRoot: this.getPlatformRootAuthScope(tenantId, appId)
    };
  }

  protected getPlatformRootAuthScope(_tenantId: string, _appId: string): { tenantId?: string; appId?: string } | undefined {
    return {
      tenantId: this.scopedConfig?.configManagement?.adminTenantId,
      appId: this.scopedConfig?.configManagement?.managementAppId
    };
  }

  private rejectCors(
    event: BetterPortalEvent,
    allowHeaders: string[],
    code: string,
    reason: string,
    attributes: ObservabilityAttributes = {}
  ): Response | undefined {
    annotateCoreHttpOutcome(event, { code, reason, attributes });
    return handleCorsRequest(event, {
      origin: [],
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders,
      credentials: true,
      exposeHeaders: [],
      preflight: { statusCode: 403 }
    }) || undefined;
  }

  /** A concrete local installation or an enabled activation of its shared catalog entry. */
  protected ownsServiceBinding(tenantId: string, serviceId: string): boolean {
    const identity = this.scopedConfig?.serviceIdentity?.id;
    const tenant = this.scopedConfig?.tenants.find(t => t.active && t.id === tenantId);
    return Boolean(identity && tenant?.services.some(s => s.enabled && s.id === serviceId
      && (s.id === identity || s.sharedServiceId === identity)));
  }

  protected async handleWithCors(event: BetterPortalEvent): Promise<unknown> {
    const protocol = await this.protocolEndpoints?.handle(event);
    if (protocol) return protocol.response;
    const requestedHeaders = event.req.headers.get("access-control-request-headers");
    const allowHeaders = requestedHeaders?.trim().length
      ? requestedHeaders.split(",").map((v) => v.trim())
      : ["Accept", "Authorization", "Content-Type", "HX-Current-URL", "HX-Request", "HX-Target", "HX-Trigger", "HX-Trigger-Name", "X-BP-App-Id", "X-BP-Tenant-Id", "X-BP-Service-Id", "X-BP-Service-Authorization", "BP-SetHeader", "BP-RemoveHeader", "traceparent", "tracestate", "baggage"];

    const origin = event.req.headers.get("origin");
    const authorization = event.req.headers.get("authorization");
    const primaryToken = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
    const secondaryAuthorization = event.req.headers.get("x-bp-service-authorization");
    const sourceServiceId = event.req.headers.get("x-bp-service-id");
    const isServiceEnvelope = secondaryAuthorization !== null || sourceServiceId !== null || isServiceToken(primaryToken);
    if (isServiceEnvelope) {
      const secondaryToken = secondaryAuthorization?.startsWith("Bearer ") ? secondaryAuthorization.slice(7) : "";
      const delegated = secondaryAuthorization !== null;
      if (delegated ? (!secondaryToken || !primaryToken || isServiceToken(primaryToken)) : !isServiceToken(primaryToken)) {
        return withCoreHttpOutcome(
          jsonResponse({ error: "Invalid S2S authorization envelope" }, 401),
          { code: "s2s.envelope_invalid", reason: "Invalid S2S authorization envelope" }
        );
      }
      const tenantId = event.req.headers.get("x-bp-tenant-id");
      const appId = event.req.headers.get("x-bp-app-id");
      if (!sourceServiceId || !tenantId || !appId) {
        return withCoreHttpOutcome(
          jsonResponse({ error: "X-BP-Service-Id, X-BP-Tenant-Id, and X-BP-App-Id are required for S2S calls" }, 401),
          { code: "s2s.headers_missing", reason: "Service, tenant, and app headers are required for S2S calls" }
        );
      }
      const context = this.resolveScopedContextById(tenantId, appId);
      if (!context) {
        return withCoreHttpOutcome(
          jsonResponse({ error: "S2S tenant/app context is unavailable" }, 401),
          { code: "s2s.context_unavailable", reason: "S2S tenant/app context is unavailable" }
        );
      }
      this.applyRequestContext(event, context);
      return undefined;
    }
    if (origin && this.isPublicBpDiscoveryPath(event.url.pathname)) {
      const corsResult = handleCorsRequest(event, {
        origin: [origin],
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allowHeaders,
        credentials: true,
        exposeHeaders: ["HX-Trigger", "HX-Trigger-After-Swap", "HX-Trigger-After-Settle", "HX-Location", "HX-Push-Url", "HX-Redirect", "HX-Refresh", "HX-Replace-Url", "HX-Reswap", "HX-Retarget", "BP-SetHeader", "BP-RemoveHeader", "WWW-Authenticate", "BP-Auth-Challenge"],
        maxAge: "600",
        preflight: { statusCode: 204 }
      });

      if (corsResult) return corsResult;
      // Public-discovery: CORS open to any origin, but ALSO try to resolve scope
      // so themed responses (login page, etc.) know which theme + tenant context to render under.
      if (event.url.pathname !== "/.well-known/bp/health") {
        try {
          const ctx = await this.resolveRequestContext(event);
          if (ctx) this.applyRequestContext(event, ctx);
        } catch {
          // ignore - public path stays open even if scope can't be resolved
        }
      }
      return undefined;
    }

    const adminWebhook = event.url.pathname.startsWith("/.well-known/bp/webhooks/") &&
      (event.req.headers.has("x-bp-webhook-ticket") || allowHeaders.some(key => key.toLowerCase() === "x-bp-webhook-ticket"));
    if (origin && (adminWebhook || this.isConfigManagementPath(event.url.pathname))) {
      const allowedOrigins = await this.managementOrigins();
      if (!allowedOrigins.includes(origin)) {
        return this.rejectCors(
          event,
          allowHeaders,
          "cors.management_origin_denied",
          "Request Origin is not allowed for BetterPortal config management",
          {
            "bp.cors.origin": origin,
            "bp.cors.allowed_origins": boundedDiagnosticList(allowedOrigins)
          }
        );
      }

      const corsResult = handleCorsRequest(event, {
        origin: allowedOrigins,
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allowHeaders,
        credentials: true,
        exposeHeaders: ["HX-Trigger", "HX-Trigger-After-Swap", "HX-Trigger-After-Settle", "HX-Location", "HX-Push-Url", "HX-Redirect", "HX-Refresh", "HX-Replace-Url", "HX-Reswap", "HX-Retarget", "BP-SetHeader", "BP-RemoveHeader", "WWW-Authenticate", "BP-Auth-Challenge"],
        maxAge: "600",
        preflight: { statusCode: 204 }
      });

      if (corsResult) return corsResult;
      const context = this.managementRequestContext() ?? await this.resolveRequestContext(event);
      if (context) this.applyRequestContext(event, context);
      return undefined;
    }

    if (!origin) {
      try {
        const context = event.url.pathname === "/.well-known/bp/health" ? null : await this.resolveRequestContext(event);
        if (context) this.applyRequestContext(event, context);
      } catch (error) {
        this.logContextResolutionFailure(event, "embedded", error);
      }
      const corsResult = handleCorsRequest(event, {
        origin: [],
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allowHeaders,
        credentials: true,
        exposeHeaders: [],
        preflight: { statusCode: 403 }
      });
      return corsResult
        ? withCoreHttpOutcome(corsResult, {
            code: "cors.origin_missing",
            reason: "CORS preflight request is missing the Origin header"
          })
        : undefined;
    }

    let requestContext: BetterPortalResolvedRequestContext | null = null;
    try {
      requestContext = await this.resolveRequestContext(event);
    } catch (error) {
      this.logContextResolutionFailure(event, "embedded", error);
    }

    if (!requestContext) {
      const details = await this.describeCorsContextFailure(event);
      this.logContextResolutionFailure(event, "embedded", undefined, details);
      return this.rejectCors(
        event,
        allowHeaders,
        "cors.context_unresolved",
        "No active BetterPortal app matched the request Origin, Referer, or trusted host candidates",
        {
          "bp.cors.origin": origin,
          "bp.cors.candidate_hosts": details?.candidateHosts.slice(0, 4096) ?? "",
          "bp.cors.configured_app_hosts": details?.configuredAppHosts.slice(0, 4096) ?? ""
        }
      );
    }

    const allowedOrigins = buildOriginPolicy(requestContext).allowedOrigins;
    this.applyRequestContext(event, requestContext);

    if (!allowedOrigins.includes(origin)) {
      return this.rejectCors(
        event,
        allowHeaders,
        "cors.origin_denied",
        "Request Origin is not allowed for the resolved BetterPortal app",
        {
          "bp.cors.origin": origin,
          "bp.cors.allowed_origins": boundedDiagnosticList(allowedOrigins),
          "bp.tenant.id": requestContext.tenant.id,
          "bp.app.id": requestContext.app.id
        }
      );
    }

    const corsResult = handleCorsRequest(event, {
      origin: allowedOrigins,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders,
      credentials: true,
      exposeHeaders: ["HX-Trigger", "HX-Trigger-After-Swap", "HX-Trigger-After-Settle", "HX-Location", "HX-Push-Url", "HX-Redirect", "HX-Refresh", "HX-Replace-Url", "HX-Reswap", "HX-Retarget", "BP-SetHeader", "BP-RemoveHeader", "WWW-Authenticate", "BP-Auth-Challenge"],
      maxAge: "600",
      preflight: { statusCode: 204 }
    });

    if (corsResult) return corsResult;
    return undefined;
  }

  private isPublicBpDiscoveryPath(pathname: string): boolean {
    return [
      "/.well-known/bp/health",
      "/.well-known/bp/manifest",
      "/.well-known/bp/schema.json",
      "/.well-known/bp/config/schema",
      "/.well-known/bp/install",
      "/.well-known/bp/hostname-change",
      "/.well-known/bp/services/redeem",
      "/.well-known/bp/bootstrap",
      "/.well-known/bp/bootstrap/commit",
      "/.well-known/bp/admin/services/begin-install",
      "/.well-known/jwks.json",
      // Auth endpoints - explicitly cross-origin (login form posts from any app).
      "/login",
      "/logout",
      "/refresh",
      "/register"
    ].includes(pathname);
  }

  private isConfigManagementPath(pathname: string): boolean {
    return pathname === "/.well-known/bp/config"
      || pathname.startsWith("/.well-known/bp/config/")
      || isBpManagementAuthPath(this.registeredRoutes, pathname);
  }

  private async managementOrigins(): Promise<string[]> {
    if (this.scopedConfig) {
      return [...new Set(this.scopedConfig.managementOrigins ?? [])];
    }

    if (!this.configProvider) {
      return [];
    }

    const config = await this.configProvider.loadConfig();
    const adminTenantId = config.configManagement.adminTenantId;
    if (!adminTenantId) return [];

    return [...new Set(config.apps
      .filter((app) => app.tenantId === adminTenantId)
      .flatMap((app) => [
        ...app.hostnames.flatMap((hostname) => {
          if (hostname.startsWith("http://") || hostname.startsWith("https://")) {
            return [hostname.replace(/\/+$/, "")];
          }
          return [`https://${hostname}`, `http://${hostname}`];
        }),
        ...app.originOverrides.map((originOverride) => originOverride.replace(/\/+$/, ""))
      ]))];
  }

  private resolveScopedContextById(tenantId: string, appId: string): BetterPortalResolvedRequestContext | null {
    const tenant = this.scopedConfig?.tenants.find((candidate) => candidate.active && candidate.id === tenantId);
    const app = this.scopedConfig?.apps.find((candidate) => candidate.tenantId === tenantId && candidate.id === appId);
    return tenant && app ? this.resolveScopedRequestContext(tenant, app) : null;
  }

  private managementRequestContext(): BetterPortalResolvedRequestContext | null {
    const context = this.scopedConfig?.configManagement?.context;
    return context ? this.resolveScopedRequestContext(context.tenant, context.app) : null;
  }

  private resolveScopedRequestContext(
    tenant: ScopedTenant,
    app: ScopedApp
  ): BetterPortalResolvedRequestContext {
    return {
      tenant: {
        ...tenant,
        services: tenant.services.map((service) => ({ ...service, apiKeyHash: "" })),
        activatedPlatformServices: [...tenant.activatedPlatformServices]
      },
      app: {
        ...app,
        hostnames: [...app.hostnames],
        originOverrides: [...app.originOverrides],
        refererOverrides: [...app.refererOverrides],
        shell: app.shell,
        defaultRoute: app.defaultRoute,
        routes: [...app.routes],
        appRoutes: [...(app.appRoutes ?? app.routes)],
        menu: [...app.menu],
        slots: [...app.slots],
        fragments: { ...app.fragments },
        appFragments: { ...(app.appFragments ?? app.fragments) },
        shellFragments: { ...app.shellFragments }
      }
    };
  }

  protected applyRequestContext(event: BetterPortalEvent, context: BetterPortalResolvedRequestContext): void {
    const bpContext = event as unknown as {
      __bpTenantId?: string;
      __bpAppId?: string;
      __bpTenant?: BetterPortalResolvedRequestContext["tenant"];
      __bpApp?: BetterPortalResolvedRequestContext["app"];
      __bpAppAuth?: AppAuthConfig;
    };
    bpContext.__bpTenantId = context.tenant.id;
    bpContext.__bpAppId = context.app.id;
    bpContext.__bpTenant = context.tenant;
    bpContext.__bpApp = context.app;
    bpContext.__bpAppAuth = context.app.auth;
  }

  protected resolveHandlerContext(event: BetterPortalEvent, route?: RegisteredRoute): Partial<RouteHandlerContext<any, any, any, any, unknown>> {
    const managementRoute = route && isBpManagementAuthRoute(route);
    const targetTenantId = managementRoute ? event.url.searchParams.get("tenantId") : null;
    const targetAppId = managementRoute ? event.url.searchParams.get("appId") : null;
    const managementContext = managementRoute
      ? targetTenantId && targetAppId
        ? this.resolveScopedContextById(targetTenantId, targetAppId)
        : this.managementRequestContext()
      : null;
    if (managementContext) this.applyRequestContext(event, managementContext);
    const bpContext = event as unknown as {
      __bpTenantId?: string;
      __bpAppId?: string;
      __bpTenant?: BetterPortalResolvedRequestContext["tenant"];
      __bpApp?: BetterPortalResolvedRequestContext["app"];
      __bpResponseModel?: unknown;
    };
    const tenant = managementRoute ? managementContext?.tenant : bpContext.__bpTenant;
    const app = managementRoute ? managementContext?.app : bpContext.__bpApp;
    return {
      plugin: this,
      ...(tenant ? { tenant } : {}),
      ...(app ? { app } : {}),
      config: this.effectiveServiceConfig(tenant?.id, app?.id),
      ...(bpContext.__bpResponseModel ? { responseModel: bpContext.__bpResponseModel } : {}),
      webhook: async (eventId, payload, options) => {
        try {
          if (!tenant || !app || options?.tenantId && options.tenantId !== tenant.id || options?.appId && options.appId !== app.id) {
            throw new Error("Webhook must use the current request scope");
          }
          await this.emitWebhook(eventId, payload, { tenantId: tenant.id, appId: app.id,
            idempotencyKey: options?.idempotencyKey ?? event.req.headers.get("idempotency-key") ?? randomUUID() });
        } catch (error) {
          // Existing handlers may already have committed their business transaction.
          if (options?.strict) throw error;
          eventObservability(event)?.logger.warn("BP webhook enqueue failed for {eventId}", { eventId });
        }
      }
    };
  }

  /** For jobs with no incoming HTTP request. */
  protected async emitWebhook(eventId: string, payload: JsonValue, scope: {
    tenantId: string; appId?: string; idempotencyKey?: string; serviceId?: string;
  }): Promise<string[]> {
    if (!this.webhookRuntime) throw new Error("No webhook declarations");
    return this.webhookRuntime.emit(eventId, payload, scope);
  }

  protected effectiveServiceConfig(tenantId?: string, appId?: string): Record<string, unknown> {
    if (!tenantId) return {};
    const state = this.configStore.read(this.internalConfigReadTicket(tenantId));
    return {
      ...state.tenant,
      ...(appId ? state.app[appId] ?? {} : {})
    };
  }

  private applyPreviewConfig(scoped: ScopedServiceConfig): void {
    const preview = scoped.previewConfig;
    if (!preview || preview.revision === this.previewConfigRevision) return;
    const key = this.bp.previewConfigKey;
    if (!key) throw new Error("betterportal.previewConfigKey is required for encrypted preview config");
    const tenant = scoped.tenants[0];
    const app = tenant ? scoped.apps.find((candidate) => candidate.tenantId === tenant.id) : undefined;
    if (!tenant || !app) throw new Error("Encrypted preview config is missing its tenant/app scope");

    const decryptScope = (scope: "tenant" | "app", values: unknown): Record<string, unknown> =>
      av.decrypt(buildPreviewConfigSchema(this.manifest.configSchemas, scope), values, (path, value) =>
        decryptPreviewConfigValue(key, scope, path, value)
      );
    const tenantValues = decryptScope("tenant", preview.tenant);
    const appValues = decryptScope("app", preview.app);
    const ticket = this.internalConfigReadTicket(tenant.id);
    const current = this.configStore.read(ticket);
    for (const configKey of Object.keys(current.tenant)) this.configStore.clearKey?.(tenant.id, undefined, configKey, ticket);
    for (const configKey of Object.keys(current.app[app.id] ?? {})) this.configStore.clearKey?.(tenant.id, app.id, configKey, ticket);
    this.configStore.write(tenant.id, undefined, tenantValues, ticket);
    this.configStore.write(tenant.id, app.id, appValues, ticket);
    this.previewConfigRevision = preview.revision;
  }

  private internalConfigReadTicket(tenantId: string): ServiceConfigTicketClaims {
    const now = Math.floor(Date.now() / 1000);
    return {
      iss: this.manifest.pluginId,
      aud: this.manifest.pluginId,
      sub: this.manifest.pluginId,
      iat: now,
      exp: now + 60,
      jti: `${tenantId}:${now}`,
      realm: "control-plane",
      tenantId,
      serviceId: this.manifest.pluginId,
      actions: ["config.read"]
    };
  }

  protected async describeCorsContextFailure(event: BetterPortalEvent): Promise<{ candidateHosts: string; configuredAppHosts: string } | undefined> {
    const headers = eventHeaders(event);
    if (this.scopedConfig) {
      const candidateHosts = [
        hostFromHeaderValue(resolveEmbeddedSourceHeader(headers, this.headerTrustOptions(event))),
        hostFromHeaderValue(resolveThemeSourceHeader(headers, this.headerTrustOptions(event)))
      ].filter((value): value is string => !!value);

      return {
        candidateHosts: [...new Set(candidateHosts)].join(","),
        configuredAppHosts: this.scopedConfig.apps
          .map((app) => `${app.id}:[${app.hostnames.map((hostname) => hostFromHeaderValue(hostname) ?? hostname).join(",")}]`)
          .join(";")
      };
    }

    if (!this.configProvider) {
      return undefined;
    }

    const portalConfig = await this.configProvider.loadConfig();
    const details = describeEmbeddedContextResolution(portalConfig, headers, this.headerTrustOptions(event));
    return {
      candidateHosts: details.candidates.join(","),
      configuredAppHosts: details.appHosts.map((app) => `${app.appId}:[${app.hosts.join(",")}]`).join(";")
    };
  }

  private logContextResolutionFailure(
    event: BetterPortalEvent,
    mode: "embedded" | "theme",
    error?: unknown,
    details?: { candidateHosts: string; configuredAppHosts: string }
  ): void {
    const obs = eventObservability(event);
    if (!obs) return;

    const normalizedError = error instanceof Error ? error : null;
    obs.logger.warn(
      "BetterPortal {mode} context not resolved for request host={host} origin={origin} referer={referer} candidateHosts={candidateHosts} configuredAppHosts={configuredAppHosts}: {reason}",
      {
        mode,
        host: event.req.headers.get("host") ?? "",
        origin: event.req.headers.get("origin") ?? "",
        referer: event.req.headers.get("referer") ?? "",
        candidateHosts: details?.candidateHosts ?? "",
        configuredAppHosts: details?.configuredAppHosts ?? "",
        reason: normalizedError?.message ?? "no active app matched request host/origin/referer"
      }
    );
  }

  /**
   * Resolve credentials from persisted pairing state, then BSB configuration.
   * Without both credentials, wait in setup mode for browser-driven pairing.
   */
  private resolveCredentials(obs: Observable): void {
    // Self-hosted services (the CP itself - e.g. config-manager) don't poll a
    // remote CP and never enter setup mode.
    if (!this.requireBetterPortalConfigSource) {
      this.inSetupMode = false;
      this.resolvedApiKey = null;
      this.resolvedCpUrl = null;
      return;
    }

    const stored = this.bootstrapState.read();

    this.resolvedApiKey =
      stored.apiKey ?? this.bp.serviceApiKey ?? null;
    this.resolvedCpUrl =
      stored.cpUrl ?? this.bp.controlPlaneUrl ?? null;

    if (this.resolvedApiKey && this.resolvedCpUrl) {
      this.inSetupMode = false;
      const source = stored.apiKey ? "bootstrap-state" : "bsb-config";
      obs.log.info("Credentials loaded from {source}; CP={cpUrl}", {
        source,
        cpUrl: this.resolvedCpUrl
      });
    } else {
      this.inSetupMode = true;
    }
  }

  private validateBetterPortalConfig(obs: Observable): void {
    if (!this.requireBetterPortalConfigSource) {
      return;
    }

    const bp = this.bp;
    const localPath = bp.bpConfigPath;
    const hasLocalPath = !!localPath;
    const hasSync = !!this.resolvedApiKey && !!this.resolvedCpUrl;

    if (!hasLocalPath && !hasSync) {
      // Setup mode - service will accept POST /.well-known/bp/install
      obs.log.warn(
        "No credentials available - entering setup mode. POST /.well-known/bp/install with setupToken+cpUrl to provision. For CI previews, configure betterportal.controlPlaneUrl and betterportal.serviceApiKey through BSB/Vault; legacy BP_* environment injection is not supported. See docs/operations/preview-environments.md#bsbvault-provisioning-and-migration."
      );
      return;
    }

    if (!hasSync && hasLocalPath) {
      obs.log.warn(
        "BetterPortal control-plane sync is disabled; using local file config at {path}. Dev mode only.",
        { path: localPath }
      );
    } else if (hasLocalPath) {
      obs.log.warn(
        "BetterPortal local file config at {path} configured alongside control-plane sync; sync is authoritative after connect.",
        { path: localPath }
      );
    }
  }

  private requireTenantConfigSource(event: BetterPortalEvent): Response | undefined {
    if (!this.requireBetterPortalConfigSource) {
      return undefined;
    }

    if (this.scopedConfig || this.configProvider) {
      return undefined;
    }

    if (this.isPreSyncCorePath(event.url.pathname)) {
      return undefined;
    }

    const detail = this.inSetupMode
      ? "Service is in setup mode. POST /.well-known/bp/install with {setupToken, cpUrl} to provision."
      : "The service is running in control-plane sync mode, but no tenant/app config has been received.";

    return coreJsonResponse({
      error: this.inSetupMode ? "BetterPortal service awaiting setup" : "BetterPortal tenant/app config has not synced yet",
      detail
    }, 503,
    this.inSetupMode ? "service.setup_required" : "service.config_not_synced",
    detail);
  }

  private resolveConfigEncryptionKey(): string | undefined {
    return this.bootstrapState.read().configEncryptionKey;
  }

  private isPreSyncCorePath(pathname: string): boolean {
    if (pathname === "/.well-known/bp/health") return true;
    if (pathname === "/.well-known/bp/manifest") return true;
    if (pathname === "/.well-known/bp/schema.json") return true;
    if (pathname === "/.well-known/bp/install") return true;
    if (pathname === "/.well-known/bp/hostname-change") return true;
    if (pathname === "/.well-known/jwks.json") return true;
    if (pathname === "/.well-known/bp/bootstrap") return true;
    if (pathname === "/.well-known/bp/bootstrap/commit") return true;
    if (pathname === "/.well-known/bp/services/redeem") return true;
    if (pathname === "/.well-known/bp/admin/services/begin-install") return true;
    return false;
  }

  /** Verify a management-app user before disclosing live service diagnostics. */
  private async canReadHealthDiagnostics(event: BetterPortalEvent): Promise<boolean> {
    const bearer = /^Bearer\s+(\S+)$/i.exec(event.req.headers.get("authorization") ?? "")?.[1];
    if (!bearer) return false;
    try {
      const context = this.managementRequestContext() ?? await this.resolveRequestContext(event);
      if (!context || !context.tenant.active) return false;
      const { tenant, app } = context;
      const root = this.getPlatformRootAuthScope(tenant.id, app.id);
      if (root?.tenantId !== tenant.id || root.appId !== app.id) return false;
      const verifier = this.getConfiguredJwtVerifier(tenant.id, app.id);
      if (!verifier) return false;
      const claims = await verifier.verify(bearer, { tenantId: tenant.id, appId: app.id });
      return claims.tokenType === "access" && !!claims.sub
        && claims.tenantId === tenant.id && claims.appId === app.id;
    } catch {
      // Invalid credentials or unavailable auth must never expose diagnostics.
      return false;
    }
  }

  /** Keep live probes minimal; setup and verified management users may see diagnostics. */
  private renderHealth(includeDiagnostics = this.inSetupMode): Response {
    const synced = Boolean(this.scopedConfig);
    const localConfig = Boolean(this.configProvider);
    const ready = !this.requireBetterPortalConfigSource || this.inSetupMode || localConfig
      || (synced && this.manifestSync.state === "synced");
    const status = ready ? 200 : 503;
    const headers = { "cache-control": "private, no-store", vary: "Authorization" };
    if (!includeDiagnostics) return jsonResponse({ ok: ready }, status, headers);

    const response = jsonResponse({
      ok: ready,
      ready,
      pluginId: this.manifest.pluginId,
      version: this.manifest.version,
      setupMode: this.inSetupMode,
      config: {
        synced,
        localConfig,
        tenants: this.scopedConfig?.tenants.length ?? 0,
        apps: this.scopedConfig?.apps.length ?? 0
      },
      manifestSync: { ...this.manifestSync, lastSuccessAgeMs: this.manifestSync.lastSuccessAt
        ? Date.now() - Date.parse(this.manifestSync.lastSuccessAt) : null },
      sync: {
        mode: this.inSetupMode
          ? "setup"
          : !this.requireBetterPortalConfigSource
            ? "control-plane"
          : localConfig
            ? "local"
            : this.resolvedApiKey && this.resolvedCpUrl
              ? "control-plane"
              : "missing",
        state: ready
          ? this.inSetupMode
            ? "awaiting-install"
            : !this.requireBetterPortalConfigSource
              ? "source"
            : synced
              ? "synced"
              : "local-config"
          : "awaiting-sync"
      }
    }, status, headers);
    return ready
      ? response
      : withCoreHttpOutcome(response, {
          code: "discovery.health_unready",
          reason: "BetterPortal tenant/app config has not synced yet"
        });
  }

  private emitSse(viewId: string, scope: BetterPortalSseEmitScope, input: unknown): void {
    if (!scope.tenantId || !scope.appId) {
      throw new Error("BetterPortal SSE emission requires tenantId and appId");
    }
    const route = this.registeredRoutes.find((candidate) => candidate.viewId === viewId);
    if (!route?.sse || !("inputSchema" in route.sse)) {
      throw new Error(`BetterPortal SSE route "${viewId}" does not accept emitted input`);
    }
    route.sse.publish({
      tenant: { id: scope.tenantId },
      app: { id: scope.appId }
    }, input);
  }

  private localServiceInstanceIds(_context: BetterPortalResolvedRequestContext): Set<string> {
    const ids = new Set(this.scopedConfig?.m2m?.localServiceIds ?? []);
    if (this.scopedConfig?.serviceIdentity?.id) ids.add(this.scopedConfig.serviceIdentity.id);
    return ids;
  }

  private normalizeSitemapEntries(value: unknown): RouteSitemapEntry[] {
    if (!Array.isArray(value)) throw new TypeError("sitemap provider must return an array");
    return value.map((raw, index) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new TypeError(`sitemap entry ${index} must be an object`);
      }
      const entry = raw as Record<string, unknown>;
      const params: Record<string, string | number | boolean> = {};
      if (entry.params !== undefined) {
        if (!entry.params || typeof entry.params !== "object" || Array.isArray(entry.params)) {
          throw new TypeError(`sitemap entry ${index}.params must be an object`);
        }
        for (const [name, value] of Object.entries(entry.params as Record<string, unknown>)) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
            || !["string", "number", "boolean"].includes(typeof value)
            || String(value).length < 1
            || String(value).length > 100) {
            throw new TypeError(`sitemap entry ${index} has invalid parameter ${name}`);
          }
          params[name] = value as string | number | boolean;
        }
      }
      let lastModified: string | undefined;
      if (entry.lastModified !== undefined) {
        const date = entry.lastModified instanceof Date ? entry.lastModified : new Date(String(entry.lastModified));
        if (Number.isNaN(date.getTime())) throw new TypeError(`sitemap entry ${index}.lastModified is invalid`);
        lastModified = date.toISOString();
      }
      const frequencies = new Set(["always", "hourly", "daily", "weekly", "monthly", "yearly", "never"]);
      if (entry.changeFrequency !== undefined && !frequencies.has(String(entry.changeFrequency))) {
        throw new TypeError(`sitemap entry ${index}.changeFrequency is invalid`);
      }
      if (entry.priority !== undefined
        && (typeof entry.priority !== "number" || entry.priority < 0 || entry.priority > 1)) {
        throw new TypeError(`sitemap entry ${index}.priority must be between 0 and 1`);
      }
      return {
        ...(Object.keys(params).length ? { params } : {}),
        ...(lastModified ? { lastModified } : {}),
        ...(entry.changeFrequency ? { changeFrequency: entry.changeFrequency as RouteSitemapEntry["changeFrequency"] } : {}),
        ...(typeof entry.priority === "number" ? { priority: entry.priority } : {})
      };
    });
  }

  private async serviceSeoRoutes(
    context: BetterPortalResolvedRequestContext,
    signal: AbortSignal
  ): Promise<RuntimeSitemapRoute[]> {
    const localIds = this.localServiceInstanceIds(context);
    const appRoutes = context.app.appRoutes ?? context.app.routes;
    const providers = new Map(this.registeredRoutes.flatMap((route) => {
      const operation = route.methodRoutes?.GET;
      return operation && typeof operation.sitemap === "function"
        ? [[route.viewId, { route, operation }] as const]
        : [];
    }));
    const results: RuntimeSitemapRoute[] = [];
    for (const mount of appRoutes) {
      if (!localIds.has(mount.serviceId) || mount.enabled === false || mount.authRequired !== false) continue;
      const provider = providers.get(mount.viewId);
      if (!provider || !mount.operations.includes(provider.operation.operationId) || typeof provider.operation.sitemap !== "function") continue;
      const entries = await provider.operation.sitemap({
        plugin: this,
        tenant: context.tenant,
        app: context.app,
        config: this.effectiveServiceConfig(context.tenant.id, context.app.id),
        route: {
          viewId: provider.route.viewId,
          path: mount.resolvedServicePath ?? mount.servicePathVariant ?? mount.targetPath ?? provider.route.path
        },
        signal
      });
      results.push({ routeId: mount.id, entries: this.normalizeSitemapEntries(entries) });
    }
    return results;
  }

  private appRequestOrigin(app: BetterPortalResolvedRequestContext["app"], event: BetterPortalEvent): string {
    const requestHost = hostFromHeaderValue(event.req.headers.get("host") ?? undefined) ?? "";
    const configured = app.hostnames.find((hostname) => hostFromHeaderValue(hostname) === requestHost)
      ?? app.hostnames[0]
      ?? "";
    if (configured.startsWith("http://") || configured.startsWith("https://")) return configured.replace(/\/+$/, "");
    return `https://${configured.replace(/\/+$/, "")}`;
  }

  private seoCacheTtl(app: BetterPortalResolvedRequestContext["app"]): number {
    switch (app.seo?.serviceCache ?? "24h") {
      case "none": return 0;
      case "1h": return 60 * 60_000;
      case "7d": return 7 * 24 * 60 * 60_000;
      default: return 24 * 60 * 60_000;
    }
  }

  private probeServiceSeo(
    context: BetterPortalResolvedRequestContext,
    serviceId: string,
    origin: string
  ): Promise<RuntimeSitemapRoute[]> {
    const key = `${context.tenant.id}:${context.app.id}:${serviceId}`;
    const now = Date.now();
    const cached = this.seoProbeCache.get(key);
    if (cached?.pending) return cached.pending;
    if (cached && cached.expiresAt > now) {
      if (cached.error) return Promise.reject(cached.error);
      return Promise.resolve(cached.data ?? []);
    }

    const pending = (async () => {
      const service = context.tenant.services.find((candidate) => candidate.id === serviceId && candidate.enabled);
      if (!service) throw new Error(`SEO service instance unavailable: ${serviceId}`);
      const allowedRouteIds = new Set((context.app.appRoutes ?? context.app.routes)
        .filter((route) => route.serviceId === serviceId)
        .map((route) => route.id));
      const response = await fetch(`${service.hostname.replace(/\/+$/, "")}/.well-known/bp/seo`, {
        method: "GET",
        headers: { Accept: "application/json", Origin: origin },
        signal: AbortSignal.timeout(10_000)
      });
      if (!response.ok) throw new Error(`SEO service probe failed: ${serviceId} returned ${response.status}`);
      const allowedOrigin = response.headers.get("access-control-allow-origin");
      if (allowedOrigin !== "*" && allowedOrigin !== origin) {
        throw new Error(`SEO service probe failed: ${serviceId} is not browser-accessible from ${origin}`);
      }
      const payload = await response.json() as { routes?: unknown };
      if (!Array.isArray(payload.routes)) throw new Error(`SEO service probe returned invalid payload: ${serviceId}`);
      return payload.routes.map((raw, index) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw new TypeError(`SEO service route ${index} is invalid`);
        }
        const route = raw as { routeId?: unknown; entries?: unknown };
        if (typeof route.routeId !== "string") throw new TypeError(`SEO service route ${index}.routeId is invalid`);
        if (!allowedRouteIds.has(route.routeId)) {
          throw new TypeError(`SEO service route ${index}.routeId does not belong to service ${serviceId}`);
        }
        return { routeId: route.routeId, entries: this.normalizeSitemapEntries(route.entries) };
      });
    })();
    this.seoProbeCache.set(key, { expiresAt: Number.POSITIVE_INFINITY, pending });
    return pending.then((data) => {
      this.seoProbeCache.set(key, { expiresAt: Date.now() + this.seoCacheTtl(context.app), data });
      return data;
    }).catch((error) => {
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.seoProbeCache.set(key, { expiresAt: Date.now() + 5 * 60_000, error: normalized });
      throw normalized;
    });
  }

  private async shellSeoDocuments(event: BetterPortalEvent): Promise<{
    context: BetterPortalResolvedRequestContext;
    origin: string;
    documents: ReturnType<typeof buildSeoDocuments>;
  } | Response> {
    const context = await this.resolveRequestContext(event);
    if (!context) {
      return coreJsonResponse(
        { error: "BetterPortal tenant/app context required" },
        400,
        "seo.context_unresolved",
        "BetterPortal tenant/app context is required to build SEO documents"
      );
    }
    this.applyRequestContext(event, context);
    const requestOrigin = this.appRequestOrigin(context.app, event);
    const canonicalOrigin = context.app.seo?.canonicalOrigin?.replace(/\/+$/, "") ?? requestOrigin;
    const seoServiceIds = new Set((context.app.appRoutes ?? context.app.routes)
      .filter((route) =>
        route.enabled !== false
        && route.authRequired === false
        && (route.kind ?? "page") === "page"
      )
      .map((route) => route.serviceId));
    const runtime: RuntimeSitemapRoute[] = [];
    const failed = new Set<string>();
    const localIds = this.localServiceInstanceIds(context);
    let localSeoNeeded = false;
    await Promise.all([...seoServiceIds].map(async (serviceId) => {
      if (localIds.has(serviceId)) {
        localSeoNeeded = true;
        return;
      }
      try {
        runtime.push(...await this.probeServiceSeo(context, serviceId, requestOrigin));
      } catch (error) {
        failed.add(serviceId);
        eventObservability(event)?.logger.warn("BP SEO: service probe failed service={serviceId} app={appId} reason={reason}", {
          serviceId,
          appId: context.app.id,
          reason: error instanceof Error ? error.message : String(error)
        });
      }
    }));
    if (localSeoNeeded) {
      try {
        runtime.push(...await this.serviceSeoRoutes(context, AbortSignal.timeout(15_000)));
      } catch (error) {
        for (const serviceId of seoServiceIds) {
          if (localIds.has(serviceId)) failed.add(serviceId);
        }
        eventObservability(event)?.logger.warn("BP SEO: local provider failed app={appId} reason={reason}", {
          appId: context.app.id,
          reason: error instanceof Error ? error.message : String(error)
        });
      }
    }
    if (failed.size && (context.app.seo?.serviceFailure ?? "omit-service") === "error") {
      return coreJsonResponse(
        { error: "Sitemap service data unavailable", services: [...failed] },
        503,
        "seo.service_data_unavailable",
        "One or more services required for the sitemap were unavailable",
        { "bp.seo.failed_services": boundedDiagnosticList([...failed]) }
      );
    }
    return {
      context,
      origin: canonicalOrigin,
      documents: buildSeoDocuments(context.app, canonicalOrigin, runtime, failed)
    };
  }

  private registerSeoRoutes(): void {
    this.app.get("/.well-known/bp/seo", async (event) => {
      const context = await this.resolveRequestContext(event);
      if (!context) {
        return coreJsonResponse(
          { error: "BetterPortal tenant/app context required" },
          400,
          "seo.context_unresolved",
          "BetterPortal tenant/app context is required to build service SEO data"
        );
      }
      this.applyRequestContext(event, context);
      try {
        const routes = await this.serviceSeoRoutes(context, AbortSignal.timeout(15_000));
        return jsonResponse({ routes } as unknown as JsonValue);
      } catch (error) {
        return coreJsonResponse({
          error: "Unable to build service sitemap data",
          detail: error instanceof Error ? error.message : String(error)
        }, 500, "seo.generation_failed", "Unable to build service sitemap data");
      }
    });

    if (!this.manifest.shell) return;
    this.app.get("/robots.txt", async (event) => {
      const result = await this.shellSeoDocuments(event);
      if (result instanceof Response) return result;
      return new Response(result.documents.robots, {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "public, max-age=300"
        }
      });
    });
    this.app.get("/sitemap.xml", async (event) => {
      const result = await this.shellSeoDocuments(event);
      if (result instanceof Response) return result;
      const chunks = buildSitemapChunks(result.documents.sitemap);
      const body = chunks.length === 1 ? chunks[0] : buildSitemapIndex(result.origin, chunks.length);
      return new Response(body, {
        headers: {
          "content-type": "application/xml; charset=utf-8",
          "cache-control": "public, max-age=300"
        }
      });
    });
    this.app.get("/sitemaps/:chunk", async (event) => {
      const result = await this.shellSeoDocuments(event);
      if (result instanceof Response) return result;
      const chunks = buildSitemapChunks(result.documents.sitemap);
      const value = (event as unknown as { context?: { params?: { chunk?: string } } }).context?.params?.chunk;
      const index = Number(value?.replace(/\.xml$/, "")) - 1;
      if (!Number.isInteger(index) || index < 0 || index >= chunks.length || chunks.length === 1) {
        return withCoreHttpOutcome(new Response("Not found", { status: 404 }), {
          code: "seo.chunk_not_found",
          reason: "Requested sitemap chunk does not exist",
          attributes: { "bp.seo.chunk": value ?? "" }
        });
      }
      return new Response(chunks[index], {
        headers: {
          "content-type": "application/xml; charset=utf-8",
          "cache-control": "public, max-age=300"
        }
      });
    });
  }

  // -- Install endpoint ----------------------------------------------

  /**
   * Mounts POST /.well-known/bp/install - the browser-driven service installer.
   * Caller posts `{ setupToken, cpUrl }`. Service fetches CP JWKS, verifies the
   * setup token, then redeems it for the real apiKey via CP /services/redeem.
   * Persists credentials and starts CP sync.
   */
  private registerInstallEndpoint(obs: Observable): void {
    if (this.requireBetterPortalConfigSource === false) return;
    this.app.post("/.well-known/bp/install", async (event) => {
      // CORS already handled by handleWithCors for public discovery paths.
      const body = await readBoundedJsonBody(event.req, 1024 * 1024);
      if (body instanceof Response) return body;
      if (!body || typeof body !== "object") {
        return coreJsonResponse(
          { error: "Request body must be JSON object" },
          400,
          "service.install_payload_invalid",
          "Install request body must be a JSON object"
        );
      }
      const { setupToken, cpUrl } = body as { setupToken?: string; cpUrl?: string };
      if (typeof setupToken !== "string" || setupToken.length === 0) {
        return coreJsonResponse(
          { error: "Missing setupToken" },
          400,
          "service.install_payload_invalid",
          "Install request is missing setupToken"
        );
      }
      if (typeof cpUrl !== "string" || cpUrl.length === 0) {
        return coreJsonResponse(
          { error: "Missing cpUrl" },
          400,
          "service.install_payload_invalid",
          "Install request is missing cpUrl"
        );
      }

      let ownsInstall = false;
      let committed = false;

      try {
        const normalizedCp = normalizeControlPlaneUrl(cpUrl);
        if (this.resolvedCpUrl && normalizedCp !== normalizeControlPlaneUrl(this.resolvedCpUrl)) {
          return coreJsonResponse(
            { error: "Installation control plane does not match configured trust" },
            403,
            "service.install_control_plane_mismatch",
            "Installation control plane does not match configured trust"
          );
        }
        const jwksUri = `${normalizedCp}/.well-known/jwks.json`;
        if ((this.setupVerifications ?? 0) >= 4) {
          return coreJsonResponse({ error: "Too many pairing requests" }, 429,
            "service.install_busy", "Too many concurrent setup-token verifications");
        }
        this.setupVerifications = (this.setupVerifications ?? 0) + 1;
        let claims;
        try {
          claims = await verifySetupToken(setupToken, {
            jwks: { jwksUri, issuer: normalizedCp, cache: Boolean(this.resolvedCpUrl) }, expectedIssuer: normalizedCp
          });
          const receivingOrigin = new URL(this.deriveOwnUrl(event)).origin;
          const tokenAddress = new URL(normalizeControlPlaneUrl(claims.serviceUrl));
          if (tokenAddress.pathname !== "/" || claims.serviceUrl.includes("?") || claims.serviceUrl.includes("#")
            || tokenAddress.origin !== receivingOrigin) {
            throw new Error("Setup token is intended for a different service URL");
          }
        } catch {
          obs.log.warn("Setup token verification failed");
          return coreJsonResponse({ error: "Setup token verification failed" }, 400,
            "service.install_token_invalid", "Setup token verification failed");
        } finally { this.setupVerifications--; }

        if (claims.cpJwksUri && claims.cpJwksUri !== jwksUri) {
          return coreJsonResponse(
            { error: "Setup token cpJwksUri mismatch" },
            400,
            "service.install_token_mismatch",
            "Setup token control-plane JWKS URI does not match cpUrl"
          );
        }

        // Verification may await another host. Recheck trust before committing,
        // and only hold the install guard for a verified pairing request.
        if (this.resolvedCpUrl && normalizedCp !== normalizeControlPlaneUrl(this.resolvedCpUrl)) {
          return coreJsonResponse({ error: "Installation control plane does not match configured trust" }, 403,
            "service.install_control_plane_mismatch", "Installation control plane does not match configured trust");
        }
        if (this.installInProgress) {
          return coreJsonResponse({ error: "Pairing is already in progress" }, 409,
            "service.install_in_progress", "Pairing is already in progress");
        }
        this.installInProgress = ownsInstall = true;
        const stored = this.bootstrapState.read();
        const replay = stored.apiKey && stored.cpUrl === normalizedCp
          && stored.installation?.jti === claims.jti && stored.installation.instanceId === claims.instanceId
          && stored.installation.serviceUrl === claims.serviceUrl;
        let redeemBody: { apiKey?: string; cpId?: string; cpJwksUri?: string } = stored;
        if (!replay) {
          // Redeem token at CP - exchanges single-use setup token for the real apiKey.
          // Also pushes our JWKS (if we're an auth provider) so the CP can verify
          // JWTs we issue WITHOUT fetching JWKS from us (CM cannot reach services).
          const redeemResponse = await fetch(`${normalizedCp}/.well-known/bp/services/redeem`, {
            redirect: "error",
            method: "POST",
            headers: { "content-type": "application/json", "accept": "application/json" },
            body: JSON.stringify({
              setupToken,
              pluginId: this.manifest.pluginId,
              serviceUrl: this.deriveOwnUrl(event),
              ...(this.publishedAuthProvider ? { authProvider: this.publishedAuthProvider } : {}),
              ...(this.publishedJwks ? { jwks: this.publishedJwks } : {})
            })
          });
          if (!redeemResponse.ok) {
            const text = await redeemResponse.text().catch(() => "");
            obs.log.warn("CP redeem failed: status={status} body={body}", { status: redeemResponse.status, body: text });
            return coreJsonResponse(
              { error: "CP rejected redeem", detail: text },
              502,
              "service.install_redeem_failed",
              "Control plane rejected the install token",
              { "http.response.status_code.upstream": redeemResponse.status }
            );
          }
          redeemBody = await redeemResponse.json() as { apiKey?: string; cpId?: string; cpJwksUri?: string };
        }
        if (typeof redeemBody.apiKey !== "string" || redeemBody.apiKey.length === 0) {
          return coreJsonResponse(
            { error: "CP redeem response missing apiKey" },
            502,
            "service.install_redeem_failed",
            "Control-plane install response did not contain an API key"
          );
        }

        // Persist + log + reconnect to CP.
        const configEncryptionKey = this.resolveConfigEncryptionKey() ?? `bp_cek_${randomBytes(32).toString("base64url")}`;
        if (!replay) this.bootstrapState.write({
          apiKey: redeemBody.apiKey,
          cpUrl: normalizedCp,
          cpId: redeemBody.cpId,
          cpJwksUri: redeemBody.cpJwksUri ?? jwksUri,
          configEncryptionKey,
          installedAt: new Date().toISOString(),
          installation: { instanceId: claims.instanceId, serviceUrl: claims.serviceUrl,
            cpUrl: normalizedCp, cpJwksUri: jwksUri, jti: claims.jti,
            ...(claims.scope ? { scope: claims.scope } : {}) }
        });
        // The durable first pair owns trust even if activation below fails.
        committed = true;
        this.resolvedApiKey = redeemBody.apiKey;
        this.resolvedCpUrl = normalizedCp;
        this.inSetupMode = false;
        this.manifestSync = { ...this.manifestSync, state: "retrying", lastAttemptAt: new Date().toISOString() };
        this.runtimeConfigEncryptionKey = configEncryptionKey;
        if (this.manifest.configSchemas.length > 0) {
          this.configStore = new FileBackedServiceConfigStore({
            filePath: this.serviceConfigStorePath(this.manifest.pluginId),
            configSchemas: this.manifest.configSchemas,
            encryptionKey: configEncryptionKey
          });
        }
        this.initializeS2SIdentity(obs);

        obs.log.info("Install complete for {pluginId}; apiKey persisted; starting CP sync", { pluginId: this.manifest.pluginId });

        // The install handshake is not complete until the CP has cached this
        // service's manifest and returned its scoped config. In particular,
        // bootstrap shells must be resolvable before the wizard redirects.
        const synced = await this.connectToControlPlane(obs);
        if (!synced) {
          return coreJsonResponse({
            error: "Install completed, but initial control-plane sync failed",
            installed: true,
            pluginId: this.manifest.pluginId
          }, 503, "service.install_sync_failed", "Initial control-plane sync failed after installation");
        }

        return jsonResponse({
          ok: true,
          pluginId: this.manifest.pluginId,
          apiKey: redeemBody.apiKey,
          cpUrl: normalizedCp,
          manifestVersion: this.manifest.version
        }, 200);
      } catch (err) {
        obs.log.warn("Install handler error: {msg}", { msg: (err as Error).message });
        if (committed) {
          return coreJsonResponse({ error: "Installed; activation failed", installed: true }, 503,
            "service.install_activation_failed", "Activation failed after credentials were saved");
        }
        return coreJsonResponse(
          { error: "Install failed", detail: (err as Error).message },
          400,
          "service.install_failed",
          (err as Error).message || "Service installation failed"
        );
      } finally {
        if (ownsInstall) this.installInProgress = false;
      }
    });
  }

  private registerHostnameChangeEndpoint(obs: Observable): void {
    if (this.requireBetterPortalConfigSource === false) return;
    this.app.post("/.well-known/bp/hostname-change", async (event) => {
      const parsed = await readBoundedJsonBody(event.req, 1024 * 1024);
      if (parsed instanceof Response) return parsed;
      const body = parsed as { changeToken?: string } | null;
      if (!body || typeof body.changeToken !== "string" || body.changeToken.length === 0) {
        return coreJsonResponse(
          { error: "Missing changeToken" },
          400,
          "service.hostname_token_missing",
          "Hostname-change request is missing changeToken"
        );
      }
      const credentials = this.controlPlaneCredentials();
      if (!credentials) {
        return coreJsonResponse(
          { error: "Service is not installed" },
          409,
          "service.setup_required",
          "Service must be installed before confirming a hostname change"
        );
      }

      try {
        const response = await fetch(`${credentials.url}/.well-known/bp/services/confirm-hostname-change`, {
          redirect: "error",
          method: "POST",
          headers: {
            "accept": "application/json",
            "authorization": `Bearer ${credentials.apiKey}`,
            "content-type": "application/json"
          },
          body: JSON.stringify({
            changeToken: body.changeToken,
            serviceUrl: this.deriveOwnUrl(event)
          })
        });
        const responseBody = await response.json().catch(() => ({ error: `Control plane returned HTTP ${response.status}` }));
        const result = jsonResponse(responseBody, response.status);
        return response.status >= 200 && response.status < 400
          ? result
          : withCoreHttpOutcome(result, {
              code: "service.hostname_control_plane_rejected",
              reason: "Control plane rejected the hostname change",
              attributes: { "http.response.status_code.upstream": response.status }
            });
      } catch (error) {
        obs.log.warn("Hostname change confirmation failed: {msg}", { msg: (error as Error).message });
        return coreJsonResponse(
          { error: "Could not verify this service with the control plane" },
          502,
          "service.hostname_verification_failed",
          (error as Error).message || "Could not verify this service with the control plane"
        );
      }
    });
  }

  private serviceConfigStorePath(pluginId: string): string {
    if (this.bp.bpConfigPath) {
      return resolve(dirname(this.bp.bpConfigPath), ".bp-config-state", `${pluginId}.json`);
    }
    return resolve(dirname(this.bp.bootstrapStatePath ?? DEFAULT_BOOTSTRAP_STATE_PATH), "config.json");
  }

  private deriveOwnUrl(event: BetterPortalEvent): string {
    const host = event.req.headers.get("host") ?? `${this.service.host}:${this.service.port}`;
    const proto = event.req.headers.get("x-forwarded-proto") ?? "http";
    return `${proto}://${host}`;
  }

  // Config management

  private registerDefaultConfigRoutes(): void {
    registerServiceConfigRoutes({
      app: this.app,
      serviceId: this.manifest.pluginId,
      configSchemas: this.manifest.configSchemas,
      mode: "hybrid",
      validateTicket: (ticketValue, event, action) =>
        this.validateConfigTicket(ticketValue, event, action),
      validateScope: (scope) => this.validateConfigScope(scope.tenantId, scope.appId),
      readConfig: ({ ticket }) =>
        this.configStore.read(ticket),
      writeConfig: ({ tenantId, appId, values }, { ticket }) =>
        this.mutateServiceConfiguration(tenantId, appId, values, () => this.configStore.write(tenantId, appId, values, ticket)),
      clearConfigKey: ({ tenantId, appId, key }, { ticket }) =>
        this.mutateServiceConfiguration(tenantId, appId, { [key]: undefined }, () => this.configStore.clearKey?.(tenantId, appId, key, ticket) ?? this.configStore.read(ticket))
    });
  }

  /** Providers can fence configuration changes against identity creation. */
  protected async mutateServiceConfiguration<T>(_tenantId: string, _appId: string | undefined, _values: Record<string, unknown>, write: () => T | Promise<T>): Promise<T> {
    return write();
  }

  protected async validateConfigScope(tenantId: string, appId?: string): Promise<boolean> {
    if (this.scopedConfig) {
      const tenant = this.scopedConfig.tenants.find((entry) => entry.id === tenantId);
      if (!tenant?.active) return false;
      if (!appId) return true;
      const configApps = this.scopedConfig.configApps ?? this.scopedConfig.apps;
      return configApps.some((entry) => entry.id === appId && entry.tenantId === tenantId);
    }

    if (!this.configProvider) {
      return false;
    }

    const config = await this.configProvider.loadConfig();
    this.localRoleConfig = config;
    const tenant = config.tenants.find((entry) => entry.id === tenantId);
    if (!tenant?.active) return false;
    if (!appId) return true;
    return config.apps.some((entry) => entry.id === appId && entry.tenantId === tenantId);
  }

  /**
   * Validate a service-config ticket. Primary path: verify a CP-signed RS256
   * ticket against the CP JWKS learned at install/redeem - there is no shared
   * secret and only the CP can mint tickets. Before install (no cpJwksUri yet)
   * the service fails closed: config endpoints reject every request until it has
   * been provisioned.
   */
  protected async validateConfigTicket(
    ticketValue: string | null,
    event: BetterPortalEvent,
    action: ServiceConfigAction
  ): Promise<ServiceConfigTicketClaims | null> {
    if (!ticketValue) return null;

    const { cpUrl, cpJwksUri } = this.bootstrapState.read();
    if (cpUrl && cpJwksUri) {
      try {
        return await verifyServiceConfigTicket(ticketValue, {
          jwksUri: cpJwksUri,
          issuer: cpUrl,
          serviceId: this.manifest.pluginId
        });
      } catch {
        // Not a valid CP ticket - fall through to the dev path (only if enabled).
      }
    }

    return this.validateDevConfigToken(ticketValue, event, action);
  }

  /**
   * Static shared-secret fallback for LOCAL DEVELOPMENT ONLY. Disabled unless
   * allowDevConfigToken is true AND configApiToken is explicitly set in BSB config. It
   * trusts the x-bp-tenant-id header to choose the tenant, so it must never be
   * enabled in production.
   */
  private validateDevConfigToken(
    ticketValue: string,
    event: BetterPortalEvent,
    action: ServiceConfigAction
  ): ServiceConfigTicketClaims | null {
    if (this.bp.allowDevConfigToken !== true) return null;
    const expectedToken = this.bp.configApiToken;
    if (!expectedToken) return null;

    const expected = Buffer.from(expectedToken);
    const actual = Buffer.from(ticketValue);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      return null;
    }

    const tenantId = event.req.headers.get("x-bp-tenant-id") ?? "tenant-main";
    const now = Math.floor(Date.now() / 1000);
    return {
      iss: "betterportal-dev",
      aud: ["betterportal-service-config"],
      sub: "admin.dev",
      exp: now + 300,
      iat: now,
      jti: `bp-config-${now}`,
      realm: "control-plane",
      tenantId,
      serviceId: this.manifest.pluginId,
      actions: [action]
    };
  }
}
