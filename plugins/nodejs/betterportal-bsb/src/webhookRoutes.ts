import {
  jsonResponse, readBoundedJsonBody, verifyServiceConfigTicket, servicePermissions,
  type BetterPortalEvent, type BetterPortalH3App, type JsonValue, type JwtVerifier,
  type ScopedServiceConfig, type ServiceWebhooks, type WebhookTarget
} from "@betterportal/framework";

export interface WebhookHost {
  runtime: ServiceWebhooks;
  config(): ScopedServiceConfig | undefined;
  authority(): { cpUrl?: string; cpJwksUri?: string };
  origin(): string | undefined;
  target(id: string): WebhookTarget | undefined;
  verifier(tenant: string, app: string): JwtVerifier | undefined;
  fresh(): boolean;
  allowed(tenant: string, app: string): Promise<boolean>;
}

const base = "/.well-known/bp/webhooks";
const deny = (status: number, error: string) => jsonResponse({ error }, status);

/** Management tickets never carry a platform administrator's access token to a publisher. */
export function registerServiceWebhooks(app: BetterPortalH3App, host: WebhookHost) {
  async function handle(event: BetterPortalEvent, operation: "events" | "targets" | "status" | "deliveries" | "test") {
    event.res.headers.set("Cache-Control", "no-store");
    const config = host.config();
    const query = event.url.searchParams;
    const targetId = event.context.params?.targetId;
    const diagnostics = operation !== "events" && operation !== "targets";
    const target = diagnostics && targetId ? host.target(targetId) : undefined;
    const ticket = event.req.headers.get("x-bp-webhook-ticket");
    if (ticket) {
      if (!target || !diagnostics) return deny(404, "Webhook unavailable");
      const { cpUrl, cpJwksUri } = host.authority();
      if (!cpUrl || !cpJwksUri) return deny(403, "Management unavailable");
      const claims = await verifyServiceConfigTicket(ticket, {
        issuer: cpUrl, jwksUri: cpJwksUri, serviceId: target.serviceId
      }).catch(() => undefined);
      if (!claims || claims.tenantId !== target.tenantId || claims.bindingId !== target.id
        || !claims.actions.includes(operation === "test" ? "webhook.test" : "webhook.read")) {
        return deny(403, "Invalid webhook ticket");
      }
    } else {
      const appId = query.get("appId") ?? event.req.headers.get("x-bp-app-id");
      const current = config?.apps.find(item => item.id === appId);
      const tenant = config?.tenants.find(item => item.id === current?.tenantId && item.active);
      if (!current?.auth?.serviceId || !tenant) return deny(404, "App authentication unavailable");
      const tenantId = tenant.id;
      const candidates = tenant.services.filter(item => item.enabled !== false && (
        item.id === config?.serviceIdentity?.id || (config?.serviceIdentity?.id && item.sharedServiceId === config.serviceIdentity.id)
      )).map(item => item.id);
      const serviceId = query.get("serviceId") ?? (candidates.length === 1 ? candidates[0] : undefined);
      if (!serviceId || !candidates.includes(serviceId)) return deny(404, "Publisher unavailable");
      const authorization = event.req.headers.get("authorization");
      if (!authorization?.startsWith("Bearer ") || event.req.headers.has("x-bp-service-authorization")) {
        return deny(401, "User authorization required");
      }
      const user = await host.verifier(tenantId, current.id)?.verify(authorization.slice(7), {
        tenantId, appId: current.id
      }).catch(() => undefined);
      if (!user?.sub || user.tokenType !== "access" || user.appId !== current.id || user.tenantId !== tenantId) {
        return deny(401, "Invalid user authorization");
      }
      if (!await host.allowed(tenantId, current.id)) return deny(403, "App unavailable");
      if (!diagnostics) {
        const origin = host.origin();
        if (!origin) return deny(503, "Registration store unavailable");
        const path = operation + (targetId ? "/" + encodeURIComponent(targetId) : "");
        const url = new URL(origin + "/.well-known/bp/manage/webhooks/" + path);
        url.searchParams.set("appId", current.id);
        url.searchParams.set("serviceId", serviceId);
        const method = event.req.method;
        const body = method === "POST" || method === "PATCH" ? await readBoundedJsonBody(event.req, 64 * 1024) : undefined;
        if (body instanceof Response) return body;
        const response = await fetch(url, {
          method, headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(10_000)
        }).catch(() => undefined);
        if (!response) return deny(503, "Registration store unavailable");
        return new Response(response.body, {
          status: response.status, headers: { "content-type": "application/json", "cache-control": "no-store" }
        });
      }
      if (!target || target.ownerId !== user.sub || target.serviceId !== serviceId
        || (target.ownerAuthServiceId && target.ownerAuthServiceId !== current.auth.serviceId)
        || target.appId !== current.id || target.tenantId !== tenantId) return deny(404, "Webhook unavailable");
      if (!servicePermissions(current, user.roles, [serviceId]).includes("webhook")) {
        return deny(403, "Webhook permission required");
      }
    }

    if (!target) return deny(404, "Webhook unavailable");
    if (!host.fresh()) return deny(503, "Webhook settings unavailable");
    const { delivery } = host.runtime;
    if (operation === "status") {
      const result = await delivery.status(target.id);
      if (!result || typeof result !== "object" || Array.isArray(result)) return deny(503, "Delivery status unavailable");
      return jsonResponse({ ...result, enabled: target.enabled, disabledReason: target.disabledReason ?? null });
    }
    if (operation === "deliveries") return jsonResponse(await delivery.history(target.id, Number(query.get("limit") ?? 50)));
    try {
      const access = await host.runtime.subscriber(target, target);
      const current = host.target(target.id);
      if (!access || !host.fresh() || !current || current.revision !== target.revision) {
        return deny(403, "Webhook disabled or unauthorized");
      }
    } catch { return deny(503, "Authorization unavailable"); }
    const result = await delivery.test(target);
    return jsonResponse(result as unknown as JsonValue, result.ok ? 202 : 502);
  }

  app.get(base + "/events", event => handle(event, "events"));
  app.get(base + "/targets", event => handle(event, "targets"));
  app.post(base + "/targets", event => handle(event, "targets"));
  app.patch(base + "/targets/:targetId", event => handle(event, "targets"));
  app.delete(base + "/targets/:targetId", event => handle(event, "targets"));
  app.get(base + "/targets/:targetId/status", event => handle(event, "status"));
  app.get(base + "/targets/:targetId/deliveries", event => handle(event, "deliveries"));
  app.post(base + "/targets/:targetId/test", event => handle(event, "test"));
}
