import { effectiveUserAuth } from "./defaultRole.js";
import { effectiveRouteAuth, hasLegacyDefaultRole, resolveDefaultUserRoleEnabled } from "@betterportal/framework";
import type { PostgresConfigChanges } from "./storage/configChanges.js";
import { isPageOperation } from "./routeMounts.js";
import {
  type BSBServiceConstructor,
  createBroadcastEvent,
  createConfigSchema,
  createEventSchemas,
  createFireAndForgetEvent,
  type Observable
} from "@bsb/base";
import * as av from "anyvali";
import { BPService, BetterPortalConfigSchema } from "@betterportal/plugin-bsb";
import { resolve } from "node:path";
import { createStaticJwksVerifier } from "@betterportal/framework";
import type { JwtVerifier, AppAuthConfig } from "@betterportal/framework";
import {
  cpBootstrap,
  type CpBootstrapState
} from "./cpBootstrap.js";
import { registerSetupEndpoints } from "./setupTokens.js";
import { registerBootstrapEndpoint } from "./bootstrapEndpoint.js";
import { registerAdminApiRoutes } from "./adminApi.js";
import { readAppPage, readCacheData, readDirectory, readRequestConfig, type CacheData } from "./appQueries.js";
import { registerMenuEditorRoutes } from "./menuEditor.js";
import { registerFragmentsEditorRoutes } from "./fragmentsEditor.js";
import { registerWebhookRoutes } from "./webhooks.js";
import { analyzeOperationDependencies, deriveRolePermissions, getCachedManifestForService, getManifestCache, hydrateManifestCache, reconcileServiceRegistry, registerSyncEndpoint } from "./syncApi.js";
import { approveM2MConnections, buildM2MConnectionModel } from "./m2mConnections.js";
import { registerPreviewDeploymentApi } from "./previewApi.js";
import { registerRawManagementAccessControl } from "./accessControl.js";
import {
  deleteExpiredPreviewDeployments,
  reconcilePreviewService,
  visibleAdminConfig
} from "./previewEnvironments.js";
import { setConfigManagerRouteContext } from "./routeContext.js";
import { isApiRoute } from "./routeMounts.js";
import { resolveRoleAuthority, resolveRoleSyncUrl } from "./roleAuthority.js";
import {
  describeEmbeddedContextResolution,
  eventHeaders,
  eventObservability,
  resolveEmbeddedRequestContext,
  type BetterPortalEvent,
  type BetterPortalResolvedRequestContext,
  type BetterPortalRegistry,
  type PlatformConfigStore,
  uuidv7
} from "@betterportal/framework";
import {
  createStorageFromConfig,
  getAvailableServiceInstanceIdsForApp,
  getServicePluginId,
  PostgresStorage,
  PlatformConfigStorageSchema
} from "./storage/index.js";
import BetterportalConfigManagerClient from "../../.bsb/clients/service-betterportal-config-manager.js";

// Parse-only base for relative request URLs. Never emit this origin.
const RELATIVE_URL_PARSE_BASE = "http://betterportal.invalid";

function applyWellKnownCors(event: BetterPortalEvent): Response | undefined {
  const origin = event.req.headers.get("origin") ?? "*";
  event.res.headers.set("Access-Control-Allow-Origin", origin);
  event.res.headers.set("Vary", "Origin");
  event.res.headers.set("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  event.res.headers.set(
    "Access-Control-Allow-Headers",
    "Authorization,Content-Type,Accept,Idempotency-Key,HX-Request,HX-Current-URL,HX-Target,HX-Trigger,HX-Trigger-Name,X-BP-Tenant-Id,X-BP-App-Id,traceparent,tracestate,baggage"
  );
  event.res.headers.set(
    "Access-Control-Expose-Headers",
    "HX-Location,HX-Redirect,HX-Refresh,HX-Push-Url,HX-Replace-Url,BP-SetHeader,BP-RemoveHeader"
  );
  event.res.headers.set("Access-Control-Max-Age", "600");
  if (event.req.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }
  return undefined;
}

/** Tenant service-instance id (UUIDv7) → pluginId, for the auth permission check. */
function buildServiceIdAliases(
  config: {
    tenants: Array<{ id: string; services: Array<{ id: string; serviceId?: string }> }>;
    sharedServiceActivations?: Array<{ id: string; tenantId: string; sharedServiceId: string; enabled?: boolean }>;
  },
  tenantId: string
): Record<string, string> {
  const aliases: Record<string, string> = {};
  const tenant = config.tenants.find((t) => t.id === tenantId);
  for (const svc of tenant?.services ?? []) {
    if (svc.serviceId) aliases[svc.id] = svc.serviceId;
  }
  for (const activation of config.sharedServiceActivations ?? []) {
    if (activation.enabled !== false && activation.tenantId === tenantId) {
      aliases[activation.id] = activation.sharedServiceId;
    }
  }
  return aliases;
}

const PluginConfigSchema = av.object({
  host: av.string().minLength(1).default("0.0.0.0"),
  port: av.int().min(1).default(80),
  betterportal: BetterPortalConfigSchema,
  storage: PlatformConfigStorageSchema,
  requestTimeoutMs: av.int().min(1).default(2000),
  /** Path to RSA keypair JSON used to sign envelope/setup tokens. Auto-generated on first boot. */
  cpKeyStorePath: av.string().minLength(1).default("./.bp-cp-state/keys.json"),
  /** Public issuer URL (matches token `iss` claim). Must be externally reachable by services and browsers. */
  cpIssuer: av.string().minLength(1),
  /** Required audience for tokens issued by this CP. */
  cpAudience: av.string().minLength(1).default("betterportal-control-plane")
});

const PlatformConfigChangedEventSchema = av.object({
  revision: av.number().min(0)
});

const WebhookDeliveryAvailableEventSchema = av.object({});

const Config = createConfigSchema(
  {
    name: "service-betterportal-config-manager",
    description: "BetterPortal config management admin service",
    tags: ["betterportal", "service", "admin", "config"],
    documentation: ["./README.md"],
    image: "./betterportal-logo.png"
  },
  PluginConfigSchema
);

const EventSchemas = createEventSchemas({
  emitEvents: {
    "webhook.delivery.available": createFireAndForgetEvent(
      WebhookDeliveryAvailableEventSchema,
      "Wakes one config-manager instance to process durable webhook deliveries."
    )
  },
  onEvents: {},
  emitReturnableEvents: {},
  onReturnableEvents: {},
  emitBroadcast: {
    "platform-config.changed": createBroadcastEvent(
      PlatformConfigChangedEventSchema,
      "Emitted after a platform config revision is committed."
    )
  },
  onBroadcast: {}
});

