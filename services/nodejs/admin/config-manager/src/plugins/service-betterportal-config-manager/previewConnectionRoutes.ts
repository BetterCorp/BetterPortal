import { uuidv7, type BetterPortalConfig, type BetterPortalApp } from "@betterportal/framework";
import type { CachedManifest } from "./syncApi.js";
import { apiRoutePath } from "./routeMounts.js";

/** Mount this owner's preview controls without deriving any additional role grants. */
export function reconcilePreviewConnectionRoutes(
  config: BetterPortalConfig, app: BetterPortalApp, resolveManifest: (serviceId: string) => CachedManifest | undefined
): void {
  if (app.id !== config.configManagement.managementAppId || app.tenantId !== config.configManagement.adminTenantId) return;
  const serviceIds = new Set(app.routes.filter(route => route.operations.includes("admin.preview-environments.view")
    || route.operations.some(operation => operation.startsWith("admin.preview-connections."))).map(route => route.serviceId));
  for (const serviceId of serviceIds) {
    const manifest = resolveManifest(serviceId);
    if (manifest?.serviceId !== "org.betterportal.config-manager") continue;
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
