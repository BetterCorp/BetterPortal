import * as av from "anyvali";
import type { BetterPortalApp } from "@betterportal/framework";
import { readAppPage, type AppEditorData } from "./appQueries.js";
import { visibleAdminConfig } from "./previewEnvironments.js";
import { getConfigManagerRouteContext } from "./routeContext.js";
import { getAvailableServiceInstanceIdsForApp } from "./storage/core.js";
import { getCachedManifestForService } from "./syncApi.js";

type SetupConfig = Omit<AppEditorData, "previewEnvironmentDeployments">;

export const ShellSetupSchema = av.object({
  appId: av.string(),
  hosts: av.array(av.string()),
  base: av.string(),
  connections: av.array(av.string()),
  example: av.optional(av.string()),
  issues: av.array(av.string()),
  views: av.array(av.object({
    id: av.string(),
    title: av.string(),
    params: av.array(av.string()),
    components: av.array(av.string()),
    fragments: av.array(av.string())
  }))
});

function webUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return;
    if (url.protocol === "https:" || url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return url;
  } catch { /* Leave invalid registrations out of generated links. */ }
}

function serviceUrl(config: SetupConfig, app: BetterPortalApp, id: string) {
  const tenant = config.tenants.find(t => t.id === app.tenantId);
  const sharedId = config.sharedServiceActivations.find(entry => entry.id === id)?.sharedServiceId;
  const address = tenant?.services.find(s => s.id === id)?.hostname
    ?? config.platformServices.find(s => s.id === id)?.hostname
    ?? config.sharedServiceCatalog.find(s => s.id === sharedId)?.baseUrl;
  return address ? webUrl(address) : undefined;
}

/** Only an active app binding and committed, recognized capability enable setup. */
export function shellSetup(config: SetupConfig, app: BetterPortalApp) {
  const id = app.shell?.serviceId;
  if (!id || !config.tenants.some(t => t.id === app.tenantId && t.active)
    || !getAvailableServiceInstanceIdsForApp(config, app).has(id)) return;
  const manifest = getCachedManifestForService(config, id, new Map());
  if (manifest?.shell?.renderer !== "bootstrap5" || !manifest.capabilities.includes("theme.setup.embedded.v1")) return;
  return { kind: "embedded" as const, renderer: manifest.shell.renderer, base: serviceUrl(config, app, id) };
}

/** Re-evaluate the selected shell and read its catalog on demand under admin.tenants.view. */
export async function loadShellSetup(appId: string): Promise<av.Infer<typeof ShellSetupSchema> | undefined> {
  const owner = getConfigManagerRouteContext();
  const config = owner.database ? await readAppPage(owner.database, appId, false, true)
    : visibleAdminConfig(await owner.storage.loadConfig({ readOnly: true }));
  const app = config.apps.find(a => a.id === appId);
  const setup = app && shellSetup(config, app);
  if (!setup || !app) return;
  const hosts = app.hostnames.flatMap(host => {
    const url = webUrl(host.includes("://") ? host : `https://${host}`);
    return url?.pathname === "/" ? [url.origin] : [];
  });
  const issues: string[] = [];
  if (!hosts.length || hosts.length !== app.hostnames.length) issues.push("Register an HTTPS website hostname without a path. HTTP is available on localhost.");
  if (!setup.base) issues.push("The shell needs a public HTTPS address without credentials, a query or a hash.");
  const available = getAvailableServiceInstanceIdsForApp(config, app);
  const connections = new Set<string>();
  const serviceIds = new Set([
    ...app.routes.filter(r => r.enabled).map(r => r.serviceId),
    app.auth?.serviceId, app.shell?.serviceId,
    ...(app.fragments.embedded ?? []).filter(f => f.enabled).map(f => f.serviceId)
  ]);
  for (const id of serviceIds) {
    if (!id || !available.has(id)) continue;
    const url = serviceUrl(config, app, id);
    if (url) connections.add(url.origin);
  }
  const pages = app.routes.filter(r => r.enabled && r.kind === "page");
  const counts = new Map<string, number>();
  const manifests = new Map<string, ReturnType<typeof getCachedManifestForService>>();
  for (const route of pages) {
    counts.set(route.viewId, (counts.get(route.viewId) ?? 0) + 1);
    if (available.has(route.serviceId) && !manifests.has(route.serviceId)) {
      manifests.set(route.serviceId, getCachedManifestForService(config, route.serviceId, new Map()));
    }
  }
  let example: string | undefined;
  const views = pages.flatMap(route => {
    const view = manifests.get(route.serviceId)?.viewIndex[route.viewId];
    const get = view?.operations.find(op => op.method === "GET" && route.operations.includes(op.operationId)
      && op.renderers.includes(setup.renderer) && op.renderModes.includes("page"));
    if (!get || !view) return [];
    const params = route.path.split("/").filter(segment => segment.startsWith(":")).map(segment => segment.slice(1));
    if (!params.length && /^\/(?!\/)/.test(route.path) && !route.path.includes("\\")) example ??= route.path;
    if (counts.get(route.viewId) !== 1) return [];
    return [{
      id: route.viewId, title: route.title || view.title, params,
      components: view.components ?? [],
      fragments: view.fragments.filter(item => item.operationId === get.operationId && item.method === "GET").map(item => item.fragmentId)
    }];
  });
  if (!pages.length) issues.push("Mount a GET page in Route Designer before testing a website URL.");
  else if (views.length < pages.length) issues.push("Some views have duplicate mounts or lack a synced GET renderer. Check the routes before using a named view.");
  return { appId, hosts, base: setup.base?.href.replace(/\/+$/, "") ?? "", issues, example, views, connections: [...connections] };
}
