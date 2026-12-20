import * as av from "anyvali";
import { createHash, randomUUID } from "node:crypto";
import type { WebhookTarget } from "../contracts/platformConfig.js";
import type { ScopedServiceConfig } from "../contracts/controlPlane.js";
import type { WebhookEventDescriptor } from "../contracts/manifest.js";
import { JsonValueSchema, type JsonValue } from "../contracts/json.js";
import { filterFields, type Can } from "./permissions.js";
import type { UserCheck } from "./userChecks.js";
import { WebhookDelivery, type WebhookDeliveryOptions, type WebhookScope } from "./webhookDelivery.js";

export interface Subscriber {
  readonly tenantId: string;
  readonly appId?: string;
  readonly userId?: string;
  readonly can: Can;
}

export type WebhookDeclaration = WebhookEventDescriptor & {
  /** Return undefined to skip this recipient. Never serialized into the manifest. */
  prepare?: (subscriber: Subscriber, payload: JsonValue) => Promise<JsonValue | undefined>;
};

export interface ServiceWebhookOptions extends Omit<WebhookDeliveryOptions, "authorize"> {
  events: readonly WebhookDeclaration[];
  current(): ScopedServiceConfig | undefined;
  fresh(): boolean;
  target(id: string): WebhookTarget | undefined;
  forEvent(tenant: string, app: string | undefined, event: string): readonly WebhookTarget[];
  check(tenant: string, app: string, user: string, service: string): Promise<UserCheck>;
}

export class ServiceWebhooks {
  readonly delivery: WebhookDelivery;
  private readonly declarations = new Map<string, { event: WebhookDeclaration; schema: av.BaseSchema; policy: string }>();

  constructor(private readonly options: ServiceWebhookOptions) {
    for (const event of options.events) {
      if (this.declarations.has(event.id)) throw new Error("Duplicate webhook event " + event.id);
      if (!event.payloadSchema.root) throw new Error("Webhook requires a portable AnyVali payload schema: " + event.id);
      const policy = createHash("sha256").update(JSON.stringify([event.payloadSchema, event.permissions])).digest("hex");
      this.declarations.set(event.id, { event, policy, schema: av.importSchema(event.payloadSchema as unknown as av.AnyValiDocument) });
    }
    this.delivery = new WebhookDelivery({
      ...options,
      authorize: async (id, revision, scope, payload) => {
        if (!options.fresh()) return "pause";
        const target = options.target(id);
        const declaration = this.declarations.get(scope.eventId);
        if (!target || target.revision !== revision || !declaration) return "cancel";
        const access = await this.subscriber(target, scope);
        if (!access) return "cancel";
        const current = options.target(id);
        if (!options.fresh() || !current || current.revision !== revision) return "pause";
        // Never reconstruct fields withheld when this delivery was queued.
        // The callback may have derived an unannotated field using a restricted grant.
        // Invalidate that delivery if the grant was revoked or the schema changed.
        if (!payload || typeof payload !== "object" || Array.isArray(payload)
          || payload.policy !== declaration.policy || !Array.isArray(payload.used)
          || payload.used.some(key => typeof key !== "string" || !access.can(key))
          || !Object.hasOwn(payload, "value")) return "cancel";
        return { target, payload: filterFields(declaration.event.payloadSchema, payload.value, access.can) };
      }
    });
  }

  async subscriber(target: WebhookTarget, scope: WebhookScope): Promise<Subscriber | undefined> {
    const { tenantId, appId, eventId, serviceId } = scope;
    const event = this.declarations.get(eventId)?.event;
    const config = this.options.current();
    const tenant = config?.tenants.find(item => item.id === tenantId);
    const app = appId && config?.apps.find(item => item.id === appId && item.tenantId === tenantId);
    if (!tenant?.active || tenant.webhooksEnabled === false || !target.enabled || !event
      || target.tenantId !== tenantId || target.serviceId !== serviceId || target.eventId !== eventId
      || (target.appId && target.appId !== appId) || (appId && !app)) return;

    const granted = new Set(target.permissions ?? []);
    if (target.ownerId) {
      if (!target.appId || !app || app.userWebhooksEnabled === false || !app.auth?.serviceId) return;
      if (target.ownerAuthServiceId && target.ownerAuthServiceId !== app.auth.serviceId) return;
      const owner = await this.options.check(tenantId, target.appId, target.ownerId, serviceId);
      if (!owner.active || !owner.permissions.includes("webhook")) return;
      for (const key of granted) if (!owner.permissions.includes(key)) granted.delete(key);
    }
    if (event.permissions?.some(key => !granted.has(key))) return;
    return { tenantId, appId, userId: target.ownerId, can: key => granted.has(key) };
  }

  /** For background tasks as well as requests. Supply a stable key on producer retries. */
  async emit(eventId: string, data: JsonValue, context: {
    tenantId: string; appId?: string; idempotencyKey?: string; serviceId?: string;
  }): Promise<string[]> {
    const declaration = this.declarations.get(eventId);
    if (!declaration) throw new Error("Undeclared webhook event " + eventId);
    const { event, schema } = declaration;
    const payload = JsonValueSchema.parse(schema.parse(data));
    if (!this.options.fresh()) throw new Error("Webhook configuration unavailable");
    const { tenantId, appId, idempotencyKey = randomUUID() } = context;
    const ids: string[] = [];
    const errors: unknown[] = [];
    for (const target of this.options.forEvent(tenantId, appId, eventId)) {
      if (context.serviceId && context.serviceId !== target.serviceId) continue;
      const scope = { tenantId, appId, eventId, serviceId: target.serviceId };
      try {
        const subscriber = await this.subscriber(target, scope);
        if (!subscriber) continue;
        const used = new Set<string>();
        const prepared = event.prepare ? await event.prepare({
          ...subscriber,
          can: key => {
            if (!subscriber.can(key)) return false;
            used.add(key);
            return true;
          }
        }, structuredClone(payload)) : payload;
        if (prepared === undefined) continue;
        const validated = event.prepare ? JsonValueSchema.parse(schema.parse(prepared)) : prepared;
        const filtered = filterFields(event.payloadSchema, validated, subscriber.can);
        ids.push(await this.delivery.enqueue(target, {
          ...scope, payload: { policy: declaration.policy, used: [...used], value: filtered }, idempotencyKey
        }));
      } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Webhook enqueue failed for one or more recipients");
    return ids;
  }
}