export class Plugin extends BPService<InstanceType<typeof Config>, typeof EventSchemas> {
  static Config = Config;
  static EventSchemas = EventSchemas;
  protected readonly requireBetterPortalConfigSource = false;
  private storage!: PlatformConfigStore;
  private readonly requestConfigs = new WeakMap<BetterPortalEvent, ReturnType<PlatformConfigStore["loadConfig"]>>();
  private webhookRuntime?: { start(): void; stop(): void; drain(): Promise<void> };
  private previewExpiryTimer?: NodeJS.Timeout;
  private configChanges?: PostgresConfigChanges;
  private outboxTimer?: NodeJS.Timeout;
  private outboxDrain?: Promise<void>;
  private readonly workerId = uuidv7();
  private fileConfigRevision = 0;
  private postgresStorage?: PostgresStorage;
  private readonly selfClient: BetterportalConfigManagerClient;
  /** CP-side signing keypair + issuer/audience info. Built on first init. */
  private cpState!: CpBootstrapState;
  /** Cache of (tenantId, appId) → app.auth config + JWT verifier from synced storage. */
  private readonly authConfigCache = new Map<string, { auth: AppAuthConfig; verifier: JwtVerifier; aliases: Record<string, string>; root: { tenantId?: string; appId?: string }; cachedAt: number }>();
  private readonly authCacheTtlMs = 60 * 1000;
  private authCacheGeneration = 0;

  constructor(cfg: BSBServiceConstructor<InstanceType<typeof Config>, typeof EventSchemas>) {
    super({ ...cfg, eventSchemas: EventSchemas });
    this.selfClient = new BetterportalConfigManagerClient(this);
  }

  protected definition() {
    return {
      manifest: {
        pluginId: "org.betterportal.config-manager",
        title: "BetterPortal Config Manager",
        description: "Admin-facing BetterPortal service for discovering and managing service config surfaces.",
        cacheHints: { metadataTtlSeconds: 300 }
      }
    };
  }

  /**
   * CM uses its own storage as the source of app.auth config (it IS the CP).
   * Loads sync - async load via cached promise to keep getJwtVerifier signature simple.
   */
  protected getAppAuthConfig(tenantId: string, appId: string): AppAuthConfig | undefined {
    return this.readAuthCacheEntry(tenantId, appId)?.auth;
  }

  protected getJwtVerifier(tenantId: string, appId: string): JwtVerifier | undefined {
    return this.readAuthCacheEntry(tenantId, appId)?.verifier;
  }

  protected getServiceIdAliases(tenantId: string): Record<string, string> | undefined {
    for (const [key, entry] of this.authConfigCache) {
      if (key.startsWith(`${tenantId}::`)) return entry.aliases;
    }
    return undefined;
  }

  protected getPlatformRootAuthScope(tenantId: string, appId: string): { tenantId?: string; appId?: string } | undefined {
    return this.authConfigCache.get(`${tenantId}::${appId}`)?.root;
  }

  /**
   * Stale-while-revalidate read of the auth cache. Returns any cached entry
   * (even past its TTL) and kicks off a background refresh when stale, so an
   * expired entry never causes a transient "Auth context unavailable" 401. The
   * cache is warmed at startup and on every config change (see warmAuthCache),
   * so a missing entry means the app genuinely has no auth configured.
   */
  private readAuthCacheEntry(tenantId: string, appId: string): { auth: AppAuthConfig; verifier: JwtVerifier } | undefined {
    const key = `${tenantId}::${appId}`;
    const cached = this.authConfigCache.get(key);
    if (!cached) return undefined;
    if ((Date.now() - cached.cachedAt) >= this.authCacheTtlMs) {
      void this.refreshAuthCache(tenantId, appId);
    }
    return cached;
  }

  /**
   * Refresh manifest and verifier caches after a config-change broadcast.
   *
   * @remarks
   * Retains live verifiers while storage loads. The generation fence discards
   * superseded snapshots; entries removed from the new config disappear at swap.
   */
  private async refreshConfigCaches(obs?: Observable): Promise<void> {
    const generation = ++this.authCacheGeneration;
    this.storage.invalidate();
    const config = (this.postgresStorage ? await readCacheData(this.postgresStorage.database) : await this.storage.loadConfig());
    if (generation !== this.authCacheGeneration) return;
    hydrateManifestCache(config);
    // Keep current verifiers available until their replacement is ready.
    await this.warmAuthCache(obs, config);
  }

  private async subscribeConfigChanges(obs: Observable): Promise<void> {
    await this.selfClient.onPlatformConfigChanged(obs, eventObs => this.refreshConfigCaches(eventObs));
    if (this.postgresStorage) {
      this.configChanges = await this.postgresStorage.subscribeChanges(
        () => this.refreshConfigCaches(obs),
        error => obs.log.warn("Config change subscription failed: {message}", {
          message: error instanceof Error ? error.message : String(error)
        })
      );
    } else await this.refreshConfigCaches(obs);
  }

  /**
   * Build a complete verifier cache from persisted JWKS at startup or refresh.
   *
   * @remarks
   * An already-loaded snapshot avoids a second read during broadcast handling.
   * Replacement is synchronous; build failures preserve the previous cache and
   * allow later lazy refresh. No remote auth service is queried.
   */
  private async warmAuthCache(obs?: Observable, snapshot?: CacheData): Promise<void> {
    const generation = this.authCacheGeneration;
    try {
      const config = snapshot ?? (this.postgresStorage ? await readCacheData(this.postgresStorage.database) : await this.storage.loadConfig());
      if (generation !== this.authCacheGeneration) return;
      const next: typeof this.authConfigCache = new Map();
      let warmed = 0;
      for (const app of config.apps) {
        const auth = effectiveUserAuth(app, config.tenants.find(tenant => tenant.id === app.tenantId));
        if (!auth?.publicKeys || !Array.isArray(auth.publicKeys.keys) || auth.publicKeys.keys.length === 0) {
          continue;
        }
        next.set(`${app.tenantId}::${app.id}`, {
          auth,
          verifier: createStaticJwksVerifier({
            jwks: auth.publicKeys,
            expectedIssuer: auth.expectedIssuer,
            expectedAudience: auth.expectedAudience,
            expectedTokenType: "access"
          }),
          aliases: buildServiceIdAliases(config, app.tenantId),
          root: {
            tenantId: config.configManagement.adminTenantId,
            appId: config.configManagement.managementAppId
          },
          cachedAt: Date.now()
        });
        warmed += 1;
      }
      this.authConfigCache.clear();
      for (const [key, entry] of next) this.authConfigCache.set(key, entry);
      if (warmed > 0) obs?.log.debug("Warmed auth verifier cache for {count} app(s)", { count: warmed });
    } catch (error) {
      if (snapshot) throw error;
      // Non-fatal - getJwtVerifier falls back to lazy refresh on demand.
    }
  }

