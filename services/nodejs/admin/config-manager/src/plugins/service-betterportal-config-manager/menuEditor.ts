import { effectiveUserAuth } from "./defaultRole.js";
import { isPageOperation } from "./routeMounts.js";
import type {
  BetterPortalH3App,
  BetterPortalEvent,
  PlatformConfigStore
} from "@betterportal/framework";
import {
  eventObservability,
  menuItemVisible,
  htmlResponse,
  jsonResponse,
  uuidv7
} from "@betterportal/framework";
import { getManifestCache, injectResolvedServicePaths } from "./syncApi.js";
import { isApiRoute, isMenuRouteExcluded } from "./routeMounts.js";

import { editAppRows, readApp, type AppDatabase, type AppEditorData } from "./appQueries.js";

const API_BASE = "/.well-known/bp/admin";
// Parse-only base for relative request URLs. Never emit this origin.
const RELATIVE_URL_PARSE_BASE = "http://betterportal.invalid";

// -- Types ------------------------------------------------------------

interface MenuItem {
  id: string;
  type: "link" | "group" | "section" | "divider" | "external";
  title?: string;
  icon?: string;
  routeId?: string;
  href?: string;
  enabled: boolean;
  serviceStatus?: "show" | "hide";
  authStatus?: "auto" | "show" | "hide-unauthenticated" | "hide-unauthorized" | "show-unauthenticated";
  rolesAnyOf?: string[];
  defaultExpanded?: boolean;
  children?: MenuItem[];
}

interface Route {
  id: string;
  kind?: "page" | "api";
  path: string;
  title?: string;
  serviceId?: string;
  viewId?: string;
  operations?: string[];
  targetPath?: string;
}

// -- Helpers ----------------------------------------------------------

