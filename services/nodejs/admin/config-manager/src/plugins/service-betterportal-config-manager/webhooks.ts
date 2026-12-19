import { randomBytes } from "node:crypto";
import {
  allowedWebhookUrl,
  jsonResponse,
  readBoundedJsonBody,
  DEFAULT_USER_ROLE_ID,
  resolveDefaultUserRoleEnabled,
  servicePermissions,
  signServiceConfigTicket,
  uuidv7,
  type BetterPortalConfig,
  type BetterPortalEvent,
  type BetterPortalH3App,
  type JsonValue,
  type PlatformConfigStore,
  type WebhookTarget
} from "@betterportal/framework";
import type { CpBootstrapState } from "./cpBootstrap.js";
import { webhookPrincipal } from "./accessControl.js";
import { effectiveUserAuth } from "./defaultRole.js";
import { getAvailableServiceInstanceIdsForApp } from "./storage/core.js";
import { getCachedManifestForService } from "./syncApi.js";

const ADMIN = "/.well-known/bp/admin/webhooks";
const MANAGE = "/.well-known/bp/manage/webhooks";
const respond = (data: unknown, status = 200) => jsonResponse(data as JsonValue, status);
const deny = (error: string, status = 400) => respond({ error }, status);
const redact = ({ secret: _secret, ...target }: WebhookTarget) => target;

async function readJson(event: BetterPortalEvent): Promise<Record<string, unknown> | Response> {
  const body = await readBoundedJsonBody(event.req, 64 * 1024);
  if (body instanceof Response) return body;
  return body && typeof body === "object" && !Array.isArray(body)
    ? body as Record<string, unknown> : deny("Expected a JSON object");
}

function changeState(target: WebhookTarget, enabled: boolean, reason = "manual") {
  target.enabled = enabled;
  target.revision = uuidv7();
  if (enabled) delete target.disabledReason;
  else target.disabledReason = reason;
}

export function disableWebhookTargets(config: BetterPortalConfig, tenantId: string, appId?: string) {
  for (const target of config.webhooks.targets) {
    if (target.tenantId !== tenantId || (appId && (!target.ownerId || target.appId !== appId))) continue;
    changeState(target, false, appId ? "app_disabled" : "tenant_disabled");
  }
}

export function disableUnboundSubscriptions(config: BetterPortalConfig, app: BetterPortalConfig["apps"][number]) {
  for (const target of config.webhooks.targets) {
    if (target.enabled && target.appId === app.id && target.ownerId && target.ownerAuthServiceId !== app.auth?.serviceId) {
      changeState(target, false, "auth_changed");
    }
  }
}

function publisher(config: BetterPortalConfig, tenantId: string, serviceId: string, appId?: string) {
  if (!getAvailableServiceInstanceIdsForApp(config, { tenantId, id: appId ?? "" }).has(serviceId)) return;
  const manifest = getCachedManifestForService(config, serviceId);
  if (!manifest?.webhooks.length) return;
  const activation = config.sharedServiceActivations.find(entry => entry.id === serviceId);
  const service = config.tenants.find(tenant => tenant.id === tenantId)?.services.find(entry => entry.id === serviceId)
    ?? config.platformServices.find(entry => entry.id === serviceId);
  const shared = config.sharedServiceCatalog.find(entry => entry.id === activation?.sharedServiceId);
  return {
    serviceId, title: manifest.title ?? serviceId, origin: service?.hostname ?? shared?.baseUrl,
    webhooks: manifest.webhooks, permissions: manifest.permissions ?? []
  };
}