  private async refreshAuthCache(tenantId: string, appId: string): Promise<void> {
    const key = `${tenantId}::${appId}`;
    const generation = this.authCacheGeneration;
    try {
      const config = (this.postgresStorage ? await readCacheData(this.postgresStorage.database) : await this.storage.loadConfig());
      if (generation !== this.authCacheGeneration) return;
      const app = config.apps.find((a) => a.id === appId && a.tenantId === tenantId);
      const auth = app && effectiveUserAuth(app, config.tenants.find(tenant => tenant.id === tenantId));
      if (!auth) { this.authConfigCache.delete(key); return; }
      // CM cannot reach services - must use the JWKS the auth service pushed at /install.
      if (!auth.publicKeys || !Array.isArray(auth.publicKeys.keys) || auth.publicKeys.keys.length === 0) {
        this.authConfigCache.delete(key);
        return;
      }
      const verifier = createStaticJwksVerifier({
        jwks: auth.publicKeys,
        expectedIssuer: auth.expectedIssuer,
        expectedAudience: auth.expectedAudience,
        expectedTokenType: "access"
      });
      this.authConfigCache.set(key, {
        auth,
        verifier,
        aliases: buildServiceIdAliases(config, tenantId),
        root: {
          tenantId: config.configManagement.adminTenantId,
          appId: config.configManagement.managementAppId
        },
        cachedAt: Date.now()
      });
    } catch {
      // silent - next request retries
    }
  }

  private loadRequestConfig(event: BetterPortalEvent): ReturnType<PlatformConfigStore["loadConfig"]> {
    let pending = this.requestConfigs.get(event);
    if (!pending) {
      pending = this.postgresStorage
        ? this.postgresStorage.loadConfig({ readOnly: true, obs: eventObservability(event) })
        : this.storage.loadConfig();
      this.requestConfigs.set(event, pending);
      void pending.catch(() => this.requestConfigs.delete(event));
    }
    return pending;
  }

  private readonly contextConfigs = new WeakMap<BetterPortalEvent, ReturnType<typeof readRequestConfig>>();
  private loadContextConfig(event: BetterPortalEvent) {
    if (!this.postgresStorage) return this.loadRequestConfig(event);
    let pending = this.contextConfigs.get(event);
    if (!pending) {
      pending = readRequestConfig(this.postgresStorage.database, eventHeaders(event), eventObservability(event));
      this.contextConfigs.set(event, pending);
      void pending.catch(() => this.contextConfigs.delete(event));
    }
    return pending;
  }

  private async loadDirectory(event: BetterPortalEvent) {
    const span = eventObservability(event)?.startSpan("bp.directory.read");
    try {
      return this.postgresStorage ? await readDirectory(this.postgresStorage.database)
        : visibleAdminConfig(await this.loadRequestConfig(event));
    } finally { span?.end(); }
  }

  protected override async resolveRequestContext(event: BetterPortalEvent): Promise<BetterPortalResolvedRequestContext | null> {
    const config = await this.loadContextConfig(event);
    const context = resolveEmbeddedRequestContext(config, eventHeaders(event));
    if (!context) {
      return null;
    }

    const adminTenantId = config.configManagement.adminTenantId ?? "betterportal";
    if (context.tenant.id !== adminTenantId) {
      return null;
    }

    return context;
  }

  protected async describeCorsContextFailure(event: BetterPortalEvent): Promise<{ candidateHosts: string; configuredAppHosts: string } | undefined> {
    const config = await this.loadContextConfig(event);
    const details = describeEmbeddedContextResolution(config, eventHeaders(event));
    return {
      candidateHosts: details.candidates.join(","),
      configuredAppHosts: details.appHosts.map((app) => `${app.appId}:[${app.hosts.join(",")}]`).join(";")
    };
  }

