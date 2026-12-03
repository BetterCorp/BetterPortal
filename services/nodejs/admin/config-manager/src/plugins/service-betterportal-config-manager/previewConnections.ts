import * as av from "anyvali";
import type { CachedManifest } from "./syncApi.js";
import { apiRoutePath } from "./routeMounts.js";
import { getConfigManagerRouteContext } from "./routeContext.js";
import { createHandler, UuidV7Schema, uuidv7, type BetterPortalConfig, type CacheHints } from "@betterportal/framework";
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
    connections: buildM2MConnectionModel(config, app.id)
  };
}

export const ResponseSchema = av.object({
  title: av.string(),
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
  return response(config, QuerySchema.parse(ctx.query).deploymentId);
});

export const handlePost = createHandler({ response: ResponseSchema, request: RequestSchema }, async ctx => {
  const input = RequestSchema.parse(ctx.request);
  return mutate(input.deploymentId, config => {
    const selected = requireDeployment(config, input.deploymentId);
    const result = approveM2MConnections(config, selected.appId, [input]);
    return { changed: result.created.length > 0, notice: result.created.length ? "Service connection approved." : "Service connection already approved." };
  });
});

export const handleDelete = createHandler({ response: ResponseSchema, query: DeleteQuerySchema }, async ctx => {
  const input = DeleteQuerySchema.parse(ctx.query);
  return mutate(input.deploymentId, config => {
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
  return { title: "Preview service connections", ...(connections ? { connections } : { error: "Preview deployment was not found." }), ...transient };
}

async function mutate(deploymentId: string, action: (config: BetterPortalConfig) => { changed: boolean; notice: string }): Promise<ResponseData> {
  const owner = getConfigManagerRouteContext();
  const config = await owner.storage.loadConfig();
  try {
    const result = action(config);
    if (result.changed) await owner.storage.saveConfig(config);
    return response(config, deploymentId, { notice: result.notice });
  } catch (error) {
    if (!(error instanceof M2MConnectionError)) throw error;
    return response(config, deploymentId, { error: error.message });
  }
}

/** Mount this owner's preview controls without deriving any additional role grants. */
export function reconcilePreviewConnectionRoutes(config: BetterPortalConfig, serviceIds: readonly string[], manifest: CachedManifest): void {
  if (manifest.serviceId !== "org.betterportal.config-manager") return;
  const app = config.apps.find(candidate => candidate.id === config.configManagement.managementAppId
    && candidate.tenantId === config.configManagement.adminTenantId);
  if (!app) return;
  for (const serviceId of serviceIds) {
    const enabled = app.routes.some(route => route.serviceId === serviceId && route.enabled
      && route.operations.includes("admin.preview-environments.view"));
    for (const operationId of ["admin.preview-connections.view", "admin.preview-connections.approve", "admin.preview-connections.revoke"]) {
      const matches = Object.values(manifest.viewIndex).flatMap(view => view.operations
        .filter(operation => operation.operationId === operationId).map(operation => ({ view, operation })));
      if (matches.length !== 1) continue;
      const { view, operation } = matches[0];
      const routes = app.routes.filter(route => route.serviceId === serviceId && route.operations.includes(operationId));
      if (routes.length) {
        for (const route of routes) if (route.kind === "api" && route.enablement === "auto") route.enabled = enabled;
      } else if (enabled) {
        app.routes.push({ id: uuidv7(), kind: "api", path: apiRoutePath(manifest.serviceId, view.path),
          serviceId, viewId: view.viewId, targetPath: view.path, title: operation.title,
          enabled: true, enablement: "auto", operations: [operationId] });
      }
    }
  }
}