/** Registry only. No payload, attempt, transport or test request passes through this process. */
export function registerWebhookRoutes(app: BetterPortalH3App, store: PlatformConfigStore, cpState: CpBootstrapState): void {
  app.post(ADMIN + "/targets/:targetId/ticket", async event => {
    const actor = webhookPrincipal(event);
    if (!actor?.admin) return deny("Global administrator required", 403);
    const input = await readJson(event);
    if (input instanceof Response) return input;
    if (input.action !== "webhook.read" && input.action !== "webhook.test") return deny("Invalid ticket action");
    const config = await store.loadConfig({ readOnly: true });
    const target = config.webhooks.targets.find(item => item.id === event.context.params?.targetId);
    if (!target) return deny("Webhook target not found", 404);
    const service = publisher(config, target.tenantId, target.serviceId, target.appId);
    if (!service?.origin) return deny("Publisher unavailable", 404);
    if (input.action === "webhook.test" && !target.enabled) return deny("Target disabled", 403);
    const ticket = signServiceConfigTicket({
      privateKeyPem: cpState.keyPair.privateKeyPem, kid: cpState.keyPair.kid, issuer: cpState.issuer,
      tenantId: target.tenantId, serviceId: target.serviceId, subject: actor.sub,
      bindingId: target.id, actions: [input.action], expiresInSeconds: 60
    });
    return respond({ ticket, origin: service.origin });
  });

  app.patch(ADMIN + "/settings", async event => {
    if (!webhookPrincipal(event)?.admin) return deny("Global administrator required", 403);
    const input = await readJson(event);
    if (input instanceof Response) return input;
    if (typeof input.enabled !== "boolean" || (input.appId !== undefined && !input.appId)) return deny("Invalid webhook settings");
    const config = await store.loadConfig();
    const tenant = config.tenants.find(item => item.id === input.tenantId);
    if (!tenant) return deny("Tenant unavailable", 404);
    const current = config.apps.find(item => item.id === input.appId && item.tenantId === tenant.id);
    if (input.appId !== undefined && !current) return deny("App unavailable", 404);
    if (current) current.userWebhooksEnabled = input.enabled;
    else tenant.webhooksEnabled = input.enabled;
    if (!input.enabled) disableWebhookTargets(config, tenant.id, current?.id);
    await store.saveConfig(config);
    return respond({ enabled: input.enabled });
  });

  app.get(ADMIN + "/settings", async event => {
    if (!webhookPrincipal(event)?.admin) return deny("Global administrator required", 403);
    const config = await store.loadConfig({ readOnly: true });
    return respond(config.tenants.filter(tenant => tenant.active).map(tenant => ({
      id: tenant.id, title: tenant.title, enabled: tenant.webhooksEnabled !== false,
      apps: config.apps.filter(item => item.tenantId === tenant.id)
        .map(item => ({ id: item.id, title: item.title, enabled: item.userWebhooksEnabled !== false }))
    })));
  });

  for (const base of [ADMIN, MANAGE]) {
    const handle = async (event: BetterPortalEvent, action: "events" | "list" | "create" | "edit" | "delete") => {
      const actor = webhookPrincipal(event);
      if (!actor || actor.admin !== (base === ADMIN)) return deny("Authorization required", 401);
      const query = event.url.searchParams;
      const body = action === "create" || action === "edit" ? await readJson(event) : {};
      if (body instanceof Response) return body;
      const config = await store.loadConfig({ readOnly: action === "events" || action === "list" });
      if (!actor.admin && !config.apps.some(item => item.id === actor.appId && item.tenantId === actor.tenantId
        && item.auth?.serviceId === actor.authServiceId)) return deny("App authentication unavailable", 404);
      const targets = config.webhooks.targets;
      const existing = action === "edit" || action === "delete"
        ? targets.find(item => item.id === event.context.params?.targetId) : undefined;
      if ((action === "edit" || action === "delete") && !existing) return deny("Webhook target not found", 404);
      const tenantId = actor.admin ? existing?.tenantId ?? body.tenantId ?? query.get("tenantId") : actor.tenantId;
      const appId = actor.admin ? (existing ? existing.appId : body.appId ?? query.get("appId") ?? undefined) : actor.appId;
      const serviceId = actor.admin ? existing?.serviceId ?? body.serviceId ?? query.get("serviceId") : query.get("serviceId");
      if (!actor.admin && !serviceId) return deny("serviceId is required");
      const visible = (item: WebhookTarget) => actor.admin
        ? (!tenantId || item.tenantId === tenantId) && (!appId || item.appId === appId) && (!serviceId || item.serviceId === serviceId)
        : item.tenantId === tenantId && item.appId === appId && item.ownerId === actor.sub && item.ownerAuthServiceId === actor.authServiceId && item.serviceId === serviceId;
      if (existing && !visible(existing)) return deny("Webhook target not found", 404);
      if (action === "list") return respond(targets.filter(visible).map(redact));
      if (action === "delete") {
        config.webhooks.targets = targets.filter(item => item !== existing);
        await store.saveConfig(config);
        return respond({ ok: true });
      }
      if (existing && typeof body.enabled === "boolean" && !body.enabled && Object.keys(body).length === 1) {
        changeState(existing, false);
        await store.saveConfig(config);
        return respond(redact(existing));
      }
      const tenant = config.tenants.find(item => item.id === tenantId && item.active);
      const current = config.apps.find(item => item.id === appId && item.tenantId === tenantId);
      if (!tenant || (appId !== undefined && !current)) return deny("Webhook scope unavailable", 404);
      const user = !actor.admin || !!existing?.ownerId;
      const granted = actor.admin || !current || typeof serviceId !== "string" ? []
        : servicePermissions({ auth: effectiveUserAuth(current, tenant) },
          resolveDefaultUserRoleEnabled(current, tenant) ? [...actor.roles, DEFAULT_USER_ROLE_ID] : actor.roles, [serviceId]);
      if (action === "events") {
        const ids = getAvailableServiceInstanceIdsForApp(config, { tenantId: tenant.id, id: current?.id ?? "" });
        return respond([...ids].flatMap(id => {
          if (serviceId && id !== serviceId) return [];
          const info = publisher(config, tenant.id, id, current?.id);
          if (!info) return [];
          if (actor.admin) return [info];
          if (!granted.includes("webhook")) return [];
          return [{ serviceId: id, title: info.title, webhooks: info.webhooks.filter(hook =>
            hook.permissions?.every(key => granted.includes(key)) ?? true) }];
        }));
      }
      if (existing?.ownerId && existing.ownerAuthServiceId !== current?.auth?.serviceId) {
        return deny("The subscription belongs to a previous auth service. Register a new target.", 409);
      }
      if (existing?.ownerId && actor.admin) return deny("Only the owner can edit or re-enable a user subscription", 403);
      if (tenant.webhooksEnabled === false || (user && current?.userWebhooksEnabled === false)) {
        return deny("Webhooks disabled by policy", 403);
      }
      if (typeof serviceId !== "string" || (body.serviceId !== undefined && serviceId !== body.serviceId)) return deny("Invalid serviceId");
      if (existing && ["tenantId", "appId", "ownerId", "eventId", "serviceId"].some(key => key in body)) {
        return deny("Webhook scope and event cannot change");
      }
      const info = publisher(config, tenant.id, serviceId, current?.id);
      const hook = info?.webhooks.find(item => item.id === (existing?.eventId ?? body.eventId));
      if (!info || !hook) return deny("Webhook event unavailable", 404);
      const url = body.url === undefined ? existing?.url : body.url;
      if (typeof url !== "string" || !allowedWebhookUrl(url)) return deny("Webhook destination must be a public HTTPS endpoint");
      if (body.enabled !== undefined && typeof body.enabled !== "boolean") return deny("Invalid enabled flag");
      const available = new Set(["webhook", ...info.permissions.map(entry => entry.id)]);
      const requested = body.permissions === undefined ? existing?.permissions ?? (actor.admin ? undefined : granted) : body.permissions;
      if (!Array.isArray(requested) || !requested.every(key => typeof key === "string" && available.has(key))) {
        return deny("Expected permissions from this service");
      }
      if (!actor.admin && (!granted.includes("webhook") || requested.some(key => !granted.includes(key)))) {
        return deny("Insufficient webhook permissions", 403);
      }
      if (hook.permissions?.some(key => !requested.includes(key))) return deny("Missing event permission", 403);
      const value: WebhookTarget = existing ?? {
        id: uuidv7(), tenantId: tenant.id, ...(current ? { appId: current.id } : {}),
        ...(actor.admin ? {} : { ownerId: actor.sub, ownerAuthServiceId: actor.authServiceId }),
        serviceId, eventId: hook.id, url, enabled: true, createdAt: new Date().toISOString(),
        secret: randomBytes(32).toString("hex"), maxAttempts: 10
      };
      value.url = url;
      value.permissions = [...new Set<string>(requested)];
      if (typeof body.enabled === "boolean" && body.enabled !== value.enabled) changeState(value, body.enabled);
      else value.revision = uuidv7();
      if (!existing) targets.push(value);
      await store.saveConfig(config);
      return existing ? respond(redact(value)) : respond(value, 201);
    };
    app.get(base + "/events", event => handle(event, "events"));
    app.get(base + "/targets", event => handle(event, "list"));
    app.post(base + "/targets", event => handle(event, "create"));
    app.patch(base + "/targets/:targetId", event => handle(event, "edit"));
    app.delete(base + "/targets/:targetId", event => handle(event, "delete"));
  }
}