  protected async onRegistered(registry: BetterPortalRegistry, _obs: Observable): Promise<void> {
    const resolvedStorage = createStorageFromConfig(this.config.storage, this.cwd);
    const cwd = this.cwd ?? ".";
    if (resolvedStorage.store instanceof PostgresStorage) {
      this.postgresStorage = resolvedStorage.store;
      await this.postgresStorage.initialize({
        configPath: resolvedStorage.legacyConfigPath,
        cpKeyPath: resolve(cwd, this.config.cpKeyStorePath ?? "./.bp-cp-state/keys.json"),
        webhookDeliveryPath: resolve(cwd, "./.bp-webhook-deliveries.json")
      });
    }
    this.storage = this.withChangeBroadcasts(resolvedStorage.store, _obs, {
      backend: resolvedStorage.backend
    });
    hydrateManifestCache(this.postgresStorage ? await readCacheData(this.postgresStorage.database) : await this.storage.loadConfig());

    // Initialize CP keypair + JWKS (P7).
    this.cpState = await cpBootstrap({
      keyStorePath: resolve(cwd, this.config.cpKeyStorePath ?? "./.bp-cp-state/keys.json"),
      postgres: this.postgresStorage,
      issuer: this.config.cpIssuer,
      audience: this.config.cpAudience ?? "betterportal-control-plane",
      host: this.config.host ?? "0.0.0.0",
      port: this.config.port ?? 80
    });
    this.registerAsAuthProvider({
      issuer: this.cpState.issuer,
      audience: this.cpState.audience,
      jwksUri: this.cpState.jwksUri,
      jwks: { keys: [this.cpState.jwk] }
    });
    _obs.log.info("CP issuer={issuer} kid={kid} cpId={cpId}; JWKS exposed at /.well-known/jwks.json", {
      issuer: this.cpState.issuer,
      kid: this.cpState.keyPair.kid,
      cpId: this.cpState.cpId
    });

    await this.subscribeConfigChanges(_obs);
    await this.selfClient.onWebhookDeliveryAvailable(_obs, async () => {
      await this.webhookRuntime?.drain();
    });

    setConfigManagerRouteContext({
      storage: this.storage,
      database: this.postgresStorage?.database,
      postgres: this.postgresStorage,
      cpState: this.cpState,
      serviceBaseUrl: this.cpState.issuer
    });

    await reconcileServiceRegistry(this.storage, this.manifest.pluginId, registry, {
      manifestVersion: "local",
      title: "BetterPortal Config Manager",
      capabilities: ["config", "view.json", "view.metadata", "view.html", "theme.bootstrap1"]
    });

    this.app.use("/config", (event) => this.populateConfigAdminContext(event));
    this.app.use("/services", (event) => this.populateServicesContext(event));
    this.app.use("/routes", (event) => this.populateRoutesContext(event));
    this.app.use("/menu", (event) => this.populateMenuContext(event));
    this.app.use("/fragments", (event) => this.populateFragmentsContext(event));
    this.app.use("/preview", (event) => this.populatePreviewContext(event));
    this.app.use("/auth", (event) => this.populateAdminAuthContext(event));
    this.app.use("/settings", (event) => this.populateSettingsContext(event));
    this.app.use("/.well-known/bp", (event) => applyWellKnownCors(event));
    registerRawManagementAccessControl(this.app, this.storage, this.cpState, this.postgresStorage?.database);

    registerAdminApiRoutes(this.app, this.storage, this.cpState, this.postgresStorage?.database);
    registerMenuEditorRoutes(this.app, this.storage, this.postgresStorage?.database);
    registerFragmentsEditorRoutes(this.app, this.storage, this.postgresStorage?.database);
    this.webhookRuntime = registerWebhookRoutes(this.app, this.storage, this.postgresStorage, this.workerId);
    registerPreviewDeploymentApi({
      app: this.app,
      storage: this.storage,
      controlPlaneUrl: this.cpState.issuer,
      postgres: this.postgresStorage,
      replayEncryptionKey: this.cpState.keyPair.privateKeyPem
    });
    registerSyncEndpoint(this.app, this.storage, {
      build: this.manifest.version,
      loadMetadataConfig: this.postgresStorage?.loadMetadataConfig.bind(this.postgresStorage),
      onManifestUpdated: (config, serviceIds, manifest) => {
        for (const serviceId of serviceIds) reconcilePreviewService(config, serviceId, manifest);
        for (const deployment of config.previewEnvironmentDeployments) {
          const selections = buildM2MConnectionModel(config, deployment.appId)
            .filter((row) => row.status === "pending" && row.candidates.length === 1)
            .map((row) => ({
              sourceServiceId: row.sourceServiceId,
              requestId: row.requestId,
              targetServiceId: row.candidates[0].targetServiceId,
              targetViewId: row.candidates[0].targetViewId
            }));
          if (selections.length > 0) {
            approveM2MConnections(config, deployment.appId, selections);
          }
        }
      }
    });

    // Setup token mint + redeem endpoints (P4)
    registerSetupEndpoints({
      app: this.app,
      storage: this.storage,
      cpState: this.cpState,
      postgres: this.postgresStorage,
      owner: this.workerId
    });

    // Bootstrap detection + endpoint (P6) - opens vanilla HTML wizard on empty DB
    await registerBootstrapEndpoint({
      app: this.app,
      storage: this.storage,
      cpState: this.cpState,
      logger: _obs,
      postgres: this.postgresStorage,
      owner: this.workerId
    });

    // Warm auth verifiers from persisted JWKS so the first authenticated request
    // after a restart never races an empty cache (#6).
    await this.warmAuthCache(_obs);
    this.webhookRuntime?.start();
    this.startOutbox(_obs);
    await this.removeExpiredPreviews();
    this.previewExpiryTimer = setInterval(() => {
      void this.removeExpiredPreviews().catch((error) => _obs.log.warn("Preview expiry cleanup failed: {msg}", {
        msg: error instanceof Error ? error.message : String(error)
      }));
    }, 5 * 60_000);
    this.previewExpiryTimer.unref();
  }

  private async removeExpiredPreviews(): Promise<void> {
    const cleanup = async () => {
      if (this.postgresStorage) {
        const { pool, entities, scope } = this.postgresStorage.database;
        const due = await pool.query(`select 1 from ${entities} where scope_id=$1 and kind='previewEnvironmentDeployments'
          and ((value->>'expiresAt')::timestamptz <= now()
            or (value->'credentialReplay'->>'expiresAt')::timestamptz <= now()) limit 1`, [scope]);
        if (!due.rows.length) { await this.postgresStorage.cleanupExpiredActions(); return; }
      }

      const config = await this.storage.loadConfig();
      let changed = deleteExpiredPreviewDeployments(config).length > 0;
      for (const deployment of config.previewEnvironmentDeployments) {
        if (deployment.credentialReplay && Date.parse(deployment.credentialReplay.expiresAt) <= Date.now()) {
          delete deployment.credentialReplay;
          changed = true;
        }
      }
      if (changed) await this.storage.saveConfig(config);
      await this.postgresStorage?.cleanupExpiredActions();
    };
    if (this.postgresStorage) await this.postgresStorage.tryRunExclusive("maintenance", cleanup);
    else await cleanup();
  }

  override async dispose(): Promise<void> {
    if (this.previewExpiryTimer) clearInterval(this.previewExpiryTimer);
    if (this.outboxTimer) clearInterval(this.outboxTimer);
    this.webhookRuntime?.stop();
    await this.configChanges?.close();
    await this.outboxDrain;
    await super.dispose();
  }

  private withChangeBroadcasts(
    store: PlatformConfigStore,
    obs: Observable,
    metadata: { backend: "file" | "postgres" }
  ): PlatformConfigStore {
    return {
      loadConfig: store.loadConfig.bind(store),
      ...(store.mutateApp ? { mutateApp: store.mutateApp.bind(store) } : {}),
      ...(store.touchServiceActivity ? { touchServiceActivity: store.touchServiceActivity.bind(store) } : {}),
      saveConfig: async (config, options) => {
        await store.saveConfig(config, metadata.backend === "file" && options?.notify !== false
          ? { ...options, notify: false }
          : options);
        if (options?.notify !== false && metadata.backend === "file") {
          await this.events.emitBroadcast("platform-config.changed", obs, {
            revision: ++this.fileConfigRevision
          });
        }
      },
      validateApiKey: store.validateApiKey.bind(store),
      getScopedConfig: store.getScopedConfig.bind(store),
      registerServicePublicKey: (serviceId, scope, tenantId, publicKeyPem, keyId, options) =>
        store.registerServicePublicKey(serviceId, scope, tenantId, publicKeyPem, keyId, options),
      invalidate: () => store.invalidate(),
      onChange: (listener) => store.onChange(listener)
    };
  }