async function readFormBody(event: BetterPortalEvent): Promise<Record<string, string>> {
  const fd = await event.req.formData().catch(() => null);
  if (!fd) return {};
  const out: Record<string, string> = {};
  fd.forEach((v, k) => { if (typeof v === "string") out[k] = v; });
  return out;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

function locate(items: MenuItem[], id: string):
  { item: MenuItem; parent: MenuItem[]; index: number } | null {
  for (let i = 0; i < items.length; i++) {
    if (items[i].id === id) return { item: items[i], parent: items, index: i };
    if (items[i].type === "group" && items[i].children) {
      const found = locate(items[i].children!, id);
      if (found) return found;
    }
  }
  return null;
}

function findGroupParent(items: MenuItem[], id: string): MenuItem | null {
  for (const it of items) {
    if (it.type === "group" && it.children) {
      if (it.children.some((c) => c.id === id)) return it;
      const deeper = findGroupParent(it.children, id);
      if (deeper) return deeper;
    }
  }
  return null;
}

function getApp(config: any, appId: string): any | null {
  return config.apps.find((a: any) => a.id === appId) ?? null;
}

function getMenu(appDef: any): MenuItem[] {
  return (appDef.menu ?? []) as MenuItem[];
}

function getRoutes(appDef: any): Route[] {
  return ((appDef.routes ?? []) as Route[]).filter((route) => {
    const view = route.serviceId && route.viewId
      ? getManifestCache().get(route.serviceId)?.viewIndex[route.viewId]
      : undefined;
    const renderable = view?.operations.some((operation) =>
      route.operations?.includes(operation.operationId) && isPageOperation(operation)
    );
    return !isMenuRouteExcluded(route, getManifestCache()) && !isApiRoute(route, renderable);
  });
}

function getServiceTitle(config: any, serviceId: string | undefined): string {
  if (!serviceId) return "-";
  for (const t of config.tenants ?? []) {
    const s = (t.services ?? []).find((x: any) => x.id === serviceId);
    if (s) return s.title || s.serviceId || s.id;
  }
  const ps = (config.platformServices ?? []).find((x: any) => x.id === serviceId);
  return ps ? (ps.title || ps.id) : serviceId;
}

function getServicesForApp(config: any, appDef: any): Array<{ id: string; title: string }> {
  const tenant = (config.tenants ?? []).find((t: any) => t.id === appDef.tenantId);
  if (!tenant) return [];
  const tenantSvcs = (tenant.services ?? []).filter((s: any) => s.enabled).map((s: any) => ({
    id: s.id, title: s.title || s.serviceId || s.id
  }));
  const platformSvcs = (tenant.activatedPlatformServices ?? [])
    .map((psId: string) => (config.platformServices ?? []).find((p: any) => p.id === psId && p.enabled))
    .filter(Boolean)
    .map((p: any) => ({ id: p.id, title: `${p.title || p.id} (platform)` }));
  return [...tenantSvcs, ...platformSvcs];
}

/**
 * Read views for a service from the local manifest cache. CM cannot reach
 * services, so all editor dropdowns come from the cache that services pushed
 * via /sync/poll. If a service hasn't synced yet, returns empty.
 */
function lookupServiceViews(serviceId: string): Array<{ viewId: string; title: string; path: string }> {
  if (!serviceId) return [];
  const cache = getManifestCache();
  const entry = cache.get(serviceId);
  if (!entry) return [];
  return Object.values(entry.viewIndex)
    .filter((v) => v.operations.some((operation) => operation.menu !== false && isPageOperation(operation)))
    .map((v) => ({
      viewId: v.viewId,
      title: v.viewId,
      path: v.path
    }));
}

// -- Row renderer ------------------------------------------------------

type RowMode = "display" | "display-title" | "edit-title" | "edit-external" | "edit-link";

function rowAttrs(item: MenuItem, depth: number, editing = false): string {
  return `hx-indicator:inherited="#bp-menu-loading-${item.id}" hx-sync:inherited="closest li:queue" id="bp-menu-row-${item.id}" draggable="${editing ? "false" : "true"}" data-bp-drag-item="${item.id}" data-bp-drag-type="${item.type}" data-bp-drag-depth="${depth}"${editing ? " data-bp-menu-editing" : ""} style="padding-left: ${depth * 1.5 + 1}rem;"`;
}

function rowLoader(item: MenuItem): string {
  return `<div id="bp-menu-loading-${item.id}" class="htmx-indicator bp-menu-loading" role="status"><span class="spinner-border spinner-border-sm" aria-hidden="true"></span> Updating…</div>`;
}

function editableTitleText(item: MenuItem, route: Route | null): string {
  if (item.type === "section") return item.title || "Section";
  if (item.type === "external") return item.title || item.href || "External";
  if (item.type === "group") return item.title || "Group";
  return item.title || route?.title || route?.path || item.routeId || "(missing)";
}

function titleDisplayHtml(item: MenuItem, route: Route | null, appId: string): string {
  const editableTitle = editableTitleText(item, route);
  const titleText = item.type === "divider" ? "- divider -" : item.type === "section" ? `[${editableTitle}]` : editableTitle;

  const editAction = item.type === "divider" ? "" : "edit-title";
  const strikeClass = item.enabled ? "" : "text-decoration-line-through opacity-50";

  if (!editAction) {
    return `<span class="text-secondary fst-italic">${escapeHtml(titleText)}</span>`;
  }

  return `<button type="button" id="bp-menu-title-${item.id}" class="bp-menu-title-display ${strikeClass}"
    style="border:1px solid var(--bs-border-color); border-radius:0.375rem; padding:0.25rem 0.6rem; background:transparent; cursor:text; text-align:left; min-width:200px; font-weight:500;"
    hx-get="${API_BASE}/menu-editor/item?appId=${encodeURIComponent(appId)}&itemId=${encodeURIComponent(item.id)}&mode=edit-title"
    hx-target="#bp-menu-title-${item.id}"
    hx-swap="outerHTML settle:0"
    title="Click to rename">${escapeHtml(titleText)}</button>`;
}

function titleEditorHtml(item: MenuItem, route: Route | null, appId: string): string {
  return `<form id="bp-menu-title-${item.id}" data-bp-menu-editing
    hx-post="${API_BASE}/menu-editor/save-title" hx-target="#bp-menu-row-${item.id}" hx-swap="outerHTML settle:0"
    class="d-flex align-items-center gap-1 flex-grow-1 m-0">
    <input type="hidden" name="appId" value="${escapeHtml(appId)}" />
    <input type="hidden" name="itemId" value="${escapeHtml(item.id)}" />
    <input type="text" name="title" class="form-control form-control-sm flex-grow-1" value="${escapeHtml(editableTitleText(item, route))}" aria-label="Menu title" autofocus />
    <button type="submit" class="btn btn-sm btn-success" title="Save">OK</button>
    <button type="button" class="btn btn-sm btn-outline-secondary" title="Cancel"
      hx-get="${API_BASE}/menu-editor/item?appId=${encodeURIComponent(appId)}&itemId=${encodeURIComponent(item.id)}&mode=display-title"
      hx-target="#bp-menu-title-${item.id}" hx-swap="outerHTML settle:0">X</button>
  </form>`;
}

function subLineHtml(item: MenuItem, route: Route | null, config: any, appId: string): string {
  if (item.type === "group") {
    const count = item.children?.length ?? 0;
    return `<div class="small text-secondary">${count} item${count === 1 ? "" : "s"}</div>`;
  }
  if (item.type === "divider" || item.type === "section") return "";

  if (item.type === "external") {
    return `<div class="small d-flex align-items-center gap-2">
      <span class="text-secondary">URL:</span>
      <span class="font-monospace text-truncate" style="max-width: 360px;">${escapeHtml(item.href ?? "")}</span>
      <button type="button" class="btn btn-sm btn-link p-0"
        hx-get="${API_BASE}/menu-editor/item?appId=${encodeURIComponent(appId)}&itemId=${encodeURIComponent(item.id)}&mode=edit-external"
        hx-target="#bp-menu-row-${item.id}"
        hx-swap="outerHTML settle:0"
        title="Edit URL">Edit</button>
    </div>`;
  }

  // type === "link" with routeId
  if (!route) {
    return `<div class="small text-danger">Missing route: ${escapeHtml(item.routeId ?? "(none)")}</div>`;
  }

  const serviceTitle = getServiceTitle(config, route.serviceId);
  return `<div class="small d-flex align-items-center gap-2 flex-wrap">
    <span class="badge text-bg-secondary">${escapeHtml(serviceTitle)}</span>
    <span class="text-secondary">-</span>
    <span class="font-monospace">${escapeHtml(route.viewId ?? "(view?)")}</span>
    <span class="text-secondary">-></span>
    <span class="font-monospace text-secondary">${escapeHtml(route.path)}</span>
    ${route.targetPath && route.targetPath !== route.path ? `<span class="text-secondary">(target: <span class="font-monospace">${escapeHtml(route.targetPath)}</span>)</span>` : ""}
    <button type="button" class="btn btn-sm btn-link p-0 ms-1"
      hx-get="${API_BASE}/menu-editor/item?appId=${encodeURIComponent(appId)}&itemId=${encodeURIComponent(item.id)}&mode=edit-link"
      hx-target="#bp-menu-row-${item.id}"
      hx-swap="outerHTML settle:0"
      title="Edit URL & paths">Edit</button>
  </div>`;
}

function actionButtons(item: MenuItem, appId: string): string {
  const btn = (action: string, label: string, btnClass: string, title: string) =>
    `<form hx-post="${API_BASE}/menu-editor/${action}" hx-target="#bp-menu-editor" hx-swap="outerHTML settle:0" class="d-inline m-0">
      <input type="hidden" name="appId" value="${escapeHtml(appId)}" />
      <input type="hidden" name="itemId" value="${escapeHtml(item.id)}" />
      <button type="submit" class="btn btn-sm ${btnClass}" title="${escapeHtml(title)}">${label}</button>
    </form>`;

  const expandedBtn = item.type === "group"
    ? btn(
      "toggle-expanded",
      item.defaultExpanded ? "expanded" : "collapsed",
      item.defaultExpanded ? "btn-info" : "btn-outline-secondary",
      item.defaultExpanded ? "Default state: expanded (click to collapse)" : "Default state: collapsed (click to expand)"
    )
    : "";

  return `<div class="btn-group btn-group-sm" role="group">
    ${expandedBtn}
    ${btn("toggle", item.enabled ? "on" : "off", item.enabled ? "btn-success" : "btn-outline-secondary", item.enabled ? "Disable" : "Enable")}
    ${btn("remove", "x", "btn-outline-danger", "Remove")}
  </div>`;
}

function visibilityControls(item: MenuItem): string {
  const options = [["auto", "Automatic"], ["show", "Everyone"], ["hide-unauthenticated", "Signed in"],
    ["show-unauthenticated", "Only signed out"], ["hide-unauthorized", "Has permission"]];
  return `<fieldset class="mb-0"><legend class="small mb-1">Audience</legend>
    <div class="d-flex flex-wrap gap-1">${options.map(([value, label]) => {
      const id = `bp-audience-${item.id}-${value}`;
      return `<input type="radio" class="btn-check" name="authStatus" id="${id}" value="${value}"${(item.authStatus ?? "auto") === value ? " checked" : ""} />
        <label class="btn btn-sm btn-outline-primary" style="--bs-btn-color:var(--bs-body-color)" for="${id}">${label}</label>`;
    }).join("")}</div>${item.type === "group" ? `<div class="small text-secondary mt-1">Saving this audience also updates all children, including nested groups.</div>` : ""}</fieldset>
    ${item.type === "link" ? `<fieldset class="mb-0"><legend class="small mb-1">When service is unavailable</legend>
      ${[["show", "Show warning"], ["hide", "Hide"]].map(([value, label]) => `<label class="form-check form-check-inline small mb-0">
        <input type="radio" class="form-check-input" name="serviceStatus" value="${value}"${(item.serviceStatus ?? "show") === value ? " checked" : ""} />${label}</label>`).join("")}</fieldset>` : ""}
    ${item.type !== "link" && item.rolesAnyOf?.length ? `<div class="small text-warning">Legacy role restriction: ${escapeHtml(item.rolesAnyOf.join(", "))}.
      <label><input type="checkbox" name="clearRoleRestriction" value="true" /> Remove this restriction</label></div>` : ""}`;
}

function resolveAccessApp(config: any, app: any) {
  const auth = effectiveUserAuth(app, config.tenants.find((tenant: any) => tenant.id === app.tenantId));
  return injectResolvedServicePaths({ tenants: config.tenants, apps: [{ ...app, auth }], managementOrigins: [] }).apps[0];
}

function accessSummary(config: any, appDef: any, item: MenuItem, accessApp?: ReturnType<typeof injectResolvedServicePaths>["apps"][number]): string {
  if (item.type !== "link") return item.type === "group" ? "Hidden when it has no visible children." : "Audience controls visibility; no linked route permissions.";
  const app = accessApp ?? resolveAccessApp(config, appDef);
  const route = app.routes.find(route => route.id === item.routeId);
  if (!route || route.authRequired === undefined || route.menuPermissions === undefined) return "Route access unknown until its service syncs. Automatic visibility stays hidden.";
  if (!route.authRequired) return "Public route. Access is derived automatically.";
  if (!route.menuPermissions.length) return "Requires sign-in. No additional route permissions.";
  const aliases = Object.fromEntries(config.tenants.flatMap((tenant: any) => tenant.services.map((service: any) => [service.id, service.serviceId ?? service.id])));
  for (const service of config.platformServices ?? []) aliases[service.id] = service.serviceId ?? service.id;
  for (const activation of config.sharedServiceActivations ?? []) {
    const service = config.sharedServiceCatalog?.find((candidate: any) => candidate.id === activation.sharedServiceId);
    if (service) aliases[activation.id] = service.serviceId ?? service.id;
  }
  const roles = (app.auth?.roles ?? []).filter(role => role.id !== "*" && menuItemVisible({ authStatus: "hide-unauthorized" }, route,
    { status: "authenticated", permissions: role.permissions }, aliases));
  const requirements = route.menuPermissions.map(requirement => `${requirement.viewId}: ${requirement.permissions.join(", ")}`).join("; ");
  return `Route permissions: ${escapeHtml(requirements)}. ${roles.length ? `Roles with access: ${escapeHtml(roles.map(role => role.title).join(", "))}.` : "Access may require a combination of assigned roles."}`;
}

function renderRow(item: MenuItem, depth: number, mode: RowMode, config: any, appDef: any, appId: string, accessApp?: ReturnType<typeof injectResolvedServicePaths>["apps"][number]): string {
  const routes = getRoutes(appDef);
  const route = item.routeId ? routes.find((r) => r.id === item.routeId) ?? null : null;
  const typeBadgeClass = item.type === "group" ? "text-bg-warning" : item.type === "external" ? "text-bg-info" : item.type === "link" ? "text-bg-primary" : "text-bg-secondary";

  if (mode === "edit-external" && item.type === "external") {
    return `<li ${rowAttrs(item, depth, true)} class="list-group-item position-relative">
    ${rowLoader(item)}
      <form hx-post="${API_BASE}/menu-editor/save-external" hx-target="#bp-menu-row-${item.id}" hx-swap="outerHTML settle:0"
        class="d-flex flex-column gap-2">
        <div class="d-flex align-items-center gap-2">
          <span class="badge ${typeBadgeClass}">${escapeHtml(item.type)}</span>
          <strong>${escapeHtml(item.title || "External")}</strong>
        </div>
        <input type="hidden" name="appId" value="${escapeHtml(appId)}" />
        <input type="hidden" name="itemId" value="${escapeHtml(item.id)}" />
        <label class="form-label small mb-0">URL</label>
        <input type="url" name="href" class="form-control form-control-sm" value="${escapeHtml(item.href ?? "")}" placeholder="https://..." required />
        ${visibilityControls(item)}
      <div class="d-flex gap-2 justify-content-end">
          <button type="submit" class="btn btn-sm btn-success">OK Save</button>
          <button type="button" class="btn btn-sm btn-outline-secondary"
            hx-get="${API_BASE}/menu-editor/item?appId=${encodeURIComponent(appId)}&itemId=${encodeURIComponent(item.id)}&mode=display"
            hx-target="#bp-menu-row-${item.id}" hx-swap="outerHTML settle:0">X Cancel</button>
        </div>
      </form>
    </li>`;
  }

  // display mode
  return `<li ${rowAttrs(item, depth)} class="list-group-item position-relative">
    ${rowLoader(item)}
    <div class="d-flex align-items-start gap-3">
      <span class="text-secondary" style="cursor:grab; padding-top:0.3rem; user-select:none; font-size:0.75rem; line-height:1;" title="Drag to reorder">drag</span>
      <div class="d-flex flex-column gap-1 flex-grow-1 min-width-0">
        <div class="d-flex align-items-center gap-2">
          <span class="badge ${typeBadgeClass}">${escapeHtml(item.type)}</span>
          ${titleDisplayHtml(item, route, appId)}
        </div>
        ${subLineHtml(item, route, config, appId)}
        <div class="small text-body-secondary">${accessSummary(config, appDef, item, accessApp)}</div>
        <form hx-post="${API_BASE}/menu-editor/save-visibility" hx-target="${item.type === "group" ? "#bp-menu-editor" : `#bp-menu-row-${item.id}`}" hx-swap="outerHTML settle:0" class="d-flex flex-column gap-2 mt-2">
          <input type="hidden" name="appId" value="${escapeHtml(appId)}" />
          <input type="hidden" name="itemId" value="${escapeHtml(item.id)}" />
          ${visibilityControls(item)}
          <div><button type="submit" class="btn btn-sm btn-primary">Save visibility</button></div>
        </form>
      </div>
      ${actionButtons(item, appId)}
    </div>
  </li>`;
}

function renderViewOptions(views: Array<{ viewId: string; title: string; path: string }>, selectedViewId: string): string {
  return [
    `<option value="">Select view...</option>`,
    ...views.map((v) => `<option value="${escapeHtml(v.viewId)}" data-default-path="${escapeHtml(v.path)}"${v.viewId === selectedViewId ? " selected" : ""}>${escapeHtml(v.title)} (${escapeHtml(v.path)})</option>`)
  ].join("");
}

function renderPathFields(itemId: string, path: string, targetPath: string): string {
  return `<div id="bp-paths-${itemId}" class="row g-2">
    <div class="col-md-6">
      <label class="form-label small mb-0">Public Path</label>
      <input type="text" name="path" class="form-control form-control-sm font-monospace" value="${escapeHtml(path)}" required />
    </div>
    <div class="col-md-6">
      <label class="form-label small mb-0">Target Path (service)</label>
      <input type="text" name="targetPath" class="form-control form-control-sm font-monospace" value="${escapeHtml(targetPath)}" placeholder="/path?param=value" />
    </div>
  </div>`;
}

async function renderEditLink(item: MenuItem, route: Route | null, depth: number, config: any, appDef: any, appId: string): Promise<string> {
  const typeBadgeClass = "text-bg-primary";
  const services = getServicesForApp(config, appDef);
  // Views come from the local manifest cache, not a fetch (CM cannot reach services).
  const views = route?.serviceId ? lookupServiceViews(route.serviceId) : [];
  const serviceOpts = [`<option value="">Select service...</option>`,
    ...services.map((s) => `<option value="${escapeHtml(s.id)}"${s.id === route?.serviceId ? " selected" : ""}>${escapeHtml(s.title)}</option>`)
  ].join("");
  const viewOpts = renderViewOptions(views, route?.viewId ?? "");

  return `<li ${rowAttrs(item, depth, true)} class="list-group-item position-relative">
    ${rowLoader(item)}
    <form hx-post="${API_BASE}/menu-editor/save-link" hx-target="#bp-menu-row-${item.id}" hx-swap="outerHTML settle:0"
      class="d-flex flex-column gap-2">
      <div class="d-flex align-items-center gap-2">
        <span class="badge ${typeBadgeClass}">link</span>
        <strong>${escapeHtml(item.title || route?.title || "Link")}</strong>
        <span class="small text-secondary ms-auto">Editing link binding</span>
      </div>
      <input type="hidden" name="appId" value="${escapeHtml(appId)}" />
      <input type="hidden" name="itemId" value="${escapeHtml(item.id)}" />
      <div class="row g-2">
        <div class="col-md-6">
          <label class="form-label small mb-0">Service</label>
          <select name="serviceId" class="form-select form-select-sm" required
            hx-get="${API_BASE}/menu-editor/views"
            hx-target="#bp-views-${item.id}"
            hx-swap="innerHTML"
            hx-trigger="change"
            hx-include="this">${serviceOpts}</select>
        </div>
        <div class="col-md-6">
          <label class="form-label small mb-0">View</label>
          <select id="bp-views-${item.id}" name="viewId" class="form-select form-select-sm" required
            hx-get="${API_BASE}/menu-editor/default-target"
            hx-target="#bp-paths-${item.id}"
            hx-swap="outerHTML settle:0"
            hx-trigger="change"
            hx-include="closest form">${viewOpts}</select>
        </div>
      </div>
      <div class="row g-2">
        <div class="col-md-6">
          <label class="form-label small mb-0">Title (menu)</label>
          <input type="text" name="title" class="form-control form-control-sm" value="${escapeHtml(item.title ?? "")}" placeholder="${escapeHtml(route?.title ?? "")}" />
        </div>
        <div class="col-md-6 d-flex align-items-end pb-2">
          <div class="form-check">
            <input class="form-check-input" type="checkbox" name="autoSetPaths" value="true" id="bp-auto-paths-${item.id}" checked />
            <label class="form-check-label small" for="bp-auto-paths-${item.id}">Auto-set paths when the view changes</label>
          </div>
        </div>
      </div>
      ${renderPathFields(item.id, route?.path ?? "", route?.targetPath ?? "")}
      ${visibilityControls(item)}
      <div class="d-flex gap-2 justify-content-end">
        <button type="submit" class="btn btn-sm btn-success">OK Save</button>
        <button type="button" class="btn btn-sm btn-outline-secondary"
          hx-get="${API_BASE}/menu-editor/item?appId=${encodeURIComponent(appId)}&itemId=${encodeURIComponent(item.id)}&mode=display"
          hx-target="#bp-menu-row-${item.id}" hx-swap="outerHTML settle:0">X Cancel</button>
      </div>
      <div class="small text-secondary">Path/target/service/view edits update the underlying route - affects any other menu items referencing it.</div>
    </form>
  </li>`;
}

function renderTree(items: MenuItem[], depth: number, config: any, appDef: any, appId: string, accessApp = resolveAccessApp(config, appDef)): string {
  return items.map((item) => {
    const row = renderRow(item, depth, "display", config, appDef, appId, accessApp);
    const children = item.type === "group" && item.children && item.children.length > 0
      ? renderTree(item.children, depth + 1, config, appDef, appId, accessApp)
      : "";
    return row + children;
  }).join("");
}

function collectGroups(items: MenuItem[]): { id: string; title: string }[] {
  const out: { id: string; title: string }[] = [];
  const walk = (xs: MenuItem[], prefix = "") => {
    for (const x of xs) {
      if (x.type === "group") {
        const label = prefix ? `${prefix} / ${x.title ?? "Group"}` : (x.title ?? "Group");
        out.push({ id: x.id, title: label });
        if (x.children) walk(x.children, label);
      }
    }
  };
  walk(items);
  return out;
}

function renderAddForms(appId: string, routes: Route[], groups: { id: string; title: string }[]): string {
  const routeOpts = routes.map((r) => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.title || r.path)} (${escapeHtml(r.path)})</option>`).join("");
  const groupOpts = ["<option value=\"\">(root)</option>", ...groups.map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml(g.title)}</option>`)].join("");

  return `<div class="row g-3 mt-4">
    <div class="col-md-4">
      <div class="card">
        <div class="card-header"><strong>Add View Link</strong></div>
        <div class="card-body">
          <form hx-post="${API_BASE}/menu-editor/add" hx-target="#bp-menu-editor" hx-swap="outerHTML settle:0">
            <input type="hidden" name="appId" value="${escapeHtml(appId)}" />
            <input type="hidden" name="type" value="link" />
            <div class="mb-2">
              <label class="form-label small">Route</label>
              <select class="form-select form-select-sm" name="routeId" required>
                <option value="">Select route...</option>
                ${routeOpts}
              </select>
            </div>
            <div class="mb-2">
              <label class="form-label small">Title (optional)</label>
              <input type="text" class="form-control form-control-sm" name="title" placeholder="Defaults to route title" />
            </div>
            <div class="mb-2">
              <label class="form-label small">Parent Group</label>
              <select class="form-select form-select-sm" name="parentId">${groupOpts}</select>
            </div>
            <button type="submit" class="btn btn-primary btn-sm w-100">Add Link</button>
          </form>
        </div>
      </div>
    </div>
    <div class="col-md-4">
      <div class="card">
        <div class="card-header"><strong>Add External Link</strong></div>
        <div class="card-body">
          <form hx-post="${API_BASE}/menu-editor/add" hx-target="#bp-menu-editor" hx-swap="outerHTML settle:0">
            <input type="hidden" name="appId" value="${escapeHtml(appId)}" />
            <input type="hidden" name="type" value="external" />
            <div class="mb-2">
              <label class="form-label small">Title</label>
              <input type="text" class="form-control form-control-sm" name="title" required />
            </div>
            <div class="mb-2">
              <label class="form-label small">URL</label>
              <input type="url" class="form-control form-control-sm" name="href" placeholder="https://..." required />
            </div>
            <div class="mb-2">
              <label class="form-label small">Parent Group</label>
              <select class="form-select form-select-sm" name="parentId">${groupOpts}</select>
            </div>
            <button type="submit" class="btn btn-info btn-sm w-100">Add External</button>
          </form>
        </div>
      </div>
    </div>
    <div class="col-md-4">
      <div class="card">
        <div class="card-header"><strong>Add Group</strong></div>
        <div class="card-body">
          <form hx-post="${API_BASE}/menu-editor/add" hx-target="#bp-menu-editor" hx-swap="outerHTML settle:0">
            <input type="hidden" name="appId" value="${escapeHtml(appId)}" />
            <input type="hidden" name="type" value="group" />
            <div class="mb-2">
              <label class="form-label small">Title</label>
              <input type="text" class="form-control form-control-sm" name="title" placeholder="Group name" required />
            </div>
            <div class="mb-2">
              <label class="form-label small">Parent Group</label>
              <select class="form-select form-select-sm" name="parentId">${groupOpts}</select>
            </div>
            <button type="submit" class="btn btn-warning btn-sm w-100">Add Group</button>
          </form>
        </div>
      </div>
    </div>
  </div>`;
}

function renderEditor(config: any, appDef: any, appId: string): string {
  const menu = getMenu(appDef);
  const routes = getRoutes(appDef);
  const tree = menu.length === 0
    ? `<li class="list-group-item text-secondary">No menu items. Use forms below to add.</li>`
    : renderTree(menu, 0, config, appDef, appId);
  const groups = collectGroups(menu);

  return `<div id="bp-menu-editor" data-bp-app-id="${escapeHtml(appId)}">
    <style>
      .bp-menu-loading { display: none; }
      .bp-menu-loading.htmx-request { display: flex; position: absolute; inset: 0; z-index: 5; align-items: center; justify-content: center; gap: .5rem; background: var(--bs-body-bg); opacity: .9; }
    </style>
    <form id="bp-drag-move-form" style="display:none"
      hx-post="${API_BASE}/menu-editor/move-after"
      hx-target="#bp-menu-editor"
      hx-swap="outerHTML settle:0">
      <input type="hidden" name="appId" value="${escapeHtml(appId)}" />
      <input type="hidden" name="itemId" />
      <input type="hidden" name="anchorId" />
      <input type="hidden" name="targetDepth" />
    </form>
    <ul class="list-group">${tree}</ul>
    ${renderAddForms(appId, routes, groups)}
  </div>`;
}

// -- Endpoint registration --------------------------------------------

export function registerMenuEditorRoutes(app: BetterPortalH3App, store: PlatformConfigStore, database?: AppDatabase): void {

  const read = async (appId: string): Promise<AppEditorData> => {
    if (!database) return store.loadConfig();
    return readApp(database, appId);
  };
  const post = (path: string, action: (form: Record<string, string>, data: AppEditorData) => Promise<Response>) => {
    app.post(`${API_BASE}/menu-editor/${path}`, async event => {
      const form = await readFormBody(event);
      if (database) return editAppRows(database, form.appId, eventObservability(event), data => action(form, data));
      const config = await store.loadConfig();
      const response = await action(form, config);
      if (response.ok) await store.saveConfig(config);
      return response;
    });
  };

  const respondEditor = async (config: AppEditorData, appId: string): Promise<Response> => {
    const appDef = getApp(config, appId);
    if (!appDef) return htmlResponse(`<div class="alert alert-danger">App not found</div>`, 200, "text/html; mode=fragment");
    return htmlResponse(renderEditor(config, appDef, appId), 200, "text/html; mode=fragment", {
      "HX-Trigger": "bp:menu-changed"
    });
  };

  const respondRow = async (config: AppEditorData, appId: string, itemId: string, mode: RowMode): Promise<Response> => {
    const appDef = getApp(config, appId);
    if (!appDef) return htmlResponse("", 200, "text/html; mode=fragment");
    const menu = getMenu(appDef);
    const found = locate(menu, itemId);
    if (!found) return htmlResponse("", 200, "text/html; mode=fragment");

    // Determine depth by walking up
    const computeDepth = (items: MenuItem[], target: string, d: number): number => {
      for (const it of items) {
        if (it.id === target) return d;
        if (it.type === "group" && it.children) {
          const r = computeDepth(it.children, target, d + 1);
          if (r >= 0) return r;
        }
      }
      return -1;
    };
    let depth = computeDepth(menu, itemId, 0);
    if (depth < 0) depth = 0;

    const route = found.item.routeId
      ? (appDef.routes ?? []).find((candidate: any) => candidate.id === found.item.routeId) ?? null
      : null;
    if (mode === "edit-title") {
      return htmlResponse(titleEditorHtml(found.item, route, appId), 200, "text/html; mode=fragment");
    }
    if (mode === "display-title") {
      return htmlResponse(titleDisplayHtml(found.item, route, appId), 200, "text/html; mode=fragment");
    }

    if (mode === "edit-link" && found.item.type === "link") {
      const html = await renderEditLink(found.item, route, depth, config, appDef, appId);
      return htmlResponse(html, 200, "text/html; mode=fragment");
    }
    return htmlResponse(renderRow(found.item, depth, mode, config, appDef, appId), 200, "text/html; mode=fragment");
  };

  app.get(`${API_BASE}/menu-editor`, async (event) => {
    const url = new URL(event.req.url ?? "", RELATIVE_URL_PARSE_BASE);
    const appId = url.searchParams.get("appId") ?? "";
    if (!appId) return htmlResponse(`<div class="alert alert-secondary">Select an app</div>`, 200, "text/html; mode=fragment");
    return respondEditor(await read(appId), appId);
  });

  app.get(`${API_BASE}/menu-editor/item`, async (event) => {
    const url = new URL(event.req.url ?? "", RELATIVE_URL_PARSE_BASE);
    const appId = url.searchParams.get("appId") ?? "";
    const itemId = url.searchParams.get("itemId") ?? "";
    const mode = (url.searchParams.get("mode") ?? "display") as RowMode;
    return respondRow(await read(appId), appId, itemId, mode);
  });

  post("save-visibility", async (f, config) => {
    const appDef = getApp(config, f.appId);
    if (!appDef) return jsonResponse({ error: "App not found" }, 404);
    const found = locate(getMenu(appDef), f.itemId);
    if (!found) return jsonResponse({ error: "Menu item not found" }, 404);
    if (!["auto", "show", "show-unauthenticated", "hide-unauthenticated", "hide-unauthorized"].includes(f.authStatus)) {
      return jsonResponse({ error: "Invalid visibility" }, 400);
    }
    const audience = f.authStatus as MenuItem["authStatus"];
    if (found.item.type === "group") {
      const applyAudience = (items: MenuItem[]): void => {
        for (const item of items) {
          item.authStatus = audience;
          if (item.type === "link") delete item.rolesAnyOf;
          if (item.type === "group") applyAudience(item.children ?? []);
        }
      };
      applyAudience(found.item.children ?? []);
    }
    found.item.authStatus = audience;
    if (found.item.type === "link") found.item.serviceStatus = f.serviceStatus === "hide" ? "hide" : "show";
    if (found.item.type === "link" || f.clearRoleRestriction === "true") delete found.item.rolesAnyOf;
    if (found.item.type === "group") return respondEditor(config, f.appId);
    const response = await respondRow(config, f.appId, f.itemId, "display");
    response.headers.set("HX-Trigger", "bp:menu-changed");
    return response;
  });

  post("save-title", async (f, config) => {
    const appDef = getApp(config, f.appId);
    if (!appDef) return jsonResponse({ error: "App not found" }, 404);
    const menu = getMenu(appDef);
    const found = locate(menu, f.itemId);
    if (found) found.item.title = f.title || undefined;
    appDef.menu = menu;
    const response = await respondRow(config, f.appId, f.itemId, "display");
    response.headers.set("HX-Trigger", "bp:menu-changed");
    return response;
  });

  post("save-link", async (f, config) => {
    const appDef = getApp(config, f.appId);
    if (!appDef) return jsonResponse({ error: "App not found" }, 404);
    const menu = getMenu(appDef);
    const found = locate(menu, f.itemId);
    if (!found || found.item.type !== "link" || !found.item.routeId) {
      return htmlResponse(`<div class="alert alert-danger">Item not found</div>`, 200, "text/html; mode=fragment");
    }
    found.item.title = f.title || undefined;
    if (found.item.type === "link" || f.clearRoleRestriction === "true") delete found.item.rolesAnyOf;
    found.item.serviceStatus = f.serviceStatus === "hide" ? "hide" : "show";
    found.item.authStatus = ["auto", "show", "hide-unauthenticated", "hide-unauthorized", "show-unauthenticated"].includes(f.authStatus) ? f.authStatus as MenuItem["authStatus"] : "auto";

    const route = (appDef.routes ?? []).find((r: any) => r.id === found.item.routeId);
    if (route) {
      if (f.serviceId) route.serviceId = f.serviceId;
      if (f.viewId) route.viewId = f.viewId;
      if (f.path) route.path = f.path;
      if (f.targetPath !== undefined) route.targetPath = f.targetPath;
    }

    if (found?.item.routeId && !getRoutes(appDef).some(route => route.id === found.item.routeId)) {
      return jsonResponse({ error: "Route cannot be added to the menu" }, 400);
    }
    appDef.menu = menu;
    return respondRow(config, f.appId, f.itemId, "display").then((r) => {
      const headers = new Headers(r.headers);
      headers.set("HX-Trigger", "bp:menu-changed");
      return new Response(r.body, { status: r.status, headers });
    });
  });

  // Cascade: serviceId change -> view options (sourced from local manifest cache)
  app.get(`${API_BASE}/menu-editor/views`, async (event) => {
    const url = new URL(event.req.url ?? "", RELATIVE_URL_PARSE_BASE);
    const serviceId = url.searchParams.get("serviceId") ?? "";
    if (!serviceId) return htmlResponse(`<option value="">Select view...</option>`, 200, "text/html; mode=fragment");
    const views = lookupServiceViews(serviceId);
    return htmlResponse(renderViewOptions(views, ""), 200, "text/html; mode=fragment");
  });

  // View change -> optionally use the view target and an existing route's public path.
  app.get(`${API_BASE}/menu-editor/default-target`, async (event) => {
    const url = new URL(event.req.url ?? "", RELATIVE_URL_PARSE_BASE);
    const appId = url.searchParams.get("appId") ?? "";
    const itemId = url.searchParams.get("itemId") ?? "";
    const serviceId = url.searchParams.get("serviceId") ?? "";
    const viewId = url.searchParams.get("viewId") ?? "";
    let path = url.searchParams.get("path") ?? "";
    let targetPath = url.searchParams.get("targetPath") ?? "";
    if (url.searchParams.get("autoSetPaths") === "true" && serviceId && viewId) {
      const views = lookupServiceViews(serviceId);
      targetPath = views.find((v) => v.viewId === viewId)?.path ?? "";
      const config = await read(appId);
      const appDef = getApp(config, appId);
      const assignedRoute = (appDef?.routes ?? []).find((route: Route) =>
        route.kind !== "api" && route.serviceId === serviceId && route.viewId === viewId
      );
      if (assignedRoute) {
        path = assignedRoute.path;
        targetPath = assignedRoute.targetPath || targetPath;
      }
    }
    return htmlResponse(
      renderPathFields(itemId, path, targetPath),
      200,
      "text/html; mode=fragment"
    );
  });

  post("save-external", async (f, config) => {
    const appDef = getApp(config, f.appId);
    if (!appDef) return jsonResponse({ error: "App not found" }, 404);
    const menu = getMenu(appDef);
    const found = locate(menu, f.itemId);
    if (found) {
      if (found.item.type === "link" || f.clearRoleRestriction === "true") delete found.item.rolesAnyOf;
      found.item.authStatus = ["auto", "show", "hide-unauthenticated", "hide-unauthorized", "show-unauthenticated"].includes(f.authStatus) ? f.authStatus as MenuItem["authStatus"] : "auto";
      found.item.href = f.href || "";
      if (f.title !== undefined && f.title !== "") found.item.title = f.title;
    }
    if (found?.item.routeId && !getRoutes(appDef).some(route => route.id === found.item.routeId)) {
      return jsonResponse({ error: "Route cannot be added to the menu" }, 400);
    }
    appDef.menu = menu;
    return respondRow(config, f.appId, f.itemId, "display").then((r) => {
      // Add HX-Trigger to existing response
      const headers = new Headers(r.headers);
      headers.set("HX-Trigger", "bp:menu-changed");
      return new Response(r.body, { status: r.status, headers });
    });
  });

  post("add", async (f, config) => {
    const appDef = getApp(config, f.appId);
    if (!appDef) return jsonResponse({ error: "App not found" }, 404);

    if (f.routeId && !getRoutes(appDef).some(route => route.id === f.routeId)) {
      return jsonResponse({ error: "Route cannot be added to the menu" }, 400);
    }
    const type = (f.type as MenuItem["type"]) ?? "link";
    const newItem: MenuItem = {
      id: uuidv7(),
      type,
      title: f.title || undefined,
      routeId: f.routeId || undefined,
      href: f.href || undefined,
      enabled: true,
      ...(type === "group" ? { children: [] } : {})
    };

    const menu = getMenu(appDef);
    if (f.parentId) {
      const found = locate(menu, f.parentId);
      if (found && found.item.type === "group") {
        found.item.children = found.item.children ?? [];
        found.item.children.push(newItem);
      } else {
        menu.push(newItem);
      }
    } else {
      menu.push(newItem);
    }
    appDef.menu = menu;
    return respondEditor(config, f.appId);
  });

  post("remove", async (f, config) => {
    const appDef = getApp(config, f.appId);
    if (!appDef) return jsonResponse({ error: "App not found" }, 404);
    const menu = getMenu(appDef);
    const found = locate(menu, f.itemId);
    if (found) found.parent.splice(found.index, 1);
    appDef.menu = menu;
    return respondEditor(config, f.appId);
  });

  post("toggle", async (f, config) => {
    const appDef = getApp(config, f.appId);
    if (!appDef) return jsonResponse({ error: "App not found" }, 404);
    const menu = getMenu(appDef);
    const found = locate(menu, f.itemId);
    if (found) found.item.enabled = !found.item.enabled;
    appDef.menu = menu;
    return respondEditor(config, f.appId);
  });

  post("toggle-expanded", async (f, config) => {
    const appDef = getApp(config, f.appId);
    if (!appDef) return jsonResponse({ error: "App not found" }, 404);
    const menu = getMenu(appDef);
    const found = locate(menu, f.itemId);
    if (found && found.item.type === "group") {
      found.item.defaultExpanded = !found.item.defaultExpanded;
    }
    appDef.menu = menu;
    return respondEditor(config, f.appId);
  });

  post("move-up", async (f, config) => {
    const appDef = getApp(config, f.appId);
    if (!appDef) return jsonResponse({ error: "App not found" }, 404);
    const menu = getMenu(appDef);
    const found = locate(menu, f.itemId);
    if (found && found.index > 0) {
      const [it] = found.parent.splice(found.index, 1);
      found.parent.splice(found.index - 1, 0, it);
    }
    appDef.menu = menu;
    return respondEditor(config, f.appId);
  });

  post("move-down", async (f, config) => {
    const appDef = getApp(config, f.appId);
    if (!appDef) return jsonResponse({ error: "App not found" }, 404);
    const menu = getMenu(appDef);
    const found = locate(menu, f.itemId);
    if (found && found.index < found.parent.length - 1) {
      const [it] = found.parent.splice(found.index, 1);
      found.parent.splice(found.index + 1, 0, it);
    }
    appDef.menu = menu;
    return respondEditor(config, f.appId);
  });

  post("move-in", async (f, config) => {
    const appDef = getApp(config, f.appId);
    if (!appDef) return jsonResponse({ error: "App not found" }, 404);
    const menu = getMenu(appDef);
    const found = locate(menu, f.itemId);
    if (found && found.index > 0) {
      const prev = found.parent[found.index - 1];
      if (prev.type === "group") {
        const [it] = found.parent.splice(found.index, 1);
        prev.children = prev.children ?? [];
        prev.children.push(it);
      }
    }
    appDef.menu = menu;
    return respondEditor(config, f.appId);
  });

  post("move-after", async (f, config) => {
    const appDef = getApp(config, f.appId);
    if (!appDef) return jsonResponse({ error: "App not found" }, 404);
    const menu = getMenu(appDef);
    const srcId = f.itemId;
    const anchorId = f.anchorId || "";
    const targetDepth = Math.max(0, parseInt(f.targetDepth ?? "0", 10) || 0);

    if (!srcId || srcId === anchorId) return respondEditor(config, f.appId);

    const src = locate(menu, srcId);
    if (!src) return respondEditor(config, f.appId);

    // Prevent dropping into own descendant
    const isDescendant = (items: MenuItem[], id: string): boolean => {
      for (const it of items) {
        if (it.id === id) return true;
        if (it.type === "group" && it.children && isDescendant(it.children, id)) return true;
      }
      return false;
    };
    if (anchorId && src.item.type === "group" && src.item.children && isDescendant(src.item.children, anchorId)) {
      return respondEditor(config, f.appId);
    }

    // Remove src
    const [srcItem] = src.parent.splice(src.index, 1);

    if (!anchorId) {
      // Insert at start of root
      menu.unshift(srcItem);
      appDef.menu = menu;
        return respondEditor(config, f.appId);
    }

    // Build ancestor chain to anchor
    const ancestorChain = (
      items: MenuItem[], id: string,
      chain: Array<{ item: MenuItem; parent: MenuItem[]; index: number; depth: number }> = [],
      depth = 0
    ): typeof chain | null => {
      for (let i = 0; i < items.length; i++) {
        const cur = { item: items[i], parent: items, index: i, depth };
        if (items[i].id === id) return [...chain, cur];
        if (items[i].type === "group" && items[i].children) {
          const r = ancestorChain(items[i].children!, id, [...chain, cur], depth + 1);
          if (r) return r;
        }
      }
      return null;
    };

    const chain = ancestorChain(menu, anchorId);
    if (!chain) {
      src.parent.splice(src.index, 0, srcItem);
      return respondEditor(config, f.appId);
    }

    const anchor = chain[chain.length - 1];
    const anchorDepth = anchor.depth;
    // Groups can only live at root (data model doesn't support nested groups)
    const srcIsGroup = srcItem.type === "group";
    const maxDepth = srcIsGroup ? 0 : (anchorDepth + (anchor.item.type === "group" ? 1 : 0));
    const clampedDepth = Math.max(0, Math.min(targetDepth, maxDepth));

    if (clampedDepth > anchorDepth && anchor.item.type === "group") {
      anchor.item.children = anchor.item.children ?? [];
      anchor.item.children.unshift(srcItem);
    } else if (clampedDepth >= anchorDepth) {
      anchor.parent.splice(anchor.index + 1, 0, srcItem);
    } else {
      const ancestor = chain[clampedDepth];
      if (ancestor) {
        ancestor.parent.splice(ancestor.index + 1, 0, srcItem);
      } else {
        menu.push(srcItem);
      }
    }

    appDef.menu = menu;
    return respondEditor(config, f.appId);
  });

  post("move-out", async (f, config) => {
    const appDef = getApp(config, f.appId);
    if (!appDef) return jsonResponse({ error: "App not found" }, 404);
    const menu = getMenu(appDef);
    const parentGroup = findGroupParent(menu, f.itemId);
    if (parentGroup) {
      const grandFound = locate(menu, parentGroup.id);
      const found = locate(menu, f.itemId);
      if (grandFound && found) {
        const [it] = found.parent.splice(found.index, 1);
        grandFound.parent.splice(grandFound.index + 1, 0, it);
      }
    }
    appDef.menu = menu;
    return respondEditor(config, f.appId);
  });
}
