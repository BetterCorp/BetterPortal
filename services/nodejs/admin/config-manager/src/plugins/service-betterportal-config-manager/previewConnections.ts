import * as av from "anyvali";
import { getConfigManagerRouteContext } from "./routeContext.js";
import { createHandler, createNavigationAccess, UuidV7Schema, type BetterPortalConfig, type CacheHints, type RouteHandlerContext } from "@betterportal/framework";
import { approveM2MConnections, buildM2MConnectionModel, M2MConnectionError, M2MConnectionSchema, revokeM2MConnection } from "./m2mConnections.js";

export const PreviewConnectionsSchema = av.object({
  deploymentId: av.string().minLength(1),
  name: av.string().minLength(1),
  hostname: av.string().minLength(1),
  tenantId: av.string().minLength(1),
  appId: av.string().minLength(1),
  connections: av.array(M2MConnectionSchema)
});

/** Resolve the current owner app; never accept an app/tenant ID from the caller. */
export function buildPreviewConnections(config: BetterPortalConfig, deploymentId: string) {
  const deployment = config.previewEnvironmentDeployments.find(entry => entry.id === deploymentId);
  if (!deployment) return undefined;
  const app = config.apps.find(entry => entry.id === deployment.appId && entry.tenantId === deployment.tenantId);
  if (!app) return undefined;
  return {
    deploymentId: deployment.id, name: deployment.name, hostname: deployment.hostname,
    tenantId: deployment.tenantId, appId: app.id,
    connections: buildM2MConnectionModel(config, app.id, new Map()).map(row => {
      if (row.bindingId) return row;
      const revoked = config.m2m.bindings.some(binding => !binding.enabled
        && binding.appId === app.id && binding.tenantId === app.tenantId
        && binding.sourceServiceId === row.sourceServiceId && binding.requestId === row.requestId);
      if (revoked) return { ...row, message: "Explicitly revoked. Automatic reconnection is disabled." };
      if (row.status === "choice") return { ...row, message: "Multiple compatible providers. Automatic connection requires a unique provider." };
      if (row.status === "pending") return { ...row, message: "Waiting for reconciliation. Check that both instances have synced manifests in this deployment." };
      return row;
    })
  };
}

export const ResponseSchema = av.object({
  title: av.string(),
  actions: av.object({ approve: av.bool(), revoke: av.bool() }).default({ approve: false, revoke: false }),
  connections: av.optional(PreviewConnectionsSchema),
  notice: av.optional(av.string()),
  error: av.optional(av.string())
});
export type ResponseData = av.Infer<typeof ResponseSchema>;
export const QuerySchema = av.object({ deploymentId: UuidV7Schema });
export const RequestSchema = av.object({
  deploymentId: UuidV7Schema,
  sourceServiceId: av.string().minLength(1),
  requestId: av.string().minLength(1),
  targetServiceId: av.optional(av.string().minLength(1)),
  targetViewId: av.optional(av.string().minLength(1))
});
export const DeleteQuerySchema = av.object({ deploymentId: UuidV7Schema, bindingId: UuidV7Schema });
export const cacheHints: CacheHints = { ttlSeconds: 0, varyBy: ["accept", "origin"] };

export const handleGet = createHandler({ response: ResponseSchema, query: QuerySchema }, async ctx => {
  const owner = getConfigManagerRouteContext();
  const config = owner.postgres ? await owner.postgres.loadPreviewPage() : await owner.storage.loadConfig({ readOnly: true });
  return response(config, QuerySchema.parse(ctx.query).deploymentId, { actions: connectionActions(ctx, config) });
});

export const handlePost = createHandler({ response: ResponseSchema, request: RequestSchema }, async ctx => {
  const input = RequestSchema.parse(ctx.request);
  return mutate(input.deploymentId, ctx, config => {
    const selected = requireDeployment(config, input.deploymentId);
    const result = approveM2MConnections(config, selected.appId, [input]);
    return { changed: result.created.length > 0, notice: result.created.length ? "Service connection approved." : "Service connection already approved." };
  });
});

export const handleDelete = createHandler({ response: ResponseSchema, query: DeleteQuerySchema }, async ctx => {
  const input = DeleteQuerySchema.parse(ctx.query);
  return mutate(input.deploymentId, ctx, config => {
    const selected = requireDeployment(config, input.deploymentId);
    if (!revokeM2MConnection(config, selected.appId, input.bindingId)) throw new M2MConnectionError("Service connection was not found in this deployment", 404);
    return { changed: true, notice: "Service connection revoked." };
  });
});

function requireDeployment(config: BetterPortalConfig, deploymentId: string) {
  const selected = buildPreviewConnections(config, deploymentId);
  if (!selected) throw new M2MConnectionError("Preview deployment was not found", 404);
  return selected;
}

function response(config: BetterPortalConfig, deploymentId: string, transient: Partial<ResponseData> = {}): ResponseData {
  const connections = buildPreviewConnections(config, deploymentId);
  return { title: "Preview service connections", actions: { approve: false, revoke: false }, ...(connections ? { connections } : { error: "Preview deployment was not found." }), ...transient };
}

async function mutate(deploymentId: string, ctx: Pick<RouteHandlerContext, "serviceId" | "tenant" | "app" | "user">, action: (config: BetterPortalConfig) => { changed: boolean; notice: string }): Promise<ResponseData> {
  const owner = getConfigManagerRouteContext();
  const config = await owner.storage.loadConfig();
  const actions = connectionActions(ctx, config);
  try {
    const result = action(config);
    if (result.changed) await owner.storage.saveConfig(config);
    return response(config, deploymentId, { notice: result.notice, actions });
  } catch (error) {
    if (!(error instanceof M2MConnectionError)) throw error;
    return response(config, deploymentId, { error: error.message, actions });
  }
}

/** Service URLs alone do not establish that an operation is mounted for this app. */
export function connectionActions(
  ctx: Pick<RouteHandlerContext, "serviceId" | "tenant" | "app" | "user">,
  config: Pick<BetterPortalConfig, "configManagement">
): ResponseData["actions"] {
  if (!ctx.app || !ctx.tenant) return { approve: false, revoke: false };
  const services = ctx.tenant.services.filter(service => service.enabled && service.serviceId === "org.betterportal.config-manager");
  const exact = services.find(service => service.id === ctx.serviceId);
  const owner = exact?.id ?? (ctx.serviceId === "org.betterportal.config-manager" && services.length === 1 ? services[0].id : undefined);
  const aliases = Object.fromEntries(ctx.tenant.services.map(service => [service.id, service.serviceId ?? service.id]));
  const access = createNavigationAccess(ctx.app, ctx.user, aliases, {
    tenantId: config.configManagement.adminTenantId ?? undefined,
    appId: config.configManagement.managementAppId ?? undefined
  });
  const available = (operation: string, method: "POST" | "DELETE") => Boolean(owner && ctx.app.routes.some(route => route.enabled
    && route.serviceId === owner && route.viewId === "preview-connections.index" && route.operations.includes(operation)
    && access.canAccess(route, method)));
  return { approve: available("admin.preview-connections.approve", "POST"), revoke: available("admin.preview-connections.revoke", "DELETE") };
}