  private startOutbox(obs: Observable): void {
    if (!this.postgresStorage) return;
    const run = async () => {
      const records = await this.postgresStorage!.claimOutbox(this.workerId);
      for (const record of records) {
        try {
          if (record.eventName === "platform-config.changed") {
            // BSB's default transport is process-local. PostgreSQL fans out the
            // durable outbox invalidation to every replica's live sync streams.
            await this.postgresStorage!.publishChange();
            await this.events.emitBroadcast("platform-config.changed", obs, {
              revision: Number(record.payload.revision)
            });
          } else if (record.eventName === "webhook.delivery.available") {
            await this.events.emitEvent("webhook.delivery.available", obs, {});
          }
          await this.postgresStorage!.completeOutbox(record.id, this.workerId);
        } catch (error) {
          await this.postgresStorage!.releaseOutbox(record.id, this.workerId);
          obs.log.warn("Config-manager outbox delivery failed: {message}", {
            message: error instanceof Error ? error.message : String(error)
          });
        }
      }
    };
    const drain = () => this.outboxDrain ??= run().finally(() => { this.outboxDrain = undefined; });
    void drain().catch((error) => obs.log.warn("Config-manager outbox drain failed: {message}", {
      message: error instanceof Error ? error.message : String(error)
    }));
    this.outboxTimer = setInterval(() => void drain().catch((error) => obs.log.warn(
      "Config-manager outbox drain failed: {message}",
      { message: error instanceof Error ? error.message : String(error) }
    )), 1_000);
    this.outboxTimer.unref();
  }

  private async populateConfigAdminContext(event: BetterPortalEvent): Promise<void> {
    const portalConfig = await this.loadDirectory(event);
    const requestContext = resolveEmbeddedRequestContext(await this.loadContextConfig(event), eventHeaders(event));

    if (requestContext) {
      const tenant = requestContext.tenant;
      const allServices = [
        ...tenant.services.filter((s) => s.enabled).map((s) => ({
          serviceId: s.serviceId ?? s.id,
          hostname: s.hostname,
          deploymentMode: s.deploymentMode,
          title: s.title,
          scope: "tenant" as const
        })),
        ...tenant.activatedPlatformServices
          .map((psId) => portalConfig.platformServices.find((ps) => ps.id === psId && ps.enabled))
          .filter((ps): ps is NonNullable<typeof ps> => ps !== null && ps !== undefined)
          .map((ps) => ({
            serviceId: ps.serviceId ?? ps.id,
            hostname: ps.hostname,
            deploymentMode: "bp-hosted" as const,
            title: ps.title,
            scope: "platform" as const
          })),
        ...portalConfig.sharedServiceActivations
          .filter((activation) => activation.enabled && activation.tenantId === tenant.id && (!activation.appId || activation.appId === requestContext.app.id))
          .map((activation) => {
            const shared = portalConfig.sharedServiceCatalog.find((service) => service.enabled && service.id === activation.sharedServiceId);
            if (!shared) return undefined;
            return {
              serviceId: shared.serviceId ?? shared.id,
              hostname: shared.baseUrl,
              deploymentMode: "bp-hosted" as const,
              title: shared.title,
              scope: "shared" as const
            };
          })
          .filter((service): service is NonNullable<typeof service> => !!service)
      ];

      const responseModel = {
        title: "Config Manager",
        tenantId: tenant.id,
        appId: requestContext.app.id,
        requestTimeoutMs: this.config.requestTimeoutMs,
        services: allServices.map((svc) => ({
          serviceId: svc.serviceId,
          bindingId: svc.serviceId,
          endpointBaseUrl: svc.hostname,
          deploymentMode: svc.deploymentMode,
          healthUrl: `${svc.hostname.replace(/\/+$/, "")}/.well-known/bp/health`,
          schemaUrl: `${svc.hostname.replace(/\/+$/, "")}/.well-known/bp/config/schema`,
          manifestUrl: `${svc.hostname.replace(/\/+$/, "")}/.well-known/bp/manifest`
        }))
      };

      (event as unknown as { __bpResponseModel: unknown }).__bpResponseModel = responseModel;
    }
  }

  private async populateServicesContext(event: BetterPortalEvent): Promise<void> {
    const config = await this.loadDirectory(event);
    const url = new URL(event.req.url ?? "", RELATIVE_URL_PARSE_BASE);
    const requestedTenantId = url.searchParams.get("tenantId") ?? undefined;
    const selectedTenantId = config.tenants.some((tenant) => tenant.id === requestedTenantId)
      ? requestedTenantId
      : config.tenants[0]?.id;
    const requestedAppId = url.searchParams.get("appId") ?? undefined;
    const selectedApp = config.apps.find((app) => app.id === requestedAppId && app.tenantId === selectedTenantId)
      ?? config.apps.find((app) => app.tenantId === selectedTenantId);
    const selectedAppId = selectedApp?.id;

    const tenantApps: Record<string, Array<{ id: string; title: string; shellServiceId?: string }>> = {};
    for (const t of config.tenants) {
      tenantApps[t.id] = config.apps
        .filter((a) => a.tenantId === t.id)
        .map((a) => ({ id: a.id, title: a.title, shellServiceId: a.shell?.serviceId }));
    }

    const manifestCache = getManifestCache();
    const configMetadata = (serviceInstanceId: string, pluginId?: string) => {
      const cached = getCachedManifestForService(config, serviceInstanceId, manifestCache)
        ?? (pluginId ? getCachedManifestForService(config, pluginId, manifestCache) : undefined);
      const configManifestKnown = Boolean(cached) || pluginId === this.manifest.pluginId;
      const hasConfigSchemas = (cached?.configSchemas?.length ?? 0) > 0;
      return {
        supportsCustomUi: false,
        customUiPath: undefined as string | undefined,
        configManifestKnown,
        hasConfigurableOptions: hasConfigSchemas
      };
    };

    const tenantSvcsRaw = config.tenants.flatMap((t) =>
      t.services.map((s) => {
        const cached = getCachedManifestForService(config, s.id, manifestCache);
        const capabilities = cached?.capabilities?.length ? cached.capabilities : (s.capabilities ?? []);
        const isShell = Boolean(cached?.shell);
        return {
          id: s.id, hostname: s.hostname, serviceId: s.serviceId, capabilities,
          title: cached?.title ?? s.title, description: s.description,
          createdAt: s.createdAt, lastSeenAt: s.lastSeenAt, lastSyncAt: s.lastSyncAt,
          syncedVersion: cached?.manifestVersion,
          enabled: s.enabled,
          scope: isShell ? "shell" as const : "tenant" as const,
          tenantId: t.id as string | undefined,
          pushBase: `/settings/service/${s.id}`,
          ...configMetadata(s.id, s.serviceId)
        };
      })
    );

    const platformSvcsRaw = config.platformServices.map((ps) => ({
      id: ps.id, hostname: ps.hostname, serviceId: ps.serviceId, capabilities: ps.capabilities ?? [],
      title: ps.title, description: ps.description,
      createdAt: ps.createdAt, lastSeenAt: undefined as string | undefined,
      enabled: ps.enabled, scope: "platform" as const, tenantId: undefined as string | undefined,
      pushBase: `/settings/platform/${ps.id}`,
      ...configMetadata(ps.id, ps.serviceId)
    }));

    const sharedSvcsRaw = config.sharedServiceActivations
      .filter((activation) => activation.enabled)
      .map((activation) => {
        const shared = config.sharedServiceCatalog.find((service) => service.id === activation.sharedServiceId && service.enabled);
        if (!shared) return undefined;
        const capabilities = shared.tags ?? [];
        return {
          id: activation.id,
          hostname: shared.baseUrl,
          serviceId: shared.serviceId ?? shared.id,
          capabilities,
          title: shared.title,
          description: shared.description,
          createdAt: activation.activatedAt,
          lastSeenAt: undefined as string | undefined,
          enabled: activation.enabled,
          scope: "shared" as const,
          tenantId: activation.tenantId as string | undefined,
          pushBase: `/settings/shared/${activation.id}`,
          ...configMetadata(activation.id, shared.id)
        };
      })
      .filter((service): service is NonNullable<typeof service> => !!service);

    const allServices = [...tenantSvcsRaw, ...sharedSvcsRaw, ...platformSvcsRaw];
    (event as unknown as { __bpResponseModel: unknown }).__bpResponseModel = {
      title: "Service Registry",
      services: allServices,
      tenants: config.tenants.map((t) => ({ id: t.id, title: t.title })),
      selectedTenantId,
      selectedAppId,
      m2mConnections: selectedAppId ? buildM2MConnectionModel(config, selectedAppId, manifestCache) : [],
      sharedServiceCatalog: config.sharedServiceCatalog.map((service) => ({
        ...service,
        installed: typeof service.apiKeyHash === "string" && service.apiKeyHash.length > 0
      })),
      sharedServiceActivations: config.sharedServiceActivations,
      apps: config.apps.map((a) => ({ id: a.id, tenantId: a.tenantId, title: a.title })),
      tenantApps,
      adminApiBase: "/.well-known/bp/admin",
      serviceBaseUrl: this.cpState.issuer
    };
  }

  private async loadEditorPage(event: BetterPortalEvent, chooseFirst = false, includeManifests = false) {
    if (this.postgresStorage) {
      const appId = new URL(event.req.url, RELATIVE_URL_PARSE_BASE).searchParams.get("appId") ?? undefined;
      const span = eventObservability(event)?.startSpan("bp.app.read");
      try { return await readAppPage(this.postgresStorage.database, appId, chooseFirst, includeManifests); }
      finally { span?.end(); }
    }
    const config = visibleAdminConfig(await this.loadRequestConfig(event));
    return { ...config, appChoices: config.apps };
  }

  private async populateRoutesContext(event: BetterPortalEvent): Promise<void> {
    const config = await this.loadEditorPage(event, false, true);
    const url = new URL(event.req.url ?? "", RELATIVE_URL_PARSE_BASE);
    const selectedAppId = url.searchParams.get("appId") ?? undefined;
    const openApiServiceId = url.searchParams.get("apiServiceId") ?? undefined;
    const selectedApp = selectedAppId ? config.apps.find((a) => a.id === selectedAppId) : undefined;
    const selectedTenant = selectedApp ? config.tenants.find((t) => t.id === selectedApp.tenantId) : undefined;

    const cache = getManifestCache();
    const serviceDetails = (serviceInstanceId: string, title: string, serviceId: string) => {
      const manifest = getCachedManifestForService(config, serviceInstanceId, cache);
      return {
        title: manifest?.title ?? title,
        serviceId: getServicePluginId(config, serviceInstanceId) ?? serviceId,
        manifestLoaded: Boolean(manifest),
        views: manifest
          ? Object.values(manifest.viewIndex).flatMap((view) =>
              view.operations.map((operation) => ({
                viewId: view.viewId,
                operationId: operation.operationId,
                title: operation.title,
                description: operation.description,
                path: view.path,
                pathVariants: view.pathVariants,
                paramsSchema: view.paramsSchema,
                method: operation.method,
                renderable: isPageOperation(operation),
                dependencies: operation.dependencies
              }))
            )
          : []
      };
    };

    const availableServices = selectedTenant
      ? [
          ...selectedTenant.services.filter((s) => s.enabled).map((s) => ({
            id: s.id,
            hostname: s.hostname,
            ...serviceDetails(s.id, s.title ?? s.serviceId ?? s.hostname, s.serviceId ?? s.id)
          })),
          ...selectedTenant.activatedPlatformServices
            .map((psId) => config.platformServices.find((ps) => ps.id === psId && ps.enabled))
            .filter((ps): ps is NonNullable<typeof ps> => !!ps)
            .map((ps) => ({
              id: ps.id,
              hostname: ps.hostname,
              ...serviceDetails(ps.id, `${ps.title} (platform)`, ps.serviceId ?? ps.id)
            })),
          ...config.sharedServiceActivations
            .filter((activation) =>
              activation.enabled
              && activation.tenantId === selectedTenant.id
              && (!activation.appId || activation.appId === selectedApp?.id)
            )
            .map((activation) => {
              const shared = config.sharedServiceCatalog.find((service) => service.id === activation.sharedServiceId && service.enabled);
              if (!shared) return undefined;
              return {
                id: activation.id,
                hostname: shared.baseUrl,
                ...serviceDetails(activation.id, `${shared.title} (shared)`, shared.serviceId ?? shared.id)
              };
            })
            .filter((service): service is NonNullable<typeof service> => !!service)
        ]
      : [];

    const routeModel = (selectedApp?.routes ?? []).map((r) => {
      const view = getCachedManifestForService(config, r.serviceId, cache)?.viewIndex[r.viewId];
      const operations = view?.operations.filter((operation) => r.operations.includes(operation.operationId)) ?? [];
      const renderable = operations.some((operation) => isPageOperation(operation)) || (!view && r.kind !== "api");
      return {
        id: r.id,
        kind: isApiRoute(r, renderable) ? "api" : "page",
        path: r.path,
        serviceId: r.serviceId,
        viewId: r.viewId,
        targetPath: r.targetPath ?? view?.path,
        servicePathVariant: r.servicePathVariant,
        fixedParams: r.fixedParams ?? {},
        operations: r.operations,
        methods: operations.map((operation) => operation.method),
        query: r.query,
        title: r.title,
        renderable,
        enabled: r.enabled
      };
    });

    const dependencyIssues = (selectedApp ? analyzeOperationDependencies(config, selectedApp) : []).map((issue) => {
      const possibleRoutes = issue.disabledRouteIds.flatMap((routeId) => {
        const route = routeModel.find((candidate) => candidate.id === routeId);
        return route ? [{ id: route.id, path: route.path, serviceId: route.serviceId }] : [];
      });
      return {
        message: `${issue.sourceMethod} ${issue.sourceOperationId} requires exactly one ${issue.targetMethod} ${issue.targetServiceId ? `${issue.targetServiceId}:` : ""}${issue.targetOperationId}; found ${issue.enabledRouteIds.length}, possible ${possibleRoutes.length}.`,
        found: issue.enabledRouteIds.length,
        possibleRoutes
      };
    });

    (event as unknown as { __bpResponseModel: unknown }).__bpResponseModel = {
      title: "Route Designer",
      apps: config.appChoices.map((a) => ({ id: a.id, title: a.title, tenantId: a.tenantId })),
      selectedAppId,
      openApiServiceId,
      routes: routeModel,
      availableServices,
      dependencyIssues,
      adminApiBase: "/.well-known/bp/admin",
      serviceBaseUrl: this.cpState.issuer
    };
  }

  private async populateMenuContext(event: BetterPortalEvent): Promise<void> {
    const config = await this.loadEditorPage(event);
    const url = new URL(event.req.url ?? "", RELATIVE_URL_PARSE_BASE);
    const selectedAppId = url.searchParams.get("appId") ?? undefined;
    const selectedApp = selectedAppId ? config.apps.find((a) => a.id === selectedAppId) : undefined;

    (event as unknown as { __bpResponseModel: unknown }).__bpResponseModel = {
      title: "Menu Designer",
      apps: config.appChoices.map((a) => ({ id: a.id, title: a.title, tenantId: a.tenantId })),
      selectedAppId,
      menu: (selectedApp?.menu ?? []).map((m) => ({
        id: m.id, type: m.type, title: m.title,
        routeId: m.routeId, href: m.href, enabled: m.enabled !== false
      })),
      routes: (selectedApp?.routes ?? [])
        .filter((r) => {
          const view = getManifestCache().get(r.serviceId)?.viewIndex[r.viewId];
          const renderable = view?.operations.some((operation) =>
            r.operations.includes(operation.operationId) && isPageOperation(operation)
          );
          return r.enabled && !isApiRoute(r, renderable);
        })
        .map((r) => ({
          id: r.id, path: r.path, title: r.title ?? r.path
        })),
      adminApiBase: "/.well-known/bp/admin",
      serviceBaseUrl: this.cpState.issuer
    };
  }

  private async populateFragmentsContext(event: BetterPortalEvent): Promise<void> {
    const config = await this.loadEditorPage(event);
    const url = new URL(event.req.url ?? "", RELATIVE_URL_PARSE_BASE);
    const selectedAppId = url.searchParams.get("appId") ?? undefined;

    (event as unknown as { __bpResponseModel: unknown }).__bpResponseModel = {
      title: "Fragments",
      apps: config.appChoices.map((a) => ({ id: a.id, title: a.title, tenantId: a.tenantId })),
      selectedAppId,
      adminApiBase: "/.well-known/bp/admin",
      serviceBaseUrl: this.cpState.issuer
    };
  }

  private async populatePreviewContext(event: BetterPortalEvent): Promise<void> {
    const config = await this.loadDirectory(event);
    const services: Array<{
      serviceId: string;
      endpointBaseUrl: string;
      views: Array<{
        viewId: string; title: string; path: string;
        renderers: string[]; components: string[];
        hasFragments: boolean;
        demoScenarios: Array<{ id: string; title: string }>;
      }>;
    }> = [];

    const allServiceHostnames = [
      ...config.tenants.flatMap((t) => t.services.filter((s) => s.enabled).map((s) => ({
        serviceId: s.serviceId ?? s.id, hostname: s.hostname
      }))),
      ...config.platformServices.filter((ps) => ps.enabled).map((ps) => ({
        serviceId: ps.serviceId ?? ps.id, hostname: ps.hostname
      }))
    ];

    const seen = new Set<string>();
    for (const svc of allServiceHostnames) {
      if (seen.has(svc.hostname)) continue;
      seen.add(svc.hostname);
      services.push({
        serviceId: svc.serviceId,
        endpointBaseUrl: svc.hostname,
        views: []
      });
    }

    (event as unknown as { __bpResponseModel: unknown }).__bpResponseModel = {
      title: "Component Preview",
      services
    };
  }

  private async populateAdminAuthContext(event: BetterPortalEvent): Promise<void> {
    const config = await this.loadEditorPage(event, true);
    const url = new URL(event.req.url ?? "", RELATIVE_URL_PARSE_BASE);
    const selectedAppId = url.searchParams.get("appId") ?? undefined;
    const selectedApp = selectedAppId
      ? config.apps.find((a) => a.id === selectedAppId)
      : config.apps[0];
    const selectedTenantId = selectedApp?.tenantId;

    // Build service metadata, then apply the validator's app-scoped availability rules.
    const allServices = [
      ...config.tenants.flatMap((t) => t.services.filter((s) => s.enabled).map((s) => ({
        id: s.id,
        serviceId: s.serviceId ?? s.id,
        hostname: s.hostname,
        title: s.title ?? s.serviceId ?? s.id
      }))),
      ...config.platformServices.filter((ps) => ps.enabled).map((ps) => ({
        id: ps.id,
        serviceId: ps.serviceId ?? ps.id,
        hostname: ps.hostname,
        title: ps.title
      })),
      ...config.sharedServiceActivations
        .filter((activation) => activation.enabled && (!selectedTenantId || activation.tenantId === selectedTenantId))
        .map((activation) => {
          const shared = config.sharedServiceCatalog.find((service) => service.id === activation.sharedServiceId && service.enabled);
          if (!shared) return undefined;
          return {
            id: activation.id,
            serviceId: shared.serviceId ?? shared.id,
            hostname: shared.baseUrl,
            title: shared.title
          };
        })
        .filter((service): service is NonNullable<typeof service> => !!service)
    ];

    // De-dupe by service instance id.
    const availableServiceIds = selectedApp
      ? getAvailableServiceInstanceIdsForApp(config, selectedApp)
      : new Set<string>();
    const servicesById = new Map<string, { id: string; serviceId: string; hostname: string; title: string }>();
    for (const svc of allServices) {
      if (availableServiceIds.has(svc.id) && !servicesById.has(svc.id)) servicesById.set(svc.id, svc);
    }

    // Pull per-view permissions from the manifest cache (populated when services poll).
    const cache = getManifestCache();
    const servicePermissions = Array.from(servicesById.values()).map((svc) => {
      const cachedManifest = getCachedManifestForService(config, svc.id, cache);
      const views = cachedManifest
        ? Object.values(cachedManifest.viewIndex).map((view) => ({
            viewId: view.viewId,
            path: view.path,
            operations: view.operations.map((operation) => ({
              operationId: operation.operationId,
              method: operation.method,
              ...(operation.role ? { role: operation.role } : {}),
              requiredPermissions: effectiveRouteAuth(operation.auth ?? { required: operation.authRequired, permissions: operation.permissions }, svc.id, view.viewId, operation.method).permissions
            }))
          }))
        : [];
      return {
        serviceId: svc.id,
        title: svc.title,
        hostname: svc.hostname,
        manifestVersion: cachedManifest?.manifestVersion,
        views
      };
    });

    const tenant = config.tenants.find(candidate => candidate.id === selectedTenantId);
    const auth = selectedApp && effectiveUserAuth(selectedApp, tenant);
    const authConfigured = Boolean(auth?.serviceId && auth.expectedIssuer && auth.expectedAudience && auth.jwksUri);
    const derivedPermissionGrants = selectedApp && auth
      ? deriveRolePermissions(
          auth,
          selectedApp.routes,
          (serviceId) => getCachedManifestForService(config, serviceId, cache)
        ).derived
      : [];
    const authService = auth?.serviceId ? servicesById.get(auth.serviceId) : undefined;
    const authManifest = authService ? getCachedManifestForService(config, authService.id, cache) : undefined;
    const roleAuthority = resolveRoleAuthority(authManifest?.capabilities ?? [], auth?.roleAuthority);
    const roleSyncUrl = selectedApp && selectedTenantId && authService
      ? resolveRoleSyncUrl(authService.hostname, authManifest, roleAuthority, selectedTenantId, selectedApp.id)
      : undefined;
    const externalRoleSync = roleAuthority === "provider" && authService && roleSyncUrl
      ? {
          serviceTitle: authService.title,
          fragmentUrl: roleSyncUrl
        }
      : undefined;
    const managedRoleSync = roleAuthority === "betterportal" && authService && roleSyncUrl
      ? {
          serviceTitle: authService.title,
          syncUrl: roleSyncUrl
        }
      : undefined;

    (event as unknown as { __bpResponseModel: unknown }).__bpResponseModel = {
      title: "Permission Manager",
      apps: config.appChoices.map((a) => ({ id: a.id, tenantId: a.tenantId, title: a.title })),
      selectedAppId: selectedApp?.id,
      selectedTenantId,
      authConfigured,
      servicePermissions,
      currentRoles: auth?.roles ?? [],
      defaultRoleEnabled: !!selectedApp && resolveDefaultUserRoleEnabled(selectedApp, tenant),
      legacyDefaultRole: !!selectedApp && hasLegacyDefaultRole(selectedApp),
      derivedPermissionGrants,
      ...(externalRoleSync ? { externalRoleSync } : {}),
      ...(managedRoleSync ? { managedRoleSync } : {}),
      adminApiBase: "/.well-known/bp/admin",
      serviceBaseUrl: this.cpState.issuer
    };
  }

  private async populateSettingsContext(event: BetterPortalEvent): Promise<void> {
    const config = await this.loadDirectory(event);
    const url = new URL(event.req.url ?? "", RELATIVE_URL_PARSE_BASE);
    const requestContext = resolveEmbeddedRequestContext(await this.loadContextConfig(event), eventHeaders(event));
    const requestedAppId = url.searchParams.get("appId") ?? undefined;
    const app = requestContext?.app
      ?? (requestedAppId ? config.apps.find((candidate) => candidate.id === requestedAppId) : undefined)
      ?? config.apps[0];
    if (!app) return;

    const tenant = requestContext?.tenant
      ?? config.tenants.find((candidate) => candidate.id === app.tenantId);
    if (!tenant) return;

    const activeSharedServiceIds = new Set(
      config.sharedServiceActivations
        .filter((activation) =>
          activation.enabled
          && activation.tenantId === tenant.id
          && (!activation.appId || activation.appId === app.id)
        )
        .map((activation) => activation.sharedServiceId)
    );

    (event as unknown as { __bpResponseModel: unknown }).__bpResponseModel = {
      title: "App Settings",
      tenant: { id: tenant.id, title: tenant.title },
      app: { id: app.id, tenantId: app.tenantId, title: app.title, hostnames: app.hostnames },
      idsVisible: true,
      managementDiscoveryUrl: "/.well-known/bp/management",
      automationCatalogUrl: `/.well-known/bp/automation/catalog?appId=${encodeURIComponent(app.id)}`,
      endpoints: {
        current: "/.well-known/bp/manage/current",
        services: "/.well-known/bp/manage/services",
        activateService: "/.well-known/bp/manage/services/activate",
        routes: "/.well-known/bp/manage/routes",
        fragments: "/.well-known/bp/manage/fragments",
        theme: "/.well-known/bp/manage/theme",
        webhooks: "/.well-known/bp/manage/webhooks/targets",
        webhookEvents: "/.well-known/bp/manage/webhooks/events"
      },
      sharedServices: config.sharedServiceCatalog.map((service) => ({
        id: service.id,
        serviceId: service.serviceId,
        title: service.title,
        description: service.description,
        baseUrl: service.baseUrl,
        category: service.category,
        tags: service.tags,
        enabled: service.enabled,
        active: activeSharedServiceIds.has(service.id)
      })),
      routeCount: app.routes.length,
      fragmentCount: app.fragments.length
    };
  }
}

export { Config, EventSchemas };
