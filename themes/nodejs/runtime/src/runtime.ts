import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { js, type RawText } from "jsx-htmx";

/** JavaScript asset assembled on the server for delivery by a theme. */
export interface ShellRuntimeAsset {
  body: string;
  contentType: string;
}

export type BetterPortalShellChromeValue = string | number | boolean | string[];
export type BetterPortalShellChrome = Readonly<Record<string, BetterPortalShellChromeValue>>;

/**
 * Presentation hooks supplied by a theme before the shared runtime starts.
 *
 * @remarks
 * Hooks are optional and synchronous. They own visual cleanup, loading and
 * error presentation only; routing, managed credentials and preload remain
 * owned by the shared runtime. Cleanup hooks must tolerate repeated calls.
 */
export interface BetterPortalShellAdapter {
  syncProfileMirror?(): void;
  cleanupTransientUi?(): void;
  syncOverlays?(): void;
  closeContainingOverlay?(source: Element | null | undefined): void;
  prepareContent?(root: Element): void;
  initComponents?(root: Element | null): void;
  disposeComponents?(root: Element | null): void;
  scrollToTop?(): void;
  setLoading?(loading: boolean, outlet: Element | null): void;
  clearError?(): void;
  showRequestError?(status: number, content: string, context: { serviceId?: string }): void;
  replaceMainWithError?(
    title: string,
    message: string,
    action: unknown,
    context: string | undefined,
    outlet: Element | null
  ): void;
  applyChrome?(
    chrome: BetterPortalShellChrome,
    previousChrome: BetterPortalShellChrome,
    root: Element
  ): void;
}

declare global {
  interface Window {
    BetterPortalShellAdapter?: BetterPortalShellAdapter;
    BetterPortalAuth?: { factor(challenge: any): Promise<Record<string, unknown> | null>; fetch(url: string, init?: RequestInit): Promise<Response> };
  }
}

export type BetterPortalShellRuntimeSource = string | RawText;
export const BETTERPORTAL_BROWSER_SOURCE_PREAMBLE = "var __name=function(f){return f};";

function chromeDataKey(rawKey: string): string | null {
  const key = rawKey
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[_\s]+/g, "-")
    .toLowerCase();
  return /^[a-z][a-z0-9-]*$/.test(key) ? key : null;
}

/** Convert declared route chrome into safe, normalized HTML data attributes. */
export function betterPortalChromeAttributes(
  chrome?: BetterPortalShellChrome
): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(chrome ?? {})) {
    if (typeof value === "number" && !Number.isFinite(value)) continue;
    const key = chromeDataKey(rawKey);
    if (key) {
      attributes[`data-bp-chrome-${key}`] = Array.isArray(value) ? JSON.stringify(value) : String(value);
      if (Array.isArray(value)) attributes[`data-bp-array-chrome-${key}`] = "true";
    }
  }
  return attributes;
}

const require = createRequire(import.meta.url);
const resolveRuntimeAsset = (path: string, label: string): string => {
  try {
    return require.resolve(path);
  } catch (cause) {
    throw new Error(`BetterPortal theme runtime requires ${label} at ${path}`, { cause });
  }
};
const HtmxPath = resolveRuntimeAsset("htmx.org/dist/htmx.min.js", "HTMX core");
const HtmxSsePath = resolveRuntimeAsset("htmx.org/dist/ext/hx-sse.min.js", "the HTMX SSE extension");
const VendorAssetCache = new Map<string, Promise<ShellRuntimeAsset>>();

function readTextAsset(filePath: string): Promise<ShellRuntimeAsset> {
  return readFile(filePath, "utf8").then((body) => ({
    body,
    contentType: "application/javascript; charset=utf-8"
  }));
}

export const BETTERPORTAL_HTMX_EXTENSIONS = "bp-shell, sse";

/**
 * Generate the browser runtime without vendor scripts or a theme adapter.
 *
 * @remarks
 * The generated code requires HTMX and runs once per shell document. It owns
 * request rewriting, header scope enforcement, passive preload and auth recovery.
 */
export function betterPortalShellRuntimeSource(): string {
  // esbuild/tsx wraps functions with __name() for .name preservation;
  // shim it for the browser where that helper doesn't exist
  const body = js(() => {
    (() => {
      htmx.config.sse = {
        reconnect: true,              // Auto-reconnect on stream end (default: true for hx-sse:connect, false for hx-get)
        reconnectDelay: 500,          // Initial reconnect delay in ms (default: 500)
        reconnectMaxDelay: 60000,     // Maximum reconnect delay in ms (default: 60000)
        reconnectMaxAttempts: Infinity,// Maximum reconnection attempts (default: Infinity)
        reconnectJitter: 0.3,         // Jitter factor 0-1 for delay randomization (default: 0.3)
        pauseOnBackground: true       // Disconnect when tab is backgrounded (default: true for hx-sse:connect, false for hx-get)
      };

      const HX_METHODS = ["hx-get", "hx-post", "hx-put", "hx-delete", "hx-patch"] as const;
      const DOWNLOAD_ATTR = "hx-download";
      const NO_ROUTE_SELECTOR = "[data-bp-no-route],[data-bp-no-override],[bp-no-override]";
      const shellAdapter = window.BetterPortalShellAdapter ?? {};
      const createSessionId = () => {
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        let timestamp = Date.now();
        for (let index = 5; index >= 0; index -= 1) {
          bytes[index] = timestamp % 256;
          timestamp = Math.floor(timestamp / 256);
        }
        bytes[6] = (bytes[6] & 0x0f) | 0x70;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      };
      const configuredSessionId = document.querySelector('meta[name="betterportal:session-id"]')?.getAttribute("content") || "";
      const sessionId = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(configuredSessionId)
        ? configuredSessionId.toLowerCase()
        : createSessionId();
      document.documentElement.setAttribute("data-bp-session-id", sessionId);

      // -- DOM helpers --

      const shellRoot = () => document.querySelector("[data-bp-shell-root]");
      const routeLinks = () => Array.from(document.querySelectorAll("[data-bp-route-link]"));
      const titleNode = () => document.querySelector("[data-bp-current-title]");
      const breadcrumbNode = () => document.querySelector("[data-bp-current-breadcrumb]");
      const navGroups = () => Array.from(document.querySelectorAll("[data-bp-nav-group]")) as HTMLDetailsElement[];
      const mainOutlet = () => document.querySelector("#bp-main, [data-bp-main-outlet]");
      const errorNode = () => document.querySelector("#bp-content-error");

      type SplitPaneState = {
        key: string;
        open: string | null;
        scrollTop: number;
        selected?: string;
        focus?: string;
      };

      const splitPanesIn = (target: Element) => Array.from(new Set([
        target.closest(".bp-split-pane"),
        ...Array.from(target.querySelectorAll(".bp-split-pane"))
      ].filter((pane): pane is HTMLElement => pane instanceof HTMLElement)));

      const captureSplitPaneState = (target: Element): SplitPaneState[] => splitPanesIn(target).map((pane, index) => {
        const selected = pane.querySelector('[data-bp-row-key][aria-selected="true"], [data-bp-row-key][data-bp-selected="true"]');
        const active = pane.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
        return {
          key: pane.getAttribute("data-bp-split-pane-key") || String(index),
          open: pane.getAttribute("data-bp-detail-open"),
          scrollTop: pane.querySelector<HTMLElement>(".bp-split-pane__content")?.scrollTop ?? 0,
          ...(selected?.getAttribute("data-bp-row-key") ? { selected: selected.getAttribute("data-bp-row-key")! } : {}),
          ...(active ? { focus: active.getAttribute("data-bp-focus-key") || active.id || active.getAttribute("name") || undefined } : {})
        };
      });

      const restoreSplitPaneState = (target: Element, states?: SplitPaneState[]) => {
        if (!states?.length) return;
        for (const [index, pane] of splitPanesIn(target).entries()) {
          const state = states.find((candidate) => candidate.key === (pane.getAttribute("data-bp-split-pane-key") || String(index)));
          if (!state) continue;
          if (state.open !== null) pane.setAttribute("data-bp-detail-open", state.open);
          const content = pane.querySelector<HTMLElement>(".bp-split-pane__content");
          if (content) content.scrollTop = state.scrollTop;
          if (state.selected) {
            const row = Array.from(pane.querySelectorAll<HTMLElement>("[data-bp-row-key]")).find((candidate) => candidate.getAttribute("data-bp-row-key") === state.selected);
            row?.setAttribute("aria-selected", "true");
            row?.setAttribute("data-bp-selected", "true");
          }
          if (state.focus) {
            const focus = Array.from(pane.querySelectorAll<HTMLElement>("[data-bp-focus-key], [id], [name]")).find((candidate) =>
              candidate.getAttribute("data-bp-focus-key") === state.focus || candidate.id === state.focus || candidate.getAttribute("name") === state.focus
            );
            focus?.focus({ preventScroll: true });
          }
        }
      };

      const mutationErrorOutlet = (source: Element | null) => {
        const scope = source?.closest?.("[data-bp-mutation-scope]") ?? source?.closest?.("form");
        return scope?.querySelector<HTMLElement>("[data-bp-mutation-error]") ?? null;
      };

      const profileSlot = () => document.querySelector("[data-bp-slot='nav-profile']");
      const profileMirror = () => document.querySelector("[data-bp-profile-mirror]");

      const syncProfileMirror = () => {
        if (shellAdapter.syncProfileMirror) { shellAdapter.syncProfileMirror(); return; }
        const slot = profileSlot();
        const mirror = profileMirror();
        if (!slot || !mirror) return;
        // Clone content, strip data-bp-shell-route to avoid double-processing
        mirror.innerHTML = slot.innerHTML;
        // Re-init bootstrap components on cloned content (dropdowns etc.)
        initBootstrapComponents(mirror);
      };

      const isMainTarget = (target: any) =>
        !!target && (
          target === "#bp-main" // htmx.ajax target selectors stay strings in ctx
          || target.id === "bp-main"
          || target?.hasAttribute?.("data-bp-main-outlet")
          || target === mainOutlet()
        );

      const trimTrailingSlashes = (value: string) => {
        let end = value.length;
        while (end > 0 && value[end - 1] === "/") end--;
        return value.slice(0, end);
      };
      const normalizePath = (path: string) => {
        const normalized = trimTrailingSlashes(path || "/");
        return normalized === "" ? "/" : normalized;
      };

      // Query defaults and fragments customize a navigation, not its mount identity.
      const tenantRoutePath = (value: string) => normalizePath((value || "/").split(/[?#]/, 1)[0]);

      type ConfiguredRoute = {
        href?: string;
        requestUrl?: string;
        servicePath?: string;
        serviceBaseUrl?: string;
        methods?: string[];
        fixedParams?: Record<string, string>;
        serviceId?: string;
        title?: string;
        viewTitle?: string;
        kind?: "page" | "api";
      };

      const isGetPageRoute = (route: ConfiguredRoute) => {
        const path = tenantRoutePath(route.href || "/");
        const kind = route.kind ?? (path.startsWith("/_bp/") ? "api" : "page");
        return kind === "page" && (!route.methods || route.methods.includes("GET"));
      };

      const configuredRoutes = (): ConfiguredRoute[] => {
        try {
          const routes = JSON.parse(shellRoot()?.getAttribute("data-bp-routes") || "[]");
          return Array.isArray(routes) ? routes : [];
        } catch {
          return [];
        }
      };

      const configuredRouteFor = (path: string) => {
        const normalized = tenantRoutePath(path);
        const matches = configuredRoutes().flatMap(route => {
          if (!isGetPageRoute(route)) return [];
          const template = tenantRoutePath(route.href || "/");
          return patternValues(template, normalized) ? [{ route, specificity: template.split("/").map(part => part.startsWith(":") || /^\{[^}]+\}$/.test(part) ? 1 : 0) }] : [];
        });
        return mostSpecificMatches(matches)[0]?.route ?? null;
      };

      const defaultDocumentTitle = document.title;
      const syncDocumentTitle = (pageTitle?: string) => {
        const configuredTitle = shellRoot()?.getAttribute("data-bp-document-title")?.trim();
        if (!configuredTitle) { document.title = defaultDocumentTitle; return; }
        const title = pageTitle?.trim();
        document.title = title && title !== configuredTitle ? `${title} · ${configuredTitle}` : configuredTitle;
      };

      const requestTargetsMain = (detail: any) => {
        const ctx = detail && (detail.ctx || detail);
        if (!ctx) return false;
        if (isMainTarget(ctx.target) || isMainTarget(detail?.target)) return true;
        if (ctx.__bpRequestTarget !== undefined) return isMainTarget(ctx.__bpRequestTarget);
        const source = ctx.sourceElement || detail?.elt;
        const sel = source && source.getAttribute ? source.getAttribute("hx-target") : null;
        return sel === "#bp-main";
      };

      const camelChromeKey = (key: string) =>
        key.replace(/-([a-z0-9])/g, (_m, ch) => String(ch).toUpperCase());

      const parseChromeValue = (key: string, raw: string, arrayValue = false): BetterPortalShellChromeValue | undefined => {
        if (key === "title") return raw;
        if (key === "parents" || arrayValue) {
          try {
            const value = JSON.parse(raw);
            return Array.isArray(value) && value.every(item => typeof item === "string" && (key !== "parents" || !item.startsWith("//"))) ? value : undefined;
          } catch { return undefined; }
        }
        return raw === "true" ? true : raw === "false" ? false :
          raw !== "" && Number.isFinite(Number(raw)) ? Number(raw) : raw;
      };
      const parseChromeFromContentType = (contentType: string): Record<string, BetterPortalShellChromeValue> | null => {
        const chrome: Record<string, BetterPortalShellChromeValue> = {};
        const arrays = new Set(Array.from(contentType.matchAll(/(?:^|;)\s*bp-array-chrome-([a-z][a-z0-9-]*)=true\s*(?=;|$)/g), match => camelChromeKey(match[1])));
        const re = /(?:^|;)\s*bp-chrome-([a-z][a-z0-9-]*)=([^;]*)/g;
        let match: RegExpExecArray | null;
        while ((match = re.exec(contentType)) !== null) {
          const key = camelChromeKey(match[1]);
          try {
            const raw = decodeURIComponent((match[2] || "").trim().replace(/^"|"$/g, ""));
            const value = parseChromeValue(key, raw, arrays.has(key));
            if (value !== undefined) chrome[key] = value;
          } catch { /* Ignore malformed presentation parameters. */ }
        }
        return Object.keys(chrome).length ? chrome : null;
      };

      const kebabChromeKey = (key: string) =>
        key
          .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
          .replace(/[_\s]+/g, "-")
          .toLowerCase();

      const readChromeFromRoot = (): Record<string, BetterPortalShellChromeValue> => {
        const root = shellRoot();
        const chrome: Record<string, BetterPortalShellChromeValue> = {};
        if (!root) return chrome;
        for (const attribute of Array.from(root.attributes)) {
          if (!attribute.name.startsWith("data-bp-chrome-")) continue;
          const key = camelChromeKey(attribute.name.slice("data-bp-chrome-".length));
          const raw = attribute.value;
          const value = parseChromeValue(key, raw, root.getAttribute(`data-bp-array-chrome-${attribute.name.slice("data-bp-chrome-".length)}`) === "true");
          if (value !== undefined) chrome[key] = value;
        }
        return chrome;
      };

      let activeChrome = readChromeFromRoot();

      const applyChrome = (chrome: Record<string, BetterPortalShellChromeValue> | null) => {
        const root = shellRoot();
        if (!root) return;
        const nextChrome = chrome ?? {};
        for (const key of Object.keys(activeChrome)) {
          if (!(key in nextChrome)) {
            root.removeAttribute(`data-bp-chrome-${kebabChromeKey(key)}`);
            root.removeAttribute(`data-bp-array-chrome-${kebabChromeKey(key)}`);
          }
        }
        for (const [key, value] of Object.entries(nextChrome)) {
          root.setAttribute(`data-bp-chrome-${kebabChromeKey(key)}`, Array.isArray(value) ? JSON.stringify(value) : String(value));
          if (Array.isArray(value)) root.setAttribute(`data-bp-array-chrome-${kebabChromeKey(key)}`, "true");
          else root.removeAttribute(`data-bp-array-chrome-${kebabChromeKey(key)}`);
        }
        const previousChrome = activeChrome;
        activeChrome = { ...nextChrome };
        shellAdapter.applyChrome?.(activeChrome, previousChrome, root);
      };

      const applyChromeFromResponse = (detail: any) => {
        if (!requestTargetsMain(detail)) return false;
        const response = detail?.ctx?.response;
        if (!response || response.status < 200 || response.status >= 300 || response.status === 204) return false;
        const method = String(detail?.ctx?.request?.method || detail?.ctx?.request?.verb || "GET").toUpperCase();
        if (method !== "GET") return false;
        const contentType = response?.headers?.get?.("content-type") || "";
        if (!contentType.includes("text/html")) return false;
        const mode = /(?:^|;)\s*mode=([^;]+)/i.exec(contentType)?.[1]?.trim().replace(/^"|"$/g, "");
        if (mode && mode !== "page") return false;
        applyChrome(parseChromeFromContentType(contentType));
        return true;
      };

      // -- Theme presentation lifecycle --

      const cleanupTeleportedModals = () => { shellAdapter.cleanupTransientUi?.(); };
      const cleanupTeleportedOffcanvas = () => {};
      const scheduleBootstrapOverlaySync = () => { shellAdapter.syncOverlays?.(); };
      const closeContainingOffcanvas = (source: Element | null | undefined) => { shellAdapter.closeContainingOverlay?.(source); };
      const teleportModals = (root: Element) => { shellAdapter.prepareContent?.(root); };
      const teleportOffcanvas = (_root: Element) => {};
      const initBootstrapComponents = (root: Element | null) => { shellAdapter.initComponents?.(root); };
      const disposeBootstrapComponents = (root: Element | null) => { shellAdapter.disposeComponents?.(root); };
      const scrollPageToTop = () => {
        if (shellAdapter.scrollToTop) shellAdapter.scrollToTop();
        else window.scrollTo({ top: 0, left: 0, behavior: "auto" });
      };
      const shouldScrollMainSwap = (detail: any): boolean => {
        const request = detail?.ctx?.request;
        if (!request) return false;
        const method = String(request.method || "GET").toUpperCase();
        const action = String(request.action || "");
        if (!action) return false;
        const current = window.location.pathname + window.location.search;
        const tenantUrl = tenantUrlForServiceUrl(action);
        try {
          const resolved = new URL(tenantUrl, window.location.origin);
          const next = resolved.pathname + resolved.search;
          if (next !== current) return true;
        } catch { /* fall through */ }
        const hxLocation = detail?.ctx?.hx?.location;
        if (typeof hxLocation === "string" && hxLocation) return true;
        return method === "GET" && Boolean(detail?.ctx?.sourceElement?.getAttribute?.("hx-push-url"));
      };

      // -- Loading / error UI --

      const markLoaded = () => { mainOutlet()?.setAttribute("data-bp-loaded", "yes"); };
      const hasLoaded = () => mainOutlet()?.getAttribute("data-bp-loaded") === "yes";
      /** Remove the one-shot action as well as its trigger so later clicks cannot reload it. */
      const disableInitialMainLoad = () => {
        const outlet = mainOutlet();
        if (!outlet) return;
        const trigger = (outlet.getAttribute("hx-trigger") || "").trim();
        if (trigger === "load" || !trigger) {
          outlet.removeAttribute("hx-trigger");
          outlet.removeAttribute("hx-get");
        }
      };

      const setLoading = (loading: boolean) => {
        if (shellAdapter.setLoading) { shellAdapter.setLoading(loading, mainOutlet()); return; }
        mainOutlet()?.toggleAttribute("data-bp-loading", loading);
      };

      const clearError = () => {
        if (shellAdapter.clearError) { shellAdapter.clearError(); return; }
        const node = errorNode();
        if (!node) return;
        node.innerHTML = "";
        node.classList.remove("is-visible");
      };

      const showRequestErrorModal = (status: number, content: string, source?: Element | null) => {
        const serviceId = serviceContextFor(source).id || undefined;
        if (shellAdapter.showRequestError) {
          shellAdapter.showRequestError(status, content, { serviceId });
          return;
        }
        const text = document.createElement("div");
        text.innerHTML = content;
        window.alert(text.textContent || errorMessage(status));
      };
      const renderErrorAction = (action: any) => {
        if (!action) return "";
        return `<button type="button" data-bp-error-action="${action.kind}">${action.label}</button>`;
      };

      const bannerActionForStatus = (status: number) => {
        if (status === 401) {
          const loginUrl = shellRoot()?.getAttribute("data-bp-login-url");
          if (loginUrl) return { kind: "login", label: "Sign in" };
          return { kind: "reload", label: "Reload" };
        }
        return { kind: "reload", label: "Reload" };
      };

      const replaceMainWithError = (title: string, message: string, action: any, context?: string) => {
        if (shellAdapter.replaceMainWithError) { shellAdapter.replaceMainWithError(title, message, action, context, mainOutlet()); return; }
        const outlet = mainOutlet();
        if (!outlet) return;
        outlet.innerHTML =
          `<div class="bp-shell__empty-state">` +
          `<div class="bp-shell__empty-card">` +
          `<div class="bp-shell__empty-title">${title}</div>` +
          (context ? `<div class="bp-shell__empty-copy"><code>${context}</code></div>` : "") +
          `<div class="bp-shell__empty-copy">${message}</div>` +
          `<div class="bp-shell__empty-actions">${renderErrorAction(action)}</div>` +
          `</div>` +
          `</div>`;
      };

      const errorMessage = (status: number) => {
        switch (status) {
          case 401: return "Session expired. Sign in again to continue.";
          case 403: return "Access denied for this view.";
          case 404: return "View not found.";
          case 500: return "The service could not complete this request.";
          case 502:
          case 503:
          case 504: return "Service unavailable. Try again shortly.";
          default: return "Request failed. Try again.";
        }
      };

      const errorTitle = (status: number) => {
        switch (status) {
          case 403: return "Access Denied";
          case 404: return "View Not Found";
          case 500: return "Internal Server Error";
          case 502:
          case 503:
          case 504: return "Service Unavailable";
          default: return "Request Failed";
        }
      };

      const isThemedStatusResponse = (ctx: any) => {
        const contentType = ctx?.response?.headers?.get?.("content-type") || "";
        return contentType.includes("text/html") && /(?:^|;)\s*mode=status(?:;|$)/i.test(contentType);
      };

      const isThemeOriginUrl = (url: string) => {
        try {
          return new URL(url, window.location.origin).host === window.location.host;
        } catch {
          return false;
        }
      };

      // -- Service route map (reverse: service path -> tenant path) --

      interface ServiceRoute {
        tenantPath: string;
        servicePath: string;
        serviceRelativePath?: string;
        serviceOrigin: string;
        serviceId: string;
        kind?: "page" | "api";
        methods?: string[];
        fixedParams?: Record<string, string>;
      }

      const serviceOrigins: Record<string, string> = (() => {
        try { return JSON.parse(shellRoot()?.getAttribute("data-bp-services") || "{}"); }
        catch { return {}; }
      })();
      const unresolvedServiceOrigin = "https://betterportal.invalid";

      interface BPRouteStates {
        loading?: string;
        ok?: string;
        error?: string;
        noauth?: string;
        noperm?: string;
        statuses: Array<{ code: string; content: string }>;
      }

      const bpElementStates = new WeakMap<Element, BPRouteStates>();
      const bpElementAuthRetried = new WeakSet<Element>();
      const bpElementStateSwaps = new WeakSet<Element>();
      const initializeBpElement = (element: Element) => {
        if (bpElementStates.has(element)) return;
        const states: BPRouteStates = { statuses: [] };
        for (const child of Array.from(element.children)) {
          if (!(child instanceof HTMLTemplateElement) || !child.hasAttribute("data-bp-route-state")) continue;
          const name = child.getAttribute("data-bp-route-state") || "";
          if (name.startsWith("status:")) states.statuses.push({ code: name.slice(7), content: child.innerHTML });
          else if (["ok", "error", "noauth", "noperm", "loading"].includes(name)) (states as any)[name] = child.innerHTML;
          child.remove();
        }
        bpElementStates.set(element, states);
      };

      const initializeBpElements = (root: ParentNode) => {
        if (root instanceof Element && root.matches("bp-route[data-bp-route]")) initializeBpElement(root);
        root.querySelectorAll?.("bp-route[data-bp-route]").forEach(initializeBpElement);
      };

      const statusSpecificity = (pattern: string, status: number): number => {
        const value = String(status);
        if (pattern === value) return 3;
        if (/^[1-5][0-9]x$/i.test(pattern) && pattern.slice(0, 2) === value.slice(0, 2)) return 2;
        if (/^[1-5]xx$/i.test(pattern) && pattern[0] === value[0]) return 1;
        return 0;
      };

      const injectElementResponse = (templateHtml: string, responseHtml: string): string => {
        const wrapper = document.createElement("div");
        wrapper.innerHTML = templateHtml;
        const template = wrapper.querySelector("template");
        if (template) {
          const response = document.createElement("template");
          response.innerHTML = responseHtml;
          template.replaceWith(response.content);
        }
        return wrapper.innerHTML;
      };

      const swapBpElementContent = (element: Element, html: string) => {
        if (typeof htmx.swap === "function") {
          bpElementStateSwaps.add(element);
          try {
            void Promise.resolve(htmx.swap({ text: html, sourceElement: element, target: element, swap: "innerHTML" }))
              .finally(() => bpElementStateSwaps.delete(element));
          } catch (error) {
            bpElementStateSwaps.delete(element);
            throw error;
          }
        } else {
          element.innerHTML = html;
          initializeBpElements(element);
        }
      };

      const renderBpElementState = (element: Element, status: number, responseHtml = "") => {
        if (bpElementStateSwaps.has(element)) return;
        initializeBpElement(element);
        const states = bpElementStates.get(element)!;
        element.setAttribute("aria-busy", "false");
        element.toggleAttribute("data-bp-status", status > 0);
        if (status > 0) element.setAttribute("data-bp-status", String(status));

        const embedding = element.getAttribute("data-bp-mode") === "embed";
        if (status === 204 && embedding) {
          element.setAttribute("data-bp-state", "empty");
          swapBpElementContent(element, "");
          return;
        }
        if (status >= 200 && status < 300) {
          bpElementAuthRetried.delete(element);
          element.setAttribute("data-bp-state", "ok");
          swapBpElementContent(element, embedding ? injectElementResponse(states.ok ?? '<template data-bp-route-insertion></template>', responseHtml) : states.ok ?? "");
          return;
        }
        const matched = states.statuses
          .map((state) => ({ ...state, specificity: statusSpecificity(state.code, status) }))
          .filter((state) => state.specificity > 0)
          .sort((a, b) => b.specificity - a.specificity)[0];
        const state = status === 401 ? "noauth" : status === 403 ? "noperm" : "error";
        element.setAttribute("data-bp-state", matched ? "status" : state);
        swapBpElementContent(element, matched?.content ?? states[state] ?? states.error ?? "");
      };

      const pendingFormRequests = new WeakMap<Element, { sourceElement: Element }>();
      // HTMX queues repeated submits before its request hooks run.
      document.addEventListener("submit", event => {
        const form = event.target;
        if (!(form instanceof HTMLFormElement)) return;
        const route = requestBpElement(form);
        if (route && pendingFormRequests.get(route)?.sourceElement === form) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      }, true);
      const showBpElementLoading = (element: Element, ctx: any) => {
        initializeBpElement(element);
        element.setAttribute("data-bp-state", "loading");
        element.setAttribute("aria-busy", "true");
        element.removeAttribute("data-bp-status");
        const form = ctx.sourceElement;
        // Local mutation errors and retries need the original form and its values.
        if (element.getAttribute("data-bp-mode") === "action" && form instanceof HTMLFormElement
          && form.hasAttribute("data-bp-route-control") && mutationErrorOutlet(form) && !isMainTarget(ctx.target)) {
          pendingFormRequests.set(element, ctx);
          ctx.__bpPreservedForm = true;
          return;
        }
        const loading = bpElementStates.get(element)?.loading;
        // Preserve an actionable source until its request completes when no loading branch exists.
        if (loading !== undefined) swapBpElementContent(element, loading);
      };

      const requestBpElement = (source: unknown): Element | null =>
        source instanceof Element ? source.closest("bp-route[data-bp-route]") : null;

      const themeModeKey = "bp.theme.mode:" + window.location.host;
      const themeMedia = window.matchMedia?.("(prefers-color-scheme: dark)");
      let selectedThemeMode = "system";
      let sessionThemeMode: string | null = null;
      const applyThemeMode = (mode: string) => {
        const selected = ["light", "dark", "system"].includes(mode) ? mode : "system";
        selectedThemeMode = selected;
        const concrete = selected === "system"
          ? (themeMedia?.matches ? "dark" : "light")
          : selected;
        document.documentElement.setAttribute("data-bs-theme", concrete);
        document.querySelectorAll("[data-bp-theme-mode]").forEach((button) =>
          button.setAttribute("aria-pressed", String(button.getAttribute("data-bp-theme-mode") === selected))
        );
        triggerBodyEvent("bp:theme-mode-changed", { mode: selected, concrete });
      };

      const syncConfiguredThemeMode = () => {
        const configuredMode = document.head.querySelector("style#bp-theme-style[data-bp-theme-default]")?.getAttribute("data-bp-theme-default")
          || document.documentElement.getAttribute("data-bp-theme-default")
          || document.documentElement.getAttribute("data-bs-theme") || "system";
        document.documentElement.setAttribute("data-bp-theme-default", configuredMode);
        let preference = sessionThemeMode;
        if (!preference) {
          try { preference = localStorage.getItem(themeModeKey); } catch { /* use configured default */ }
        }
        applyThemeMode(preference || configuredMode);
      };

      themeMedia?.addEventListener("change", () => {
        if (selectedThemeMode === "system") applyThemeMode("system");
      });

      const serviceIdByOrigin: Record<string, string> = (() => {
        const map: Record<string, string> = {};
        for (const [id, origin] of Object.entries(serviceOrigins)) {
          try { map[new URL(origin).origin] = id; } catch { /* skip invalid */ }
        }
        // Tenant activations can share an origin; prefer this app's assigned auth service.
        const authService = shellRoot()?.getAttribute("data-bp-auth-service");
        if (authService && serviceOrigins[authService]) {
          try { map[new URL(serviceOrigins[authService]).origin] = authService; } catch { /* skip invalid */ }
        }
        const shellService = shellRoot()?.getAttribute("data-bp-shell-service");
        if (shellService && serviceOrigins[shellService]) map[window.location.origin] = shellService;
        return map;
      })();

      // -- BP header store (spec: docs/platform/auth-flow.md section0.4) --
      // Services set client-managed headers via BP-SetHeader / BP-RemoveHeader
      // response headers (e.g. Authorization after login). The shell stores them
      // in localStorage and attaches them to every subsequent BP request,
      // honouring expiry, lock ownership, and per-service scope.

      interface BpStoredHeader {
        value: string;
        owner: string;
        locked: boolean;
        expires: number | null;
        scope: string | null;
        refresh: string | null;
        refreshBefore: number | null;
      }

      const authScope = [shellRoot()?.getAttribute("data-bp-tenant-id"), shellRoot()?.getAttribute("data-bp-app-id")];
      const BP_HEADERS_KEY = authScope.every(Boolean) ? "bp.headers:" + authScope.join(":") : "bp.headers";
      const DEFAULT_HEADER_REFRESH_BEFORE_SECONDS = 60;
      const HEADER_REFRESH_RETRY_MS = 30_000;
      const headerRefreshTimers = new Map<string, number>();
      const headerRefreshRetryAt = new Map<string, number>();
      let headerRefreshInFlight: Promise<boolean> | null = null;

      const readBpHeaders = (): Record<string, BpStoredHeader> => {
        try {
          const scoped = localStorage.getItem(BP_HEADERS_KEY);
          let raw = JSON.parse(scoped || "{}");
          if (!scoped && BP_HEADERS_KEY !== "bp.headers") {
            const legacy = JSON.parse(localStorage.getItem("bp.headers") || "{}");
            raw = Object.fromEntries(Object.entries(legacy).filter(([name, value]: [string, any]) => {
              if (!["authorization", "x-bp-refresh"].includes(name.toLowerCase())) return false;
              try {
                const claims = JSON.parse(atob(value.value.replace(/^Bearer /, "").split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
                return claims.tenantId === authScope[0] && claims.appId === authScope[1];
              } catch { return false; }
            }));
            localStorage.setItem(BP_HEADERS_KEY, JSON.stringify(raw));
          }
          const normalized: Record<string, BpStoredHeader> = Object.create(null);
          const conflicts = new Set<string>();
          for (const [name, value] of Object.entries(raw)) {
            const key = name.toLowerCase();
            if (Object.hasOwn(normalized, key)) conflicts.add(key);
            normalized[key] = value as BpStoredHeader;
          }
          // Ambiguous legacy names must not choose a different service's credential.
          for (const key of conflicts) delete normalized[key];
          return normalized;
        }
        catch { return {}; }
      };

      let authGeneration = 0;
      let authSignature = readBpHeaders().authorization?.value ?? "";
      let authRefreshQueued = false;
      const authChanged = () => {
        const signature = readBpHeaders().authorization?.value ?? "";
        if (signature === authSignature) return;
        authSignature = signature;
        authGeneration++;
        // Hide stale personalized content before any asynchronous refresh.
        document.querySelectorAll("#bp-nav-desktop, #bp-nav-mobile, [data-bp-profile-mirror]").forEach(el => { el.replaceChildren(); });
        document.querySelectorAll('[hx-get*="/.well-known/bp/shell/fragment/"]').forEach(el => { el.replaceChildren(); });
        if (authRefreshQueued) return;
        authRefreshQueued = true;
        queueMicrotask(() => {
          authRefreshQueued = false;
          triggerBodyEvent("bp:auth-changed");
          triggerBodyEvent("bp:fragments-changed");
        });
      };
      window.addEventListener("storage", event => {
        if (event.key === BP_HEADERS_KEY || event.key === null) { authChanged(); scheduleHeaderRefreshes(); }
      });
      setInterval(() => { liveBpHeaders(); authChanged(); }, 1000);

      const writeBpHeaders = (headers: Record<string, BpStoredHeader>) => {
        try { localStorage.setItem(BP_HEADERS_KEY, JSON.stringify(headers)); }
        catch { /* storage unavailable - headers just won't persist */ }
        authChanged();
      };

      const triggerBodyEvent = (name: string, detail?: unknown) => {
        if (typeof htmx.trigger === "function") htmx.trigger(document.body, name, detail);
      };

      /** Drop expired entries; returns the live set. */
      const liveBpHeaders = (): Record<string, BpStoredHeader> => {
        const stored = readBpHeaders();
        const now = Math.floor(Date.now() / 1000);
        let changed = false;
        for (const [name, entry] of Object.entries(stored)) {
          if (entry && typeof entry.expires === "number" && entry.expires <= now) {
            delete stored[name];
            changed = true;
          }
        }
        if (changed) writeBpHeaders(stored);
        return stored;
      };

      const serviceIdForUrl = (url: string): string => {
        try { return serviceIdByOrigin[new URL(url, window.location.origin).origin] || ""; }
        catch { return ""; }
      };

      const originForServiceId = (id: string): string =>
        id ? (serviceOrigins[id] || unresolvedServiceOrigin) : "";

      const originFromAbsoluteUrl = (value: string | null | undefined): string => {
        try { return value ? new URL(value).origin : ""; }
        catch { return ""; }
      };

      const refreshUrlForHeader = (entry: BpStoredHeader): string => {
        if (!entry.refresh) return "";
        const base =
          serviceOrigins[entry.owner]
          || originFromAbsoluteUrl(entry.owner)
          || (entry.scope ? serviceOrigins[entry.scope] : "")
          || window.location.origin;
        try { return new URL(entry.refresh, base).href; }
        catch { return ""; }
      };

      const headerRefreshDue = (entry: BpStoredHeader, force: boolean): boolean => {
        if (!entry.refresh) return false;
        if (force) return true;
        if (typeof entry.expires !== "number") return false;
        const before = typeof entry.refreshBefore === "number"
          ? entry.refreshBefore
          : DEFAULT_HEADER_REFRESH_BEFORE_SECONDS;
        return entry.expires - Math.floor(Date.now() / 1000) <= before;
      };

      /** Refresh one managed header within five seconds; failures leave recovery to the caller. */
      const refreshStoredHeader = (name: string, entry: BpStoredHeader): Promise<boolean> => {
        const operation = async (): Promise<boolean> => {
        const latest = liveBpHeaders()[name];
        if (latest && latest.value !== entry.value) return true;
        const refreshUrl = refreshUrlForHeader(entry);
        if (!refreshUrl) return false;
        const previous = liveBpHeaders()[name] ?? entry;

        const headers: Record<string, string> = {
          "accept": "application/json",
          "content-type": "application/json"
        };
        attachBpHeaders(headers, refreshUrl, entry.owner);

        let response: Response;
        try {
          response = await fetch(refreshUrl, {
            method: "POST",
            mode: "cors",
            cache: "no-store",
            headers,
            signal: AbortSignal.timeout(5000),
            body: "{}"
          });
        } catch {
          return false;
        }

        applyBpHeaderDirectives(response, refreshUrl);
        const current = liveBpHeaders()[name];
        return response.ok
          && !!current
          && (current.value !== previous.value || current.expires !== previous.expires);
        };
        return navigator.locks ? navigator.locks.request(BP_HEADERS_KEY + ":refresh:" + name, operation) : operation();
      };

      const refreshStoredHeaders = async (force = false): Promise<boolean> => {
        const entries = Object.entries(liveBpHeaders()).filter(([, entry]) => headerRefreshDue(entry, force));
        if (entries.length === 0) return false;

        const results = await Promise.all(entries.map(([name, entry]) => refreshStoredHeader(name, entry)));
        return results.some(Boolean);
      };

      /** Coalesce concurrent auth recovery attempts; success means at least one header changed. */
      const refreshStoredHeadersOnce = (force = false): Promise<boolean> => {
        if (!headerRefreshInFlight) {
          headerRefreshInFlight = refreshStoredHeaders(force).finally(() => {
            headerRefreshInFlight = null;
          });
        }
        return headerRefreshInFlight;
      };

      const scheduleHeaderRefreshes = () => {
        headerRefreshTimers.forEach((timer) => window.clearTimeout(timer));
        headerRefreshTimers.clear();

        const nowMs = Date.now();
        for (const [name, entry] of Object.entries(readBpHeaders())) {
          if (!entry?.refresh || typeof entry.expires !== "number") continue;
          const before = typeof entry.refreshBefore === "number"
            ? entry.refreshBefore
            : DEFAULT_HEADER_REFRESH_BEFORE_SECONDS;
          const dueMs = (entry.expires - before) * 1000;
          const delay = Math.max(0, dueMs - nowMs, (headerRefreshRetryAt.get(name) ?? 0) - nowMs);
          headerRefreshTimers.set(name, window.setTimeout(() => {
            void refreshStoredHeader(name, entry)
              .then((refreshed) => {
                if (refreshed) headerRefreshRetryAt.delete(name);
                else headerRefreshRetryAt.set(name, Date.now() + HEADER_REFRESH_RETRY_MS);
              })
              .finally(scheduleHeaderRefreshes);
          }, delay));
        }
      };

      /** Attach stored headers to an outgoing request's header map. */
      const attachBpHeaders = (requestHeaders: Record<string, string>, requestUrl: string, explicitServiceId = "") => {
        const registeredServiceId = serviceIdForUrl(requestUrl);
        if (!registeredServiceId) return;
        const targetUrl = new URL(requestUrl, window.location.origin);
        const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(targetUrl.hostname);
        if (targetUrl.protocol !== "https:" && !(targetUrl.protocol === "http:" && loopback)) return;
        if (explicitServiceId) {
          explicitServiceId = serviceOrigins[explicitServiceId] ? explicitServiceId : serviceIdByOrigin[explicitServiceId] ?? "";
          if (!explicitServiceId) return;
          try {
            if (new URL(serviceOrigins[explicitServiceId]).origin !== targetUrl.origin) return;
          } catch { return; }
        }
        const targetServiceId = explicitServiceId || registeredServiceId;
        for (const [name, entry] of Object.entries(liveBpHeaders())) {
          if (!entry || typeof entry.value !== "string") continue;
          if (entry.scope && entry.scope !== targetServiceId && entry.scope !== targetUrl.origin) continue;
          if (Object.keys(requestHeaders).some(key => key.toLowerCase() === name.toLowerCase())) continue; // explicit wins
          requestHeaders[name] = entry.value;
        }
        const baggageName = Object.keys(requestHeaders).find((name) => name.toLowerCase() === "baggage") ?? "baggage";
        const members = (requestHeaders[baggageName] || "")
          .split(",")
          .map((member) => member.trim())
          .filter((member) => member && !member.startsWith("bp.session_id="));
        members.unshift(`bp.session_id=${sessionId}`);
        while (members.length > 64 || new TextEncoder().encode(members.join(",")).byteLength > 8192) members.pop();
        requestHeaders[baggageName] = members.join(",");
      };

      /**
       * Process BP-SetHeader / BP-RemoveHeader response headers.
       * Wire format: "Name=value; locked=true; expires=1735689600; scope=true"
       * Owner = the service that sent the response (locked headers can only be
       * overwritten or removed by their owner).
       */
      const applyBpHeaderDirectives = (response: Response | undefined, requestUrl: string) => {
        const setRaw = response?.headers?.get?.("bp-setheader");
        const removeRaw = response?.headers?.get?.("bp-removeheader");
        if (!setRaw && !removeRaw) return;

        // A responder is known by its service id AND its origin - owner checks
        // accept either, so entries stored before the service map knew this
        // service (owner = origin fallback) stay controllable by their owner.
        const responderOrigin = (() => {
          try { return new URL(requestUrl, window.location.origin).origin; } catch { return ""; }
        })();
        const responderId = serviceIdForUrl(requestUrl);
        if (!responderId) return;
        const responder = responderId || responderOrigin;
        const ownerMatches = (owner: string) =>
          (!!responderId && owner === responderId) || (!!responderOrigin && owner === responderOrigin);
        const stored = liveBpHeaders();
        let changed = false;

        if (setRaw) {
          // Multiple BP-SetHeader values arrive comma-joined via Headers.get().
          // Values (JWTs, etc.) contain no commas, so a comma followed by a
          // token= prefix is a safe directive boundary.
          for (const directive of setRaw.split(/,(?=\s*[^;,=]+=)/)) {
            const [pair, ...attrParts] = directive.split(";");
            const eq = (pair || "").indexOf("=");
            if (eq <= 0) continue;
            const name = pair.slice(0, eq).trim().toLowerCase();
            const value = pair.slice(eq + 1).trim();
            if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name)) continue;

            const existing = stored[name];
            if (existing && existing.locked && !ownerMatches(existing.owner)) continue;

            const attrs: Record<string, string> = {};
            for (const part of attrParts) {
              const aEq = part.indexOf("=");
              if (aEq <= 0) continue;
              attrs[part.slice(0, aEq).trim().toLowerCase()] = part.slice(aEq + 1).trim();
            }

            const rawScope = (attrs["scope"] || "").toLowerCase();
            const scope =
              rawScope === "true" ? responder
                : rawScope === "false" ? null
                  : attrs["scope"] || null;

            stored[name] = {
              value,
              owner: responder,
              locked: attrs["locked"] === "true",
              expires: attrs["expires"] ? Number(attrs["expires"]) || null : null,
              scope,
              refresh: attrs["refresh"] || null,
              refreshBefore: attrs["refreshbefore"] ? Number(attrs["refreshbefore"]) || null : null
            };
            changed = true;
          }
        }

        if (removeRaw) {
          for (const rawName of removeRaw.split(",")) {
            const name = rawName.trim().toLowerCase();
            const existing = stored[name];
            if (!existing) continue;
            if (existing.locked && !ownerMatches(existing.owner)) continue;
            delete stored[name];
            changed = true;
          }
        }

        if (changed) {
          writeBpHeaders(stored);
          scheduleHeaderRefreshes();
        }
      };

      const contentDispositionFilename = (value: string | null): string => {
        if (!value) return "";
        const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(value);
        if (utf8?.[1]) {
          try { return decodeURIComponent(utf8[1].trim().replace(/^"|"$/g, "")); } catch { return utf8[1].trim(); }
        }
        const simple = /filename=([^;]+)/i.exec(value);
        return simple?.[1]?.trim().replace(/^"|"$/g, "") || "";
      };

      const fallbackDownloadName = (url: string): string => {
        try {
          const name = new URL(url, window.location.origin).pathname.split("/").filter(Boolean).pop();
          return name || "download";
        } catch {
          return "download";
        }
      };

      const resolveDownloadUrl = (el: Element): string => {
        const context = serviceContextFor(el);
        const rawAttr = el.getAttribute(DOWNLOAD_ATTR);
        const rawHref = el.tagName === "A" ? (el.getAttribute("href") || "") : "";
        const raw = ((rawAttr ?? "").trim() || rawHref).trim();
        if (!raw) return "";
        if (isThisReference(raw)) return resolveThisServiceUrl(el, context);
        if (isRelativeServicePath(raw)) return context.origin ? context.origin + raw : raw;
        try { return new URL(raw, window.location.origin).href; } catch { return ""; }
      };

      const downloadBlob = async (el: Element) => {
        if (el.getAttribute("data-bp-download-loading") === "true") return;
        const url = resolveDownloadUrl(el);
        if (!url) return;
        el.setAttribute("data-bp-download-loading", "true");
        const headers: Record<string, string> = {
          Accept: el.getAttribute("hx-accept") || "application/octet-stream"
        };
        attachBpHeaders(headers, url);
        try {
          const response = await fetch(url, {
            method: "GET",
            mode: "cors",
            cache: "no-store",
            headers
          });
          applyBpHeaderDirectives(response, url);
          if (!response.ok) {
            renderRouteError(
              "Download Failed",
              `The download request failed with HTTP ${response.status}.`,
              { kind: "reload", label: "Reload" },
              el
            );
            return;
          }
          const blob = await response.blob();
          const objectUrl = URL.createObjectURL(blob);
          const anchor = document.createElement("a");
          anchor.href = objectUrl;
          anchor.download =
            contentDispositionFilename(response.headers.get("content-disposition"))
            || el.getAttribute("download")
            || fallbackDownloadName(url);
          document.body.appendChild(anchor);
          anchor.click();
          anchor.remove();
          window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        } catch {
          renderRouteError(
            "Download Failed",
            "The download request could not be completed.",
            { kind: "reload", label: "Reload" },
            el
          );
        } finally {
          el.removeAttribute("data-bp-download-loading");
        }
      };

      const bindDownload = (el: Element) => {
        if (!el.hasAttribute(DOWNLOAD_ATTR) || el.getAttribute("data-bp-download-bound") === "true") return;
        el.setAttribute("data-bp-download-bound", "true");
        el.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          void downloadBlob(el);
        });
        const trigger = (el.getAttribute("hx-trigger") || "").toLowerCase();
        if (trigger.split(/[,\s]+/).includes("load")) {
          window.setTimeout(() => void downloadBlob(el), 0);
        }
      };

      const clearAuthorizationHeader = () => {
        const stored = liveBpHeaders();
        if (!stored.authorization) return;
        delete stored.authorization;
        writeBpHeaders(stored);
        scheduleHeaderRefreshes();
      };

      scheduleHeaderRefreshes();

      const isLocalDevHost = () => {
        const host = window.location.hostname;
        return host === "localhost" || host === "127.0.0.1" || host === "::1";
      };

      const devReloadEnabled = () => {
        const raw = (shellRoot()?.getAttribute("data-bp-dev-reload") || "auto").toLowerCase();
        if (["false", "0", "no", "off"].includes(raw)) return false;
        if (["true", "1", "yes", "on"].includes(raw)) return true;
        return isLocalDevHost();
      };

      const activeRouteLink = () => {
        const path = tenantRoutePath(window.location.pathname);
        return routeLinks().find((link) => tenantRoutePath(link.getAttribute("href") || "/") === path) || null;
      };

      const currentServiceId = () =>
        mainOutlet()?.getAttribute("data-bp-service") || activeRouteLink()?.getAttribute("data-bp-service") || "";

      const currentRouteRequestUrl = () =>
        activeRouteLink()?.getAttribute("data-bp-route-request") || mainOutlet()?.getAttribute("hx-get") || "";

      const reloadCurrentRoute = (requestUrl?: string, source?: Element | null) => {
        const action = requestUrl || currentRouteRequestUrl();
        const outlet = mainOutlet();
        if (!action || !outlet) return;
        clearError();
        setLoading(hasLoaded());
        const routePath = source?.closest?.("[data-bp-route-link]")?.getAttribute("href")
          || activeRouteLink()?.getAttribute("href")
          || window.location.pathname + window.location.search;
        triggerShellLink(routePath, action, true);
      };

      const serviceHealthUrl = (serviceId: string) => {
        const origin = serviceId ? serviceOrigins[serviceId] : "";
        return origin ? trimTrailingSlashes(origin) + "/.well-known/bp/health" : "";
      };

      const checkServiceHealth = async (serviceId: string) => {
        const url = serviceHealthUrl(serviceId);
        if (!url) return false;
        const headers: Record<string, string> = { Accept: "application/json" };
        attachBpHeaders(headers, url, serviceId);
        try {
          const response = await fetch(url, {
            method: "GET",
            cache: "no-store",
            headers
          });
          return response.ok;
        } catch {
          return false;
        }
      };

      const devHealthState = new Map<string, { wasDown: boolean; polling: boolean }>();

      const scheduleDevServiceRecovery = (serviceId: string, requestUrl?: string, source?: Element | null, path = window.location.pathname) => {
        if (!devReloadEnabled() || !serviceId) return;
        const state = devHealthState.get(serviceId) || { wasDown: true, polling: false };
        state.wasDown = true;
        if (state.polling) {
          devHealthState.set(serviceId, state);
          return;
        }
        state.polling = true;
        devHealthState.set(serviceId, state);

        let attempts = 0;
        let sawUnhealthy = false;
        const poll = async () => {
          attempts += 1;
          const healthy = await checkServiceHealth(serviceId);
          if (healthy) {
            state.polling = false;
            state.wasDown = false;
            devHealthState.set(serviceId, state);
            if (sawUnhealthy && normalizePath(window.location.pathname) === normalizePath(path)) {
              reloadCurrentRoute(requestUrl, source);
            }
            return;
          }
          sawUnhealthy = true;
          if (attempts < 60) {
            window.setTimeout(poll, 750);
          } else {
            state.polling = false;
            devHealthState.set(serviceId, state);
          }
        };
        window.setTimeout(poll, 750);
      };

      const buildServiceRouteMap = (): ServiceRoute[] => {
        const routes: ServiceRoute[] = [];
        const addRoute = (tenantPathRaw: string, requestUrl: string, serviceId: string, kind?: "page" | "api", template?: string, methods?: string[], fixedParams?: Record<string, string>, baseUrl?: string) => {
          if ((!requestUrl && !template) || !serviceId) return;
          const origin = serviceOrigins[serviceId];
          if (!origin) return;
          try {
            const registered = new URL(origin);
            // Hosts reject service targets on the theme host, including template-only routes.
            if (registered.host.toLowerCase() === window.location.host.toLowerCase()) return;
            const tenantPath = tenantRoutePath(tenantPathRaw);
            let prefix = trimTrailingSlashes(registered.pathname);
            if (baseUrl) {
              const base = new URL(baseUrl);
              if (base.origin !== registered.origin || base.username || base.password || base.search || base.hash) return;
              prefix = trimTrailingSlashes(base.pathname);
            } else if (requestUrl && template) {
              const request = new URL(requestUrl);
              if (request.origin !== registered.origin) return;
              const count = template.split("/").filter(Boolean).length;
              const segments = request.pathname.split("/").filter(Boolean);
              const suffix = count ? "/" + segments.slice(-count).join("/") : "/";
              if (!patternValues(template, suffix)) return;
              prefix = "/" + segments.slice(0, segments.length - count).join("/");
              prefix = trimTrailingSlashes(prefix);
            }
            const publishedPath = requestUrl ? new URL(requestUrl).pathname : "";
            const tenantNames = new Set(tenantPath.split("/").flatMap(part => part.startsWith(":") ? [part.slice(1)] : /^\{[^}]+\}$/.test(part) ? [part.slice(1, -1)] : []));
            const inferredTemplate = publishedPath.split("/").map(part => {
              let decoded: string; try { decoded = decodeURIComponent(part); } catch { return part; }
              const name = decoded.startsWith(":") ? decoded.slice(1) : /^\{[^}]+\}$/.test(decoded) ? decoded.slice(1, -1) : "";
              return tenantNames.has(name) ? ":" + name : part;
            }).join("/");
            const servicePath = normalizePath(template ? prefix + template : inferredTemplate);
            routes.push({ tenantPath, servicePath, serviceRelativePath: template, serviceOrigin: registered.origin, serviceId, kind, methods, fixedParams });
          } catch { /* skip invalid */ }
        };
        configuredRoutes().forEach((route) => addRoute(route.href || "/", route.requestUrl || "", route.serviceId || "", route.kind, route.servicePath, route.methods, route.fixedParams, route.serviceBaseUrl));
        routeLinks().forEach((link) => {
          if (shellRoot()?.hasAttribute("data-bp-navigation-url")) return;
          const href = link.getAttribute("href") || "/";
          const serviceId = link.getAttribute("data-bp-service") || "";
          if (routes.some(route => route.tenantPath === tenantRoutePath(href) && route.serviceId === serviceId)) return;
          addRoute(
            link.getAttribute("href") || "/",
            link.getAttribute("data-bp-route-request") || "",
            link.getAttribute("data-bp-service") || "",
            "page"
          );
        });
        // Keep metadata order stable; matching precedence is resolved below.
        routes.sort((a, b) => b.servicePath.length - a.servicePath.length);
        return routes;
      };

      // Match complete templates, then fill the opposite path with the same values.
      // A parent endpoint never implies that arbitrary child endpoints are mounted.
      const patternValues = (template: string, path: string): Record<string, string> | null => {
        const names = normalizePath(template).split("/");
        const values = normalizePath(path).split("/");
        if (names.length !== values.length) return null;
        const params: Record<string, string> = Object.create(null);
        for (let index = 0; index < names.length; index++) {
          const name = names[index].startsWith(":") ? names[index].slice(1)
            : /^\{[^}]+\}$/.test(names[index]) ? names[index].slice(1, -1) : null;
          if (name) {
            if (!values[index]) return null;
            try { params[name] = decodeURIComponent(values[index]); } catch { return null; }
          } else {
            try { if (decodeURIComponent(names[index]) !== decodeURIComponent(values[index])) return null; } catch { return null; }
          }
        }
        return params;
      };
      const fillPattern = (template: string, params: Record<string, string>): string | null => {
        let missing = false;
        const path = template.split("/").map(part => {
          const name = part.startsWith(":") ? part.slice(1) : /^\{[^}]+\}$/.test(part) ? part.slice(1, -1) : null;
          if (!name) return part;
          if (params[name] === undefined) { missing = true; return ""; }
          return encodeURIComponent(params[name]);
        }).join("/");
        return missing ? null : normalizePath(path);
      };
      const resolveRoutePattern = (route: ServiceRoute, path: string, fromService: boolean, relativeService = false) => {
        const template = fromService ? relativeService ? route.serviceRelativePath ?? route.servicePath : route.servicePath : route.tenantPath;
        const params = patternValues(template, path);
        if (!params) return null;
        const uiParams = new Set(route.tenantPath.split("/").flatMap(part => part.startsWith(":") ? [part.slice(1)] : /^\{[^}]+\}$/.test(part) ? [part.slice(1, -1)] : []));
        if (fromService && Object.entries(route.fixedParams ?? {}).some(([name, value]) =>
          !uiParams.has(name) && params[name] !== undefined && params[name] !== value)) return null;
        const values = { ...route.fixedParams, ...params };
        const servicePath = fillPattern(route.servicePath, values);
        const tenantPath = fillPattern(route.tenantPath, values);
        const specificity = template.split("/").map(part => part.startsWith(":") || /^\{[^}]+\}$/.test(part) ? 1 : 0);
        return servicePath && tenantPath ? { route: { ...route, servicePath, tenantPath }, suffix: "", specificity } : null;
      };
      const mostSpecificMatches = <T extends { specificity: number[] }>(matches: T[]): T[] => {
        if (!matches.length) return [];
        const compare = (left: number[], right: number[]): number => {
          for (let index = 0; index < Math.max(left.length, right.length); index++) {
            const difference = (left[index] ?? 0) - (right[index] ?? 0);
            if (difference) return difference;
          }
          return 0;
        };
        const best = matches.reduce((best, match) => compare(match.specificity, best) < 0 ? match.specificity : best, matches[0].specificity);
        return matches.filter(match => compare(match.specificity, best) === 0);
      };
      const serviceRouteKind = (route: ServiceRoute) => route.kind ?? (route.tenantPath.startsWith("/_bp/") ? "api" : "page");
      type RouteMatch = NonNullable<ReturnType<typeof resolveRoutePattern>>;
      const uniqueRouteMatch = (matches: RouteMatch[], keyFor: (route: ServiceRoute) => string): RouteMatch | null => {
        const best = mostSpecificMatches(matches);
        const unique = new Map(best.map(match => [keyFor(match.route), match]));
        if (unique.size !== 1) return null;
        const match = [...unique.values()][0];
        if (best.length === 1 || serviceRouteKind(match.route) !== "api") return match;

        // Keep every method declared for this concrete API destination.
        const siblings = best.map(candidate => candidate.route).filter(route =>
          serviceRouteKind(route) === "api" && route.serviceOrigin === match.route.serviceOrigin
          && route.servicePath === match.route.servicePath);
        const methods = siblings.every(route => route.methods !== undefined)
          ? [...new Set(siblings.flatMap(route => route.methods ?? []))]
          : undefined;
        return { ...match, route: { ...match.route, methods } };
      };
      const matchServiceRoute = (serviceId: string, path: string, kind: "page" | "api" = "page", origin?: string, includeNonGetRoot = false): { route: ServiceRoute; suffix: string } | null => {
        const matches = buildServiceRouteMap().filter(route => (!serviceId || route.serviceId === serviceId)
          && (!origin || new URL(route.serviceOrigin).origin === origin)
          && serviceRouteKind(route) === kind
          && (kind !== "page" || !route.methods || route.methods.includes("GET") || (includeNonGetRoot && route.tenantPath === "/")))
          .flatMap(route => { const resolved = resolveRoutePattern(route, path, true, !origin) ?? (!origin ? resolveRoutePattern(route, path, true) : null); return resolved ? [resolved] : []; });
        return uniqueRouteMatch(matches, route => `${route.serviceId}\0${route.tenantPath}`);
      };
      const matchTenantRoute = (path: string): { route: ServiceRoute; suffix: string } | null => {
        const matches = buildServiceRouteMap().flatMap(route => {
          const match = resolveRoutePattern(route, path, false);
          return match ? [match] : [];
        });
        return uniqueRouteMatch(matches, route => `${route.serviceId}\0${route.tenantPath}\0${route.servicePath}`);
      };

      const tenantUrlForServiceUrl = (value: string, serviceId = "", includeNonGetRoot = false): string => {
        try {
          const url = new URL(value, window.location.origin);
          const tenantMatch = url.origin === window.location.origin ? matchTenantRoute(url.pathname) : null;
          if (tenantMatch) {
            return tenantMatch.route.tenantPath + url.search + url.hash;
          }
          const match = matchServiceRoute(serviceId, url.pathname, "page", url.origin, includeNonGetRoot) || matchServiceRoute(serviceId, url.pathname, "api", url.origin);
          if (!match) return value;
          return match.route.tenantPath + url.search + url.hash;
        } catch {
          return value;
        }
      };

      const serviceUrlForTenantUrl = (value: string): string => {
        try {
          const url = new URL(value, window.location.origin);
          const match = matchTenantRoute(url.pathname);
          if (!match) return value;
          return match.route.serviceOrigin + match.route.servicePath + url.search + url.hash;
        } catch {
          return value;
        }
      };

      let navigationPending: Promise<void> | null = null;
      let navigationGeneration = 0;
      let navigationHeaderState = "";
      let navigationCommittedHeaderState = "";
      let navigationCommittedAuthorization: string | undefined;
      let navigationCommittedPrincipal: string | null | undefined;
      const invalidateNavigationContent = () => {
        mainRequestGeneration++;
        mainPendingGeneration = undefined;
        const main = mainOutlet();
        main?.removeAttribute("data-bp-loaded");
        main?.removeAttribute("hx-get");
        main?.removeAttribute("hx-trigger");
        main?.replaceChildren();
      };
      const refreshNavigation = (): Promise<void> => {
        const root = shellRoot();
        const endpoint = root?.getAttribute("data-bp-navigation-url");
        if (!root || !endpoint) return Promise.resolve();
        const generation = ++navigationGeneration;
        const headerState = JSON.stringify(liveBpHeaders());
        const changed = navigationHeaderState !== headerState;
        navigationHeaderState = headerState;
        if (changed) {
          root.setAttribute("data-bp-routes", "[]");
          for (const id of ["bp-nav-desktop", "bp-nav-mobile"]) document.getElementById(id)?.replaceChildren();
        }
        const navigationUrl = new URL(endpoint, window.location.origin);
        // The theme verifies user access tokens too. Never forward refresh credentials or
        // service-scoped headers, and never send a token to an arbitrary configured URL.
        if (navigationUrl.origin !== window.location.origin || navigationUrl.pathname !== "/.well-known/bp/theme/navigation") return Promise.resolve();
        const headers: Record<string, string> = { Accept: "application/json", "HX-Current-URL": window.location.href };
        const authorization = liveBpHeaders().authorization;
        const secure = navigationUrl.protocol === "https:" || (navigationUrl.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(navigationUrl.hostname));
        if (secure && authorization && (!authorization.scope || authorization.scope === navigationUrl.origin)) headers.Authorization = authorization.value;
        const pending = (async () => {
          try {
            const response = await fetch(navigationUrl.href, { headers, cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(5000) });
            if (!response.ok) throw new Error("Navigation unavailable");
            const projection = await response.json();
            if (generation !== navigationGeneration || headerState !== JSON.stringify(liveBpHeaders())) return;
            if (!Array.isArray(projection.routes)) throw new Error("Invalid navigation projection");
            root.setAttribute("data-bp-routes", JSON.stringify(projection.routes));
            for (const [id, key] of [["bp-nav-desktop", "desktop"], ["bp-nav-mobile", "mobile"]]) {
              const nav = document.getElementById(id);
              if (!nav || typeof projection[key] !== "string") continue;
              nav.innerHTML = projection[key];
              htmx.process(nav);
              initializeBpElements(nav);
            }
            const authorizationState = JSON.stringify(authorization ?? null);
            const principal = typeof projection.principal === "string" ? projection.principal : projection.authenticated ? undefined : null;
            const identityChanged = navigationCommittedAuthorization !== undefined && (
              principal !== undefined && navigationCommittedPrincipal !== undefined
                ? principal !== navigationCommittedPrincipal
                : authorizationState !== navigationCommittedAuthorization
            );
            const wasLoaded = hasLoaded();
            const fallback = resolveRootFallback(window.location.pathname + window.location.search + window.location.hash);
            const route = configuredRouteFor(window.location.pathname);
            if (identityChanged || !fallback && !route) invalidateNavigationContent();
            navigationCommittedHeaderState = headerState;
            navigationCommittedAuthorization = authorizationState;
            navigationCommittedPrincipal = principal;
            setActiveRoute(window.location.pathname);
            if (!fallback && !route) {
              // This also invalidates an initial request that has not swapped yet.
              if (!wasLoaded && !projection.authenticated && root.getAttribute("data-bp-login-url")) {
                window.setTimeout(() => {
                  if (generation === navigationGeneration && headerState === JSON.stringify(liveBpHeaders())) loadLoginIntoShell(root.getAttribute("data-bp-login-url") || "");
                }, 0);
              } else {
                renderRouteError("Access denied", "This page is unavailable or you do not have permission to access it.",
                  !projection.authenticated && root.getAttribute("data-bp-login-url") ? { kind: "login", label: "Sign in" } : undefined, undefined);
              }
            } else if (hasLoaded()) {
              const main = mainOutlet();
              if (main) {
                const blocked = Array.from(main.querySelectorAll("[data-bp-route-error]"));
                for (const element of blocked) element.removeAttribute("data-bp-route-error");
                resolveServiceLinks(main, false);
                for (const element of blocked) if (!element.hasAttribute("data-bp-route-error")) htmx.process(element);
              }
            } else if (mainPendingGeneration !== mainRequestGeneration && !mainOutlet()?.getAttribute("hx-get")) {
              // Schedule after the projection commits; templates use its current route map.
              window.setTimeout(() => {
                if (generation === navigationGeneration && headerState === JSON.stringify(liveBpHeaders())) {
                  triggerShellLink(fallback?.tenantUrl ?? window.location.pathname + window.location.search + window.location.hash, fallback?.requestUrl, true);
                }
              }, 0);
            }
          } catch {
            if (generation === navigationGeneration) {
              root.setAttribute("data-bp-routes", "[]");
              for (const id of ["bp-nav-desktop", "bp-nav-mobile"]) document.getElementById(id)?.replaceChildren();
              if (headerState !== navigationCommittedHeaderState || !hasLoaded()) invalidateNavigationContent();
              if (!hasLoaded() && !mainOutlet()?.getAttribute("hx-get")) {
                replaceMainWithError("Navigation unavailable", "Try again to load this page.", { kind: "navigation-retry", label: "Retry" }, window.location.pathname);
              }
              setLoading(false);
            }
          } finally {
            if (generation === navigationGeneration) navigationPending = null;
          }
        })();
        navigationPending = pending;
        return pending;
      };
      document.body.addEventListener("bp:fragments-changed", () => { void refreshNavigation(); });
      document.body.addEventListener("bp:menu-changed", () => { void refreshNavigation(); });
      window.addEventListener("storage", event => {
        if (event.key === BP_HEADERS_KEY) triggerBodyEvent("bp:fragments-changed");
      });

      const triggerShellLink = (tenantUrl: string, serviceUrl?: string, replace = false) => {
        if (navigationPending) {
          const authState = JSON.stringify(liveBpHeaders());
          void navigationPending.then(() => {
            if (authState === JSON.stringify(liveBpHeaders())) triggerShellLink(tenantUrl, serviceUrl, replace);
          });
          return;
        }
        try {
          const fallback = resolveRootFallback(tenantUrl);
          const resolved = fallback?.tenantUrl ?? navigationUrl(tenantUrl);
          if (resolved !== tenantUrl) { tenantUrl = resolved; serviceUrl = fallback?.requestUrl; }
          const destination = new URL(tenantUrl, window.location.origin);
          if (destination.origin !== window.location.origin) return;
          tenantUrl = destination.pathname + destination.search + destination.hash;
        } catch { return; }
        serviceUrl ??= serviceUrlForTenantUrl(tenantUrl);
        if (shellRoot()?.hasAttribute("data-bp-navigation-url") && new URL(serviceUrl, window.location.origin).origin === window.location.origin) {
          renderRouteError("Access denied", "This page is unavailable or you do not have permission to access it.", undefined, undefined);
          return;
        }
        const link = document.createElement("a");
        link.href = tenantUrl;
        link.setAttribute("hx-get", serviceUrl);
        const match = matchTenantRoute(new URL(tenantUrl, window.location.origin).pathname);
        if (match) {
          const target = new URL(serviceUrl, window.location.origin);
          const matchedTarget = new URL(serviceUrlForTenantUrl(tenantUrl), window.location.origin);
          if (target.origin === matchedTarget.origin && target.pathname === matchedTarget.pathname) {
            link.setAttribute("data-bp-service", match.route.serviceId);
          }
        }
        link.setAttribute("hx-trigger", "load");
        link.setAttribute("hx-target", "#bp-main");
        link.setAttribute("hx-swap", "innerHTML");
        link.setAttribute("hx-sync", "#bp-main:replace");
        link.setAttribute(replace ? "hx-replace-url" : "hx-push-url", tenantUrl);
        link.setAttribute("data-bp-no-route", "");
        link.hidden = true;
        const cleanup = () => link.remove();
        link.addEventListener("htmx:afterRequest", cleanup, { once: true });
        document.body.appendChild(link);
        htmx.process(link);
        window.setTimeout(cleanup, 30000);
      };

      const rootFallbackRoute = () => {
        const routes = configuredRoutes();
        const loginUrl = shellRoot()?.getAttribute("data-bp-login-url");
        const authServiceIds = new Set([
          shellRoot()?.getAttribute("data-bp-auth-service"),
          ...routes.filter((route) => loginUrl && (route.requestUrl === loginUrl || route.href === loginUrl)).map((route) => route.serviceId)
        ].filter(Boolean));
        const isSafeRootRoute = (route: ConfiguredRoute) => {
          if (!route.href || !route.requestUrl || !isGetPageRoute(route) || authServiceIds.has(route.serviceId)) return false;
          const matchingRoutes = routes.filter(candidate => tenantRoutePath(candidate.href || "/") === tenantRoutePath(route.href!));
          if (shellRoot()?.hasAttribute("data-bp-navigation-url") && !matchingRoutes.some(candidate => isGetPageRoute(candidate) && candidate.requestUrl === route.requestUrl)) return false;
          if (matchingRoutes.length && !matchingRoutes.some(isGetPageRoute)) return false;
          try {
            const pattern = route.href.split(/[?#]/, 1)[0];
            if (pattern.split("/").some(segment => /^[:*]/.test(segment) || /^\{[^}]+\}$/.test(segment))) return false;
            const tenantUrl = new URL(route.href, window.location.origin);
            const requestUrl = new URL(route.requestUrl, window.location.origin);
            if (normalizePath(tenantUrl.pathname) === "/" || /(^|\/)[:*]/.test(tenantUrl.pathname)) return false;
            if (route.requestUrl === loginUrl || route.href === loginUrl) return false;
            // ponytail: name heuristic only for the initial fallback; prefer explicit service metadata when available.
            return !/(^|[./_-])(auth|authentication|identity|login|logout|sign[-_]?in|sign[-_]?out)(?=$|[./_-])/i.test(
              [route.serviceId, tenantUrl.pathname, requestUrl.hostname, requestUrl.pathname].join("/")
            );
          } catch { return false; }
        };
        const menuRoute = routeLinks().filter((link) => !link.closest("[hidden]")).map((link) => ({
          href: link.getAttribute("href") || "",
          requestUrl: link.getAttribute("data-bp-route-request") || "",
          serviceId: link.getAttribute("data-bp-service") || ""
        })).find(isSafeRootRoute);
        const fallback = menuRoute ?? routes.find(isSafeRootRoute);
        return fallback;
      };

      const mergeUrlParameters = (destination: URL, incoming: URL): URL => {
        for (const key of new Set(incoming.searchParams.keys())) destination.searchParams.delete(key);
        for (const [key, value] of incoming.searchParams) destination.searchParams.append(key, value);
        if (incoming.hash) destination.hash = incoming.hash;
        return destination;
      };

      // Keep browser and service destinations together so every root entry point
      // preserves request-only defaults without copying them into history.
      const resolveRootFallback = (value: string): { tenantUrl: string; requestUrl: string } | null => {
        // Recognize non-GET root aliases only to select a valid GET landing page.
        const url = new URL(tenantUrlForServiceUrl(value, "", true), window.location.origin);
        if (url.origin !== window.location.origin || normalizePath(url.pathname) !== "/" || configuredRouteFor("/")) return null;
        const fallback = rootFallbackRoute();
        if (!fallback?.href || !fallback.requestUrl) return null;
        const destination = mergeUrlParameters(new URL(fallback.href, window.location.origin), url);
        const tenantUrl = tenantUrlForServiceUrl(destination.pathname + destination.search + destination.hash);
        const request = mergeUrlParameters(new URL(fallback.requestUrl, window.location.origin), new URL(tenantUrl, window.location.origin));
        return { tenantUrl, requestUrl: request.href };
      };

      const navigationUrl = (value: string): string => resolveRootFallback(value)?.tenantUrl ?? tenantUrlForServiceUrl(value);

      const tenantUrlWithGetValues = (value: string, body: FormData | URLSearchParams | null | undefined): string => {
        const destination = new URL(value, window.location.origin);
        const incoming = new URL(window.location.origin);
        for (const [key, entry] of body ?? []) incoming.searchParams.append(key, String(entry));
        mergeUrlParameters(destination, incoming);
        return destination.pathname + destination.search + destination.hash;
      };

      const redirectMissingRoot = () => {
        const fallback = resolveRootFallback(window.location.pathname + window.location.search + window.location.hash);
        if (fallback) triggerShellLink(fallback.tenantUrl, fallback.requestUrl, true);
      };

      // Survive full-page HX-Redirects without persisting credentials. A successful
      // main swap ends a chain; the expiry also permits a later explicit retry.
      const redirectChainKey = "bp:redirect-chain";
      let redirectChain: { paths: string[]; time: number } = { paths: [], time: 0 };
      try { redirectChain = JSON.parse(sessionStorage.getItem(redirectChainKey) || "null") || redirectChain; } catch { /* storage unavailable */ }
      const clearRedirectChain = () => {
        redirectChain = { paths: [], time: 0 };
        try { sessionStorage.removeItem(redirectChainKey); } catch { /* storage unavailable */ }
      };
      const allowRedirect = (ctx: any, destination: string, credentialsChanged: boolean): boolean => {
        const url = new URL(destination, window.location.origin);
        if (url.origin !== window.location.origin) return true;
        const path = url.pathname + url.search; // a fragment cannot change a service response
        const source = new URL(tenantUrlForServiceUrl(ctx.request.action), window.location.origin);
        const sourcePath = source.pathname + source.search;
        if (credentialsChanged || !Array.isArray(redirectChain.paths) || Date.now() - redirectChain.time > 10000) clearRedirectChain();
        const self = ctx.request.method.toUpperCase() === "GET" && source.origin === url.origin && sourcePath === path;
        if (!credentialsChanged && (self || redirectChain.paths.includes(path) || redirectChain.paths.length >= 8)) {
          clearRedirectChain();
          renderRouteError("Redirect loop", "This page redirects back to a page that is already being loaded. Check the app's landing route and service redirect configuration.", undefined, ctx.sourceElement);
          setLoading(false);
          return false;
        }
        redirectChain = { paths: [...new Set([...redirectChain.paths, sourcePath, path])], time: Date.now() };
        try { sessionStorage.setItem(redirectChainKey, JSON.stringify(redirectChain)); } catch { /* in-memory protection remains */ }
        return true;
      };

      interface BpElementConfig {
        ignore?: boolean;
        preload?: boolean;
        rewrite?: boolean;
        service?: string;
      }

      const applyConfigToken = (cfg: BpElementConfig, token: string) => {
        const trimmed = token.trim();
        if (!trimmed) return;

        const eqIdx = trimmed.indexOf("=");
        const rawKey = eqIdx === -1 ? trimmed : trimmed.slice(0, eqIdx).trim();
        const rawValue = eqIdx === -1 ? "" : trimmed.slice(eqIdx + 1).trim();

        if (!rawKey) return;
        if (rawKey === "ignore") {
          cfg.ignore = true;
          return;
        }

        const negative = rawKey.startsWith("no-");
        const key = negative ? rawKey.slice(3) : rawKey;
        const value = negative
          ? false
          : eqIdx === -1
            ? true
            : !["false", "0", "no", "off"].includes(rawValue.toLowerCase());

        if (key === "preload") cfg.preload = Boolean(value);
        else if (key === "rewrite") cfg.rewrite = Boolean(value);
        else if (key === "service" && eqIdx !== -1 && rawValue) cfg.service = rawValue;
      };

      const parseConfigAttr = (cfg: BpElementConfig, raw: string | null) => {
        if (!raw) return;
        raw.split(";").forEach((token) => applyConfigToken(cfg, token));
      };

      const bpConfigFor = (el: Element): BpElementConfig => {
        const chain: Element[] = [];
        let current: Element | null = el;
        while (current) {
          chain.unshift(current);
          current = current.parentElement;
        }

        const cfg: BpElementConfig = {};
        for (const node of chain) {
          parseConfigAttr(cfg, node.getAttribute("data-bp-config"));
          parseConfigAttr(cfg, node.getAttribute("bp-config"));
        }
        return cfg;
      };

      const serviceIdAttr = (el: Element | null | undefined): string => {
        if (!el) return "";
        return (
          el.getAttribute("bp-service-id") ||
          el.getAttribute("data-bp-service-id") ||
          el.getAttribute("data-bp-service") ||
          ""
        );
      };

      const serviceContextFor = (
        el: Element | null | undefined,
        fallbackServiceId = ""
      ): { id: string; origin: string } => {
        const cfgServiceId = el ? bpConfigFor(el).service || "" : "";
        const ownerEl = el?.closest?.("[bp-service-id], [data-bp-service-id], [data-bp-service]") || null;
        const id = cfgServiceId || serviceIdAttr(ownerEl) || fallbackServiceId;
        return { id, origin: id ? originForServiceId(id) : "" };
      };

      const explicitServiceContextFor = (
        el: Element | null | undefined
      ): { id: string; origin: string } => {
        const cfgServiceId = el ? bpConfigFor(el).service || "" : "";
        const explicitEl = el?.closest?.("[bp-service-id], [data-bp-service-id]") || null;
        const id = cfgServiceId || serviceIdAttr(explicitEl);
        return { id, origin: id ? originForServiceId(id) : "" };
      };

      const isDisabledControl = (el: Element) => !!el.closest("[disabled], [aria-disabled='true'], .disabled");

      const isPreloadableAnchor = (el: Element) => {
        if (el.tagName !== "A") return false;
        if (isDisabledControl(el)) return false;
        const href = el.getAttribute("href") || "";
        if (!href || href.startsWith("#")) return false;
        if (href.startsWith("mailto:") || href.startsWith("tel:") || href.startsWith("javascript:")) return false;
        const target = el.getAttribute("target");
        if (target && target !== "_self") return false;
        return !el.hasAttribute("download");
      };

      const isRelativeServicePath = (value: string | null | undefined) => {
        const trimmed = (value || "").trim();
        return trimmed.startsWith("/") && !trimmed.startsWith("//");
      };

      const isThisReference = (value: string | null | undefined) =>
        (value || "").trim().toLowerCase() === "this";

      const resolveThisServiceUrl = (
        el: Element,
        context: { id: string; origin: string }
      ) => {
        const explicitContext = explicitServiceContextFor(el);
        const routeMatch = matchTenantRoute(window.location.pathname);
        if (routeMatch && (!explicitContext.id || explicitContext.id === routeMatch.route.serviceId)) {
          return routeMatch.route.serviceOrigin + routeMatch.route.servicePath + window.location.search;
        }
        // A foreign fragment must declare its service action explicitly.
        if (explicitContext.origin) return "";

        const serviceOrigin = context.origin;
        if (serviceOrigin) {
          return serviceOrigin + window.location.pathname + window.location.search;
        }

        const requestUrl = currentRouteRequestUrl();
        if (requestUrl) {
          try {
            const resolved = new URL(requestUrl, serviceOrigin || window.location.origin);
            if (resolved.origin !== window.location.origin || !serviceOrigin) return resolved.href;
            return serviceOrigin + resolved.pathname + resolved.search;
          } catch {
            if (isRelativeServicePath(requestUrl) && serviceOrigin) return serviceOrigin + requestUrl.trim();
          }
        }
        return "";
      };

      const pendingLoginForms = new WeakSet<HTMLFormElement>();
      (window as any).bpLoginSubmit = async (event: SubmitEvent) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const form = event.currentTarget as HTMLFormElement | null;
        if (!form || pendingLoginForms.has(form)) return false;
        const errEl = document.getElementById("bp-login-error");
        if (errEl) errEl.classList.add("d-none");
        const fd = new FormData(form);
        const queryNext = new URLSearchParams(window.location.search).get("next");
        if (!fd.get("next") && queryNext) fd.set("next", queryNext);
        const context = serviceContextFor(form);
        const rawAction = form.getAttribute("hx-post") || form.getAttribute("action") || "this";
        const action = isThisReference(rawAction)
          ? resolveThisServiceUrl(form, context)
          : new URL(rawAction, context.origin || window.location.origin).href;
        const headers: Record<string, string> = {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded"
        };
        attachBpHeaders(headers, action, context.id);
        pendingLoginForms.add(form);
        try {
          let responseUrl = action;
          let response = await fetch(action, {
            method: "POST",
            mode: "cors",
            credentials: "include",
            headers,
            body: new URLSearchParams(fd as any)
          });
          let body: any = await response.json().catch(() => null);
          if (!response.ok || body?.status !== "ok") throw new Error(body?.message || "Login failed (HTTP " + response.status + ")");
          if (!form.isConnected) return false;
          if (body.challenge) {
            const challenge = body.challenge;
            const endpoint = form.dataset.factorEndpoint ? new URL(form.dataset.factorEndpoint, action) : null;
            if (!endpoint || endpoint.origin !== new URL(action).origin || serviceIdForUrl(endpoint.href) !== context.id) throw new Error("The login view has an invalid verification endpoint.");
            const proof = await factorDialog({ ...challenge, purpose: "login" });
            if (!proof) throw new Error("Sign-in verification cancelled.");
            if (!form.isConnected) return false;
            responseUrl = endpoint.href;
            const completionHeaders: Record<string, string> = { Accept: "application/json", "Content-Type": "application/json" };
            attachBpHeaders(completionHeaders, responseUrl, context.id);
            response = await fetch(responseUrl, {
              method: "POST", mode: "cors", credentials: "include", redirect: "error", headers: completionHeaders,
              body: JSON.stringify({ action: "login.complete", id: challenge.id, secret: challenge.secret, next: String(fd.get("next") || ""), ...proof })
            });
            body = await response.json().catch(() => null);
            if (!response.ok || body?.status !== "ok" || body.challenge) throw new Error(body?.message || "Sign-in verification failed. Try signing in again.");
          }
          if (!form.isConnected) return false;
          applyBpHeaderDirectives(response, responseUrl);
          const hxTrigger = response.headers.get("HX-Trigger");
          if (hxTrigger) {
            try {
              const parsed = JSON.parse(hxTrigger);
              for (const name of Object.keys(parsed)) htmx.trigger(document.body, name, parsed[name]);
            } catch {
              for (const name of hxTrigger.split(",").map((value) => value.trim()).filter(Boolean)) {
                htmx.trigger(document.body, name);
              }
            }
          }
          if (Array.isArray(body.recoveryCodes) && body.recoveryCodes.length) await showLoginRecoveryCodes(body.recoveryCodes);
          if (form.isConnected) {
            const requested = response.headers.get("HX-Redirect") || String(fd.get("next") || "/");
            let destination = "/";
            try {
              const url = new URL(requested, window.location.origin);
              if (url.origin === window.location.origin) destination = url.pathname + url.search + url.hash;
            } catch { /* Use the app root when the target is malformed. */ }
            triggerShellLink(destination, undefined, true);
          }
        } catch (error) {
          if (errEl) {
            errEl.textContent = error instanceof Error ? error.message : "Login failed. Service unavailable.";
            errEl.classList.remove("d-none");
          }
        } finally { pendingLoginForms.delete(form); }
        return false;
      };

      const applyPreloadConfig = (el: Element, cfg: BpElementConfig) => {
        if (isDisabledControl(el)) {
          const hadPreload = el.hasAttribute("hx-preload");
          el.removeAttribute("hx-preload");
          return hadPreload;
        }
        if (!isPreloadableAnchor(el)) return false;
        if (cfg.preload === false) {
          if (!el.hasAttribute("hx-preload")) return false;
          el.removeAttribute("hx-preload");
          return true;
        }
        if (!el.hasAttribute("hx-preload")) {
          el.setAttribute("hx-preload", "mouseover");
          return true;
        }
        return false;
      };

      /**
       * Bind passive, short-lived prefetching to an eligible link.
       * Auth destinations and disabled controls are excluded. No response
       * directives or redirects are followed until explicit activation.
       */
      const bindBpPreload = (el: Element) => {
        if (!isPreloadableAnchor(el)) return;
        if (!el.hasAttribute("hx-preload")) return;
        if (el.hasAttribute("data-bp-preload-bound")) return;

        const preload = () => {
          if (!el.hasAttribute("hx-preload") || !isPreloadableAnchor(el)) return;
          const hxGet = el.getAttribute("hx-get");
          if (!hxGet) return;
          const action = new URL(hxGet, window.location.href).href.replace(/#.*$/, "");
          const origin = new URL(action).origin;
          if (!serviceIdForUrl(action) || origin === window.location.origin) return;
          // Auth GETs can start login/logout flows: only explicit activation may issue them.
          const loginUrl = shellRoot()?.getAttribute("data-bp-login-url");
          if (loginUrl && origin === new URL(loginUrl, window.location.origin).origin) return;
          const headerState = JSON.stringify(liveBpHeaders());

          const state = (el as any)._htmx ?? ((el as any)._htmx = {});
          if (state.preload?.action === action && state.preload.headerState === headerState && Date.now() < state.preload.expiresAt) return;

          const headers: Record<string, string> = { Accept: "text/html; mode=page" };
          attachBpHeaders(headers, action);
          const entry = state.preload = {
            prefetch: fetch(action, {
              method: "GET",
              mode: "cors",
              cache: "no-store",
              redirect: "manual",
              headers
            }),
            action,
            headerState,
            expiresAt: Date.now() + 5000
          };

          const discard = () => { if (state.preload === entry) delete state.preload; };
          entry.prefetch.then((response: Response) => { if (!response.ok) discard(); }, discard);
        };

        el.addEventListener("mouseover", preload, { passive: true });
        el.addEventListener("focusin", preload, { passive: true });
        el.setAttribute("data-bp-preload-bound", "");
      };

      // -- Service link resolution --

      // Keep service-rendered HTMX requests in their lane. Content may replace
      // #bp-main or content-owned overlays; fragments may only replace themselves
      // or descendants inside their own fragment container.
      const sourceLaneRoot = (el: Element | null): Element | null => {
        if (!el) return null;
        return el.closest("[data-bp-fragment]") || el.closest("#bp-main");
      };

      const isContentOwnedTarget = (target: Element) =>
        !!target.closest("[data-bp-content-owned='true']");

      const targetWithinLane = (source: Element | null, target: Element | null): boolean => {
        if (!source || !target) return false;
        const lane = sourceLaneRoot(source);
        if (!lane) return true;
        if (lane.hasAttribute("data-bp-fragment")) {
          return target === lane || lane.contains(target);
        }
        if (lane.id === "bp-main") {
          return target === lane || lane.contains(target) || isContentOwnedTarget(target);
        }
        return false;
      };

      const resolvePolicyTarget = (source: Element, targetSpec: string | null, ctxTarget?: any): Element | null => {
        if (ctxTarget instanceof Element) return ctxTarget;
        const spec = (targetSpec || "").trim();
        if (!spec || spec === "this") return source;
        if (spec === "#bp-main") return mainOutlet();
        if (spec === "body") return document.body;
        if (spec === "html") return document.documentElement;
        if (spec.startsWith("closest ")) return source.closest(spec.slice("closest ".length).trim());
        if (spec.startsWith("find ")) return source.querySelector(spec.slice("find ".length).trim());
        try { return document.querySelector(spec); } catch { return null; }
      };

      const explicitTargetOwner = (el: Element): Element | null => {
        if (el.hasAttribute("hx-target") || el.hasAttribute("hx-target:inherited")) return el;
        const inherited = "[" + CSS.escape("hx-target:inherited") + "]";
        return el.parentElement?.closest(htmx.config.implicitInheritance ? "[hx-target], " + inherited : inherited) ?? null;
      };
      const explicitTargetSpec = (el: Element) => {
        const owner = explicitTargetOwner(el);
        return owner?.getAttribute("hx-target") ?? owner?.getAttribute("hx-target:inherited") ?? null;
      };

      const sanitizeHtmxTarget = (el: Element) => {
        if (el.closest(NO_ROUTE_SELECTOR) || el.hasAttribute("data-bp-route-link")) return false;
        if (!el.hasAttribute("data-bp-explicit-target")) return false;
        const lane = sourceLaneRoot(el);
        if (!lane) return false;
        const targetSpec = explicitTargetSpec(el);
        if (!targetSpec) return false;
        const target = resolvePolicyTarget(el, targetSpec);
        if (target && targetWithinLane(el, target)) return false;

        if (lane.hasAttribute("data-bp-fragment")) {
          el.setAttribute("hx-target", "closest [data-bp-fragment]");
          if (!el.hasAttribute("hx-swap")) el.setAttribute("hx-swap", "innerHTML");
        } else {
          el.setAttribute("hx-target", "#bp-main");
          if (!el.hasAttribute("hx-swap")) el.setAttribute("hx-swap", "innerHTML");
        }
        return true;
      };

      const requestTargetEscapesLane = (detail: any): boolean => {
        const source = detail?.ctx?.sourceElement instanceof Element
          ? detail.ctx.sourceElement
          : null;
        if (!source || source.closest(NO_ROUTE_SELECTOR) || source.hasAttribute("data-bp-route-link")) return false;
        const lane = sourceLaneRoot(source);
        if (!lane) return false;
        if (!source.hasAttribute("data-bp-explicit-target")) return false;
        const target = resolvePolicyTarget(source, explicitTargetSpec(source), detail?.ctx?.target);
        return !!target && !targetWithinLane(source, target);
      };

      const partialErrorOutlets = new WeakMap<Element, HTMLElement>();
      const clearPartialErrors = (ctx: any) => {
        if (!isCurrentFragmentRequest(ctx)) return;
        const original = ctx?.__bpRequestTarget ?? ctx?.target;
        if (!(original instanceof Element) || isMainTarget(original)) return;
        const outlet = partialErrorOutlets.get(original);
        (outlet?.closest("[data-bp-partial-error-wrapper]") ?? outlet)?.remove();
        partialErrorOutlets.delete(original);
        const localError = ctx?.sourceElement instanceof Element ? mutationErrorOutlet(ctx.sourceElement) : null;
        if (localError) { localError.replaceChildren(); localError.hidden = true; }
      };
      const renderPartialError = (ctx: any, status: number) => {
        if (!isCurrentFragmentRequest(ctx)) { ctx.__bpPartialErrorHandled = true; return; }
        const source = ctx?.sourceElement instanceof Element ? ctx.sourceElement : null;
        const target = source ? resolvePolicyTarget(source, null, ctx.__bpRequestTarget ?? ctx.target) : null;
        if (!target || isMainTarget(target)) return;
        const configured = mutationErrorOutlet(source);
        if (!configured && source?.closest("[data-bp-error-modal]")) {
          const contentType = ctx?.response?.headers?.get?.("content-type") || "";
          showRequestErrorModal(status, contentType.includes("text/html") ? ctx.text || "" : "", source);
          clearFragmentLoading(ctx, target);
          ctx.__bpPartialErrorHandled = true;
          return;
        }
        const previous = partialErrorOutlets.get(target);
        let outlet = configured ?? (previous?.isConnected ? previous : null);
        if (!outlet) {
          outlet = document.createElement("div");
          outlet.setAttribute("data-bp-partial-error", "");
          outlet.setAttribute("role", "alert");
          if (target.tagName === "TR") {
            const cell = target.querySelector("td, th");
            if (cell) cell.appendChild(outlet);
            else { const cell = document.createElement("td"); cell.setAttribute("data-bp-partial-error-wrapper", ""); cell.appendChild(outlet); target.appendChild(cell); }
          } else if (["TABLE", "TBODY", "THEAD", "TFOOT"].includes(target.tagName)) {
            const row = document.createElement("tr");
            row.setAttribute("data-bp-partial-error-wrapper", "");
            const cell = document.createElement("td");
            cell.colSpan = 1000;
            cell.appendChild(outlet);
            row.appendChild(cell);
            (target.tagName === "TABLE" ? target.querySelector("tbody") ?? target : target).appendChild(row);
          } else if (["INPUT", "BUTTON", "SELECT", "TEXTAREA", "IMG"].includes(target.tagName)) target.insertAdjacentElement("afterend", outlet);
          else target.appendChild(outlet);
        }
        if (!configured) partialErrorOutlets.set(target, outlet);
        const contentType = ctx?.response?.headers?.get?.("content-type") || "";
        // An explicit local outlet may render fragment validation HTML. Full-page
        // status documents and JSON remain data; they must not run OOB swaps.
        if (configured && contentType.includes("text/html") && !isThemedStatusResponse(ctx) && ctx.text) {
          outlet.innerHTML = ctx.text;
          for (const node of outlet.querySelectorAll("[hx-swap-oob], [data-hx-swap-oob], [hx-select-oob], template[hx], hx-partial, hx-oob")) node.remove();
        } else {
          let message = status ? errorMessage(status) : "Service unavailable or blocked by network policy. Try the action again.";
          if (contentType.includes("application/json")) {
            try { const body = JSON.parse(ctx.text); if (typeof body.message === "string") message = body.message; } catch { /* use default */ }
          }
          outlet.textContent = message;
        }
        outlet.hidden = false;
        outlet.setAttribute("tabindex", "-1");
        htmx.process(outlet);
        outlet.focus({ preventScroll: true });
        clearFragmentLoading(ctx, target);
        ctx.__bpPartialErrorHandled = true;
      };

      const preserveMutationError = (ctx: any, status: number): boolean => {
        const source = ctx?.sourceElement instanceof Element ? ctx.sourceElement : null;
        const element = requestBpElement(ctx?.__bpRoute || source);
        if (!ctx?.__bpPreservedForm || !element || !mutationErrorOutlet(source)
          || isMainTarget(ctx?.__bpRequestTarget ?? ctx?.target)) return false;
        if (pendingFormRequests.get(element) !== ctx || !isCurrentFragmentRequest(ctx)) return true;
        renderPartialError(ctx, status);
        if (!ctx.__bpPartialErrorHandled) return false;
        // The original controls remain mounted so a corrected retry keeps values.
        element.setAttribute("aria-busy", "false");
        element.setAttribute("data-bp-state", "ok");
        return true;
      };

      const rewriteSseUrl = (el: Element, serviceId: string): boolean => {
        const attr = el.hasAttribute("hx-sse:connect") ? "hx-sse:connect" : el.hasAttribute("sse-connect") ? "sse-connect" : null;
        if (!attr) return false;
        const value = el.getAttribute(attr) || "";
        const { origin } = serviceContextFor(el, serviceId);
        if (!isRelativeServicePath(value)) return false;
        if (!origin || origin === unresolvedServiceOrigin) {
          // Disable only this connection; other actions may have valid absolute URLs.
          el.removeAttribute(attr);
          return false;
        }
        el.setAttribute(attr, origin + value);
        return true;
      };

      const resolveServiceLinks = (root: Element, reprocess = true) => {
        if (!root) return;

        // Determine service context for this content
        const rootService = serviceContextFor(root);
        const serviceId = rootService.id;
        const serviceOrigin = rootService.origin;

        // Collect all elements. hx-sse:connect contains a colon which CSS
        // selectors can't express portably; query it with a separate pass.
        const selector = 'a[href], form, [hx-download], [hx-get], [hx-post], [hx-put], [hx-patch], [hx-delete], script[src], img[src], link[href][rel="stylesheet"], [sse-connect]';
        const elements: Element[] = root.matches?.(selector) ? [root] : [];
        root.querySelectorAll(selector).forEach((el) => elements.push(el));
        if ((root as Element).hasAttribute?.("hx-sse:connect")) elements.push(root);
        root.querySelectorAll("*").forEach((el) => {
          if (el.hasAttribute("hx-sse:connect") && !elements.includes(el)) elements.push(el);
        });

        let changed = false;
        const newlyHtmxedElements: Element[] = [];

        for (const el of elements) {
          const bpCfg = bpConfigFor(el);
          if (bpCfg.ignore) continue;
          // Shell menus opt out of URL rewriting, but their explicit route links still preload.
          if (el.closest(NO_ROUTE_SELECTOR) && !el.hasAttribute("data-bp-route-link")) continue;

          if (applyPreloadConfig(el, bpCfg)) changed = true;
          if (sanitizeHtmxTarget(el)) changed = true;
          bindBpPreload(el);

          // Skip already-processed or shell-owned route links after config/preload handling
          if (el.hasAttribute("data-bp-shell-route")) {
            continue;
          }
          if (el.hasAttribute("data-bp-route-link")) {
            continue;
          }
          if (bpCfg.rewrite === false) continue;

          const tag = el.tagName;

          if (el.hasAttribute(DOWNLOAD_ATTR)) {
            rewriteSseUrl(el, serviceId);
            const elContext = serviceContextFor(el, serviceId);
            const rawDownload = (el.getAttribute(DOWNLOAD_ATTR) || "").trim();
            const rawHref = tag === "A" ? (el.getAttribute("href") || "") : "";
            const raw = rawDownload || rawHref;
            const resolved = isThisReference(raw)
              ? resolveThisServiceUrl(el, elContext)
              : isRelativeServicePath(raw) && elContext.origin
                ? elContext.origin + raw
                : raw;
            if (resolved) el.setAttribute(DOWNLOAD_ATTR, resolved);
            if (elContext.id) el.setAttribute("data-bp-service", elContext.id);
            el.setAttribute("data-bp-shell-route", "download");
            bindDownload(el);
            changed = true;
            continue;
          }

          // -- Static assets: just rewrite to absolute --
          if ((tag === "SCRIPT" || tag === "IMG") && el.hasAttribute("src")) {
            const src = el.getAttribute("src") || "";
            const assetContext = serviceContextFor(el, serviceId);
            const assetOrigin = assetContext.origin || serviceOrigin;
            if (isRelativeServicePath(src) && assetOrigin) {
              el.setAttribute("src", assetOrigin + src);
              el.setAttribute("data-bp-shell-route", "asset");
            }
            continue;
          }
          if (tag === "LINK" && el.hasAttribute("href")) {
            const href = el.getAttribute("href") || "";
            const assetContext = serviceContextFor(el, serviceId);
            const assetOrigin = assetContext.origin || serviceOrigin;
            if (isRelativeServicePath(href) && assetOrigin) {
              el.setAttribute("href", assetOrigin + href);
              el.setAttribute("data-bp-shell-route", "asset");
            }
            continue;
          }

          // -- SSE: rewrite hx-sse:connect / sse-connect to absolute service origin --
          const sseAttr = el.hasAttribute("hx-sse:connect")
            ? "hx-sse:connect"
            : el.hasAttribute("sse-connect")
              ? "sse-connect"
              : null;
          if (sseAttr) {
            if (rewriteSseUrl(el, serviceId)) el.setAttribute("data-bp-shell-route", "sse");
            continue;
          }

          // -- Determine what type of element --

          // Find hx-method attr if present
          let hxMethodAttr: string | null = null;
          let hxMethodVal: string | null = null;
          for (const attr of HX_METHODS) {
            const val = el.getAttribute(attr);
            if (val !== null) {
              hxMethodAttr = attr;
              hxMethodVal = val;
              break;
            }
          }

          // Upgrade ordinary internal forms to HTMX. A bare BP form keeps the
          // established POST-to-current-view default; explicit native GET/POST
          // semantics are preserved. External and unsupported forms stay native.
          if (tag === "FORM" && !hxMethodAttr) {
            const hasAction = el.hasAttribute("action");
            const nativeAction = (el.getAttribute("action") || "").trim() || "this";
            const nativeMethod = (el.getAttribute("method") || (hasAction ? "get" : "post")).trim().toLowerCase();
            const nativeHxMethod = nativeMethod === "post" ? "hx-post" : nativeMethod === "get" ? "hx-get" : null;
            if (nativeHxMethod && (isThisReference(nativeAction) || isRelativeServicePath(nativeAction))) {
              el.setAttribute(nativeHxMethod, nativeAction);
              hxMethodAttr = nativeHxMethod;
              hxMethodVal = nativeAction;
              newlyHtmxedElements.push(el);
              changed = true;
            }
          }

          // Anchor href
          const isAnchor = tag === "A";
          const rawHref = isAnchor ? (el.getAttribute("href") || "") : "";
          const hasHref = isAnchor && isRelativeServicePath(rawHref);

          // Skip anchors with target="_blank" etc. or non-navigable hrefs
          if (isAnchor) {
            const linkTarget = el.getAttribute("target");
            if (linkTarget && linkTarget !== "_self") continue;
            if (el.hasAttribute("download")) continue;
            if (!hasHref && !hxMethodAttr) continue;
            if (rawHref.startsWith("#") || rawHref.startsWith("mailto:") || rawHref.startsWith("tel:") || rawHref.startsWith("javascript:")) continue;
          }

          // Nothing to resolve
          if (!hasHref && !hxMethodAttr) continue;

          const targetOwner = explicitTargetOwner(el);
          const hadExplicitTarget = !!targetOwner && (targetOwner === el || targetOwner !== mainOutlet());
          if (hadExplicitTarget) el.setAttribute("data-bp-explicit-target", "");

          // -- Shell default targeting --
          // Any hx-action element that doesn't declare its own target swaps the
          // main content panel with innerHTML. Applied at parse time for EVERY
          // method element (relative, absolute, or "this") so views never have
          // to hand-wire hx-target/hx-swap. Opt out with an explicit hx-target
          // (e.g. "this"), bp-no-override, or data-bp-config="rewrite:false".
          if (hxMethodAttr && !hadExplicitTarget) {
            el.setAttribute("hx-target", "#bp-main");
            if (!el.hasAttribute("hx-swap")) el.setAttribute("hx-swap", "innerHTML");
            changed = true;
          }

          // Element-level service override
          const elContext = serviceContextFor(el, serviceId);
          const elServiceId = elContext.id;
          const elServiceOrigin = elContext.origin || serviceOrigin || unresolvedServiceOrigin;

          // Path to resolve (prefer hx-method value, fallback to href)
          const hxThisUrl = hxMethodAttr && isThisReference(hxMethodVal)
            ? resolveThisServiceUrl(el, { id: elServiceId, origin: elServiceOrigin })
            : "";
          if (hxMethodAttr && isThisReference(hxMethodVal) && !hxThisUrl) {
            el.setAttribute("data-bp-route-error", "This action is not available in this app.");
            continue;
          }
          const hxMethodPath = isRelativeServicePath(hxMethodVal) ? (hxMethodVal || "").trim() : "";
          if (hxMethodAttr && !hxMethodPath && !hxThisUrl) continue;

          const resolvePath = hxMethodPath || rawHref;
          if (!hxThisUrl && !isRelativeServicePath(resolvePath)) continue;

          // Had an explicit hx-target BEFORE shell default targeting -> the
          // element knows its own context; don't apply page-nav semantics.
          if (hadExplicitTarget) {
            if (elServiceOrigin === unresolvedServiceOrigin) {
              el.setAttribute("data-bp-route-error", "The owning service is not available in this app.");
              continue;
            }
            // -- Contextual request: just rewrite URL to absolute --
            if (hxMethodAttr && (hxThisUrl || hxMethodPath) && elServiceOrigin) {
              el.setAttribute(hxMethodAttr, hxThisUrl || (elServiceOrigin + hxMethodPath));
              el.setAttribute("data-bp-shell-route", "ctx");
            }
          } else {
            if (hxMethodAttr && hxThisUrl) {
              el.setAttribute(hxMethodAttr, hxThisUrl);
              el.setAttribute("data-bp-shell-route", "ctx");
              changed = true;
              continue;
            }

            // -- Full page navigation: resolve service path -> tenant path --
            const resolvedPath = new URL(resolvePath, window.location.origin);
            const pathOnly = normalizePath(resolvedPath.pathname);
            const query = resolvedPath.search + resolvedPath.hash;

            // Service-rendered values belong to their owning service. An
            // unrelated UI alias must never take precedence over that service path.
            // Shell route links are explicitly marked and were handled above.
            const ownPage = elServiceId ? matchServiceRoute(elServiceId, pathOnly) : null;
            const ownApi = elServiceId ? matchServiceRoute(elServiceId, pathOnly, "api") : null;
            const configuredMatch = !ownPage && !ownApi ? matchTenantRoute(pathOnly) : null;
            const configuredKind = configuredMatch?.route.kind
              ?? (configuredMatch?.route.tenantPath.startsWith("/_bp/") ? "api" : "page");
            const rootNavigation = (!hxMethodAttr || hxMethodAttr === "hx-get")
              ? resolveRootFallback(resolvedPath.pathname + query) : null;
            const rootMatch = rootNavigation ? matchTenantRoute(new URL(rootNavigation.tenantUrl, window.location.origin).pathname) : null;
            const match = rootMatch ?? ownPage ?? (configuredKind === "page" ? configuredMatch : null);
            const apiMatch = ownApi ?? (configuredKind === "api" ? configuredMatch : null);

            if (!match && apiMatch && (!apiMatch.route.methods || apiMatch.route.methods.includes("GET")) && isAnchor && !hxMethodAttr) {
              const tenantUrl = normalizePath(apiMatch.route.tenantPath + apiMatch.suffix) + query;
              el.setAttribute("href", tenantUrl);
              el.removeAttribute("hx-preload");
              el.setAttribute("data-bp-shell-route", "api");
              changed = true;
              continue;
            }

            if (match) {
              // Known route - keep/use its configured tenant path and request
              // the corresponding service path.
              const fallback = match === rootMatch ? rootNavigation : null;
              const tenantUrl = fallback?.tenantUrl ?? match.route.tenantPath + query;
              const absoluteServiceUrl = fallback?.requestUrl ?? match.route.serviceOrigin + match.route.servicePath + query;
              if (fallback) el.setAttribute("data-bp-root-url", tenantUrl);

              if (isAnchor) el.setAttribute("href", tenantUrl);
              if (hxMethodAttr) {
                el.setAttribute(hxMethodAttr, absoluteServiceUrl);
              } else {
                el.setAttribute("hx-get", absoluteServiceUrl);
                newlyHtmxedElements.push(el);
              }
              el.setAttribute("hx-target", "#bp-main");
              if (!el.hasAttribute("hx-swap")) el.setAttribute("hx-swap", "innerHTML");
              // Controls add their selected/form values at request time. Map
              // that final request URL back to the mounted UI route in history.
              if (!hxMethodAttr || hxMethodAttr === "hx-get") el.setAttribute("hx-push-url", isAnchor || fallback ? tenantUrl : "true");
              el.setAttribute("data-bp-shell-route", "page");
            } else if (hxMethodAttr === "hx-get" || elServiceOrigin === unresolvedServiceOrigin) {
              el.setAttribute("data-bp-route-error", "This page is not available in this app.");
              el.removeAttribute("hx-preload");
            } else if (elServiceOrigin && hxMethodAttr && hxMethodPath) {
              // Unknown route but has hx-method - at minimum make URL absolute
              // and treat as full-page since no target
              el.setAttribute(hxMethodAttr, elServiceOrigin + hxMethodPath);
              el.setAttribute("hx-target", "#bp-main");
              el.setAttribute("hx-swap", "innerHTML");
              el.setAttribute("data-bp-shell-route", "page");
            } else if (isAnchor && !hxMethodAttr) {
              el.setAttribute("data-bp-route-error", "This page is not available in this app.");
              el.removeAttribute("hx-preload");
            }
          }

          changed = true;
        }

        if (changed && reprocess && htmx && typeof htmx.process === "function") {
          htmx.process(root);
        } else if (newlyHtmxedElements.length > 0 && htmx && typeof htmx.process === "function") {
          // Elements that gained an action AFTER swap processing have no
          // event binding yet. Process just those elements - never the whole
          // root, which would re-fire hx-trigger="load" requests.
          for (const el of newlyHtmxedElements) htmx.process(el);
        }
      };

      // -- Active route management --

      const setActiveRoute = (path: string) => {
        let activeLink: Element | null = null;
        const normalizedPath = tenantRoutePath(path);

        routeLinks().forEach((link) => {
          const isActive = tenantRoutePath(link.getAttribute("href") || "/") === normalizedPath;
          link.classList.toggle("active", isActive);
          link.setAttribute("aria-current", isActive ? "page" : "false");
          if (isActive) activeLink = link;
        });

        const routeLink = activeLink as Element | null;
        const configuredRoute = configuredRouteFor(path);
        const title = configuredRoute?.title
          || configuredRoute?.viewTitle
          || routeLink?.getAttribute("data-bp-route-title")
          || routeLink?.textContent?.trim()
          || path;
        const customTitle = typeof activeChrome.title === "string" ? activeChrome.title.trim() : "";
        const pageTitle = customTitle || title;
        const tn = titleNode();
        if (tn) tn.textContent = pageTitle;
        if (customTitle) {
          const appTitle = shellRoot()?.getAttribute("data-bp-document-title")?.trim() || defaultDocumentTitle.trim();
          document.title = appTitle ? `${customTitle} - ${appTitle}` : customTitle;
        } else syncDocumentTitle(title);
        const serviceId = configuredRoute?.serviceId || routeLink?.getAttribute("data-bp-service");
        if (serviceId) mainOutlet()?.setAttribute("data-bp-service", serviceId);

        navGroups().forEach((group) => {
          if (group.querySelector("[data-bp-route-link].active")) group.open = true;
        });

        const bcNode = breadcrumbNode();
        if (bcNode) {
          if (Array.isArray(activeChrome.parents)) {
            const list = document.createElement("ol");
            list.className = "breadcrumb mb-0";
            const nav = document.createElement("nav");
            nav.setAttribute("aria-label", "Breadcrumb");
            nav.appendChild(list);
            activeChrome.parents.forEach(parent => {
              const item = document.createElement("li");
              item.className = "breadcrumb-item";
              if (parent.startsWith("/")) {
                if (parent.startsWith("//") || !serviceId) return;
                const url = new URL(parent, window.location.origin);
                const match = matchServiceRoute(serviceId, url.pathname, "page");
                if (!match || match.route.serviceId !== serviceId) return;
                const route = configuredRouteFor(match.route.tenantPath);
                const label = route?.title || route?.viewTitle;
                if (!label) return;
                const anchor = document.createElement("a");
                anchor.textContent = label;
                anchor.setAttribute("href", match.route.tenantPath + url.search + url.hash);
                anchor.setAttribute("data-bp-service", serviceId);
                item.appendChild(anchor);
              } else item.textContent = parent;
              list.appendChild(item);
            });
            const current = document.createElement("li");
            current.className = "breadcrumb-item active";
            current.setAttribute("aria-current", "page");
            current.textContent = pageTitle;
            list.appendChild(current);
            bcNode.replaceChildren(nav);
            bcNode.removeAttribute("hidden");
            resolveServiceLinks(bcNode);
          } else {
            const breadcrumb = activeLink ? ((activeLink as Element).getAttribute("data-bp-route-breadcrumb") || "") : "";
            bcNode.textContent = breadcrumb;
            bcNode.toggleAttribute("hidden", !breadcrumb);
          }
        }
      };

      // -- Click handler: error actions --

      const routeContextFromSource = (source: Element | null | undefined, fallbackPath = window.location.pathname) => {
        const link = source?.closest?.("[data-bp-route-link]") || activeRouteLink();
        return {
          path: link?.getAttribute("href") || fallbackPath,
          title: link?.getAttribute("data-bp-route-title") || link?.textContent?.trim() || fallbackPath,
          breadcrumb: link?.getAttribute("data-bp-route-breadcrumb") || "",
          serviceId: link?.getAttribute("data-bp-service") || currentServiceId()
        };
      };

      const renderRouteError = (
        title: string,
        message: string,
        action: any,
        source: Element | null | undefined
      ) => {
        const route = routeContextFromSource(source);
        // A failed navigation has no page metadata to commit. Keep the active
        // page title, breadcrumbs and chrome while presenting the error body.
        if (route.serviceId) mainOutlet()?.setAttribute("data-bp-service", route.serviceId);
        replaceMainWithError(title, message, action, route.path);
        markLoaded();
        setLoading(false);
        scrollPageToTop();
      };

      const handleErrorAction = (event: MouseEvent) => {
        const trigger = (event.target as Element)?.closest?.("[data-bp-error-action]");
        if (!trigger) return;
        const action = trigger.getAttribute("data-bp-error-action");
        if (action === "navigation-retry") { event.preventDefault(); void refreshNavigation(); return; }
        if (action === "login") {
          const loginUrl = shellRoot()?.getAttribute("data-bp-login-url");
          if (loginUrl) loadLoginIntoShell(loginUrl);
          return;
        }
        if (action === "reload") triggerShellLink(window.location.pathname + window.location.search, undefined, true);
      };

      const loadLoginIntoShell = (loginUrl: string) => {
        if (!loginUrl) return;
        try {
          const u = new URL(loginUrl, window.location.origin);
          const current = window.location.pathname + window.location.search;
          const nextPath = window.location.pathname === u.pathname ? "/" : current;
          u.searchParams.set("next", nextPath);
          const serviceLoginUrl = u.href;
          const tenantLoginUrl = tenantUrlForServiceUrl(serviceLoginUrl);
          triggerShellLink(tenantLoginUrl, serviceLoginUrl);
        } catch { /* ignore */ }
      };

      let lastAuthRefreshRetryUrl = "";
      /** A refresh continuation may navigate only while its initiating request is current. */
      let mainRequestGeneration = 0;
      let mainPendingGeneration: number | undefined;

      const retryMainRequest = (ctx: any): boolean => {
        const action = ctx?.request?.action;
        if (!action) return false;
        const method = String(ctx?.request?.verb || ctx?.request?.method || "GET").toUpperCase();
        if (method !== "GET") return false;
        triggerShellLink(window.location.pathname + window.location.search, action, true);
        return true;
      };

      const handleShellRouteClick = (event: MouseEvent) => {
        if (event.defaultPrevented) return;
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

        const anchor = (event.target as Element)?.closest?.("a[href][hx-get]") as HTMLAnchorElement | null;
        if (!anchor) return;
        if (anchor.hasAttribute("download")) return;
        const targetAttr = anchor.getAttribute("target");
        if (targetAttr && targetAttr !== "_self") return;

        const hxGet = anchor.getAttribute("hx-get");
        const hxTarget = anchor.getAttribute("hx-target") || "#bp-main";
        if (!hxGet || hxTarget !== "#bp-main") return;

        closeContainingOffcanvas(anchor);
      };

      // -- DOM setup --

      document.addEventListener("DOMContentLoaded", () => {
        applyChrome(readChromeFromRoot());
        scheduleBootstrapOverlaySync();
        setActiveRoute(window.location.pathname);
        resolveServiceLinks(document.body);
        initBootstrapComponents(document.body);
        initializeBpElements(document.body);
        // HTMX initializes the body; the shell's refreshable style lives in head.
        const themeStyle = document.getElementById("bp-theme-style");
        if (themeStyle) htmx.process(themeStyle);
        syncConfiguredThemeMode();
        if (!hasLoaded()) setLoading(true);
        // P14: kick off menu service health checks for the admin shell only.
        if (shellRoot()?.getAttribute("data-bp-menu-health") !== "false") {
          runMenuHealthChecks();
          setInterval(runMenuHealthChecks, 60 * 60 * 1000);
          syncMenuVisibility();
        }
        if (shellRoot()?.hasAttribute("data-bp-navigation-url")) void refreshNavigation();
        else redirectMissingRoot();
      });

      document.addEventListener("click", (event) => {
        const button = (event.target as Element)?.closest?.("[data-bp-theme-mode]");
        const mode = button?.getAttribute("data-bp-theme-mode");
        if (!mode) return;
        try {
          localStorage.setItem(themeModeKey, mode);
          sessionThemeMode = null;
        } catch { sessionThemeMode = mode; }
        applyThemeMode(mode);
      });

      const syncMenuVisibility = () => {
        document.querySelectorAll("[data-bp-route-link][data-bp-service]").forEach((el) => {
          const authHidden = el.hasAttribute("data-bp-auth-denied");
          const serviceHidden = el.classList.contains("bp-service-down") && el.getAttribute("data-bp-service-status") === "hide";
          el.toggleAttribute("hidden", authHidden || serviceHidden);
        });
        document.querySelectorAll("[data-bp-nav-group]").forEach((group) => {
          const visible = Array.from(group.querySelectorAll("[data-bp-route-link]")).some((link) => !(link as HTMLElement).hidden);
          group.toggleAttribute("hidden", !visible);
        });
      };

      const setMenuServiceAvailability = (serviceId: string, available: boolean) => {
        document.querySelectorAll("[data-bp-route-link][data-bp-service]").forEach((el) => {
          if (el.getAttribute("data-bp-service") !== serviceId) return;
          el.classList.toggle("bp-service-down", !available);
          el.toggleAttribute("aria-disabled", !available);
        });
      };

      // -- Menu health check (P14) --
      // Pings /.well-known/bp/health on each service in serviceOrigins.
      // Adds .bp-service-down to anchors whose service is unreachable.
      // Clicking a downed link triggers a force re-check and clears state on success.
      const runMenuHealthChecks = async () => {
        const origins = (() => { try { return JSON.parse(shellRoot()?.getAttribute("data-bp-services") || "{}"); } catch { return {}; } })() as Record<string, string>;
        const entries = Object.entries(origins);
        await Promise.all(entries.map(async ([sid, origin]) => {
          let available = false;
          try {
            const url = `${trimTrailingSlashes(origin)}/.well-known/bp/health`;
            const headers: Record<string, string> = { Accept: "application/json" };
            attachBpHeaders(headers, url, sid);
            const r = await fetch(url, { method: "GET", mode: "cors", cache: "no-store", headers, signal: AbortSignal.timeout(5000) });
            available = r.ok;
          } catch { /* unavailable */ }
          setMenuServiceAvailability(sid, available);
          syncMenuVisibility();
        }));
      };

      // Force-recheck on click of disabled menu link; if back up, allow nav.
      document.body.addEventListener("click", async (event) => {
        const control = (event.target as Element)?.closest?.("a, button, input, select, textarea");
        if (control && isDisabledControl(control) && !control.classList.contains("bp-service-down")) {
          event.preventDefault();
          event.stopImmediatePropagation();
          return;
        }
        const target = (event.target as Element)?.closest?.(".bp-service-down") as Element | null;
        if (!target) return;
        event.preventDefault();
        event.stopPropagation();
        await runMenuHealthChecks();
        if (!target.classList.contains("bp-service-down")) {
          // Recovered - replay click as a normal navigation.
          (target as HTMLElement).click();
        }
      }, true);

      document.body.addEventListener("click", handleErrorAction);
      document.body.addEventListener("click", handleShellRouteClick);
      document.addEventListener("click", event => {
        const source = (event.target as Element)?.closest?.("[data-bp-route-error]");
        if (!source) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        showRequestErrorModal(404, "This destination is not available in this app.", source);
      }, true);
      document.addEventListener("htmx:before:history:update", (event: Event) => {
        const detail = (event as CustomEvent<{ history?: { path?: string }; sourceElement?: Element; response?: { raw?: { url?: string } } }>).detail;
        if (detail?.history?.path) {
          const path = detail.history.path;
          // HTMX strips the origin from its final request URL. Restore the
          // registered request origin before mapping service paths to UI paths.
          const requestUrl = detail.response?.raw?.url || detail.sourceElement?.getAttribute("hx-get") || "";
          const requestOrigin = originFromAbsoluteUrl(requestUrl);
          const usesRequestUrl = detail.sourceElement?.getAttribute("hx-push-url") === "true"
            || detail.sourceElement?.getAttribute("hx-replace-url") === "true";
          const owner = serviceContextFor(detail.sourceElement);
          const ownerId = owner.origin === requestOrigin ? owner.id : "";
          const uiPath = usesRequestUrl && requestOrigin && serviceIdForUrl(requestUrl)
            ? tenantUrlForServiceUrl(new URL(path, requestOrigin).href, ownerId)
            : tenantUrlForServiceUrl(path);
          if (new URL(uiPath, window.location.origin).origin !== window.location.origin) {
            event.preventDefault();
            return;
          }
          detail.history.path = uiPath;
        }
      });
      document.addEventListener("htmx:before:history:restore", (event: Event) => {
        const detail = (event as CustomEvent<{ path?: string }>).detail;
        if (!detail?.path) return;
        const serviceUrl = serviceUrlForTenantUrl(detail.path);
        if (serviceUrl === detail.path) return;
        event.preventDefault();
        triggerShellLink(detail.path, serviceUrl, true);
      });

      document.body.addEventListener("click", (event) => {
        const el = event.target as Element;
        const toggleBtn = el?.closest?.("[data-bp-detail-toggle]");
        if (toggleBtn) {
          const pane = toggleBtn.closest(".bp-split-pane");
          if (pane) {
            const open = pane.getAttribute("data-bp-detail-open") === "true";
            pane.setAttribute("data-bp-detail-open", open ? "false" : "true");
          }
          return;
        }
        const closeBtn = el?.closest?.("[data-bp-detail-close]");
        if (closeBtn) {
          const pane = closeBtn.closest(".bp-split-pane");
          if (pane) pane.setAttribute("data-bp-detail-open", "false");
        }
      });

      // Elevated credentials are deliberately memory-only and tied to the normal
      // credential that earned them. Refresh/logout in any tab invalidates them.
      let elevated: { token: string; base: string; expiresAt: number } | null = null;
      let elevationPending: Promise<void> | null = null;
      const jwtBody = (token: string): any => {
        try { return JSON.parse(atob(token.replace(/^Bearer /, "").split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); } catch { return null; }
      };
      const baseAuthorization = () => liveBpHeaders().authorization?.value || "";
      const validElevated = (base: string) => {
        if (elevated && (elevated.base !== base || elevated.expiresAt <= Date.now() / 1000)) elevated = null;
        return elevated;
      };
      window.addEventListener("storage", () => { elevated = null; });
      window.addEventListener("pagehide", () => { elevated = null; });
      const decodeBuffer = (value: string) => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
      const encodeCredential = (value: any): any => {
        if (value instanceof ArrayBuffer) return btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        if (value === null || typeof value !== "object") return value;
        if (Array.isArray(value)) return value.map(encodeCredential);
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encodeCredential(v)]));
      };
      const getCredential = async (challenge: any) => {
        const options = structuredClone(challenge.options);
        options.challenge = decodeBuffer(options.challenge);
        if (options.user) options.user.id = decodeBuffer(options.user.id);
        for (const key of ["allowCredentials", "excludeCredentials"]) if (options[key]) options[key] = options[key].map((v: any) => ({ ...v, id: decodeBuffer(v.id) }));
        const credential = await (challenge.enroll ? navigator.credentials.create({ publicKey: options }) : navigator.credentials.get({ publicKey: options })) as PublicKeyCredential | null;
        if (!credential) throw new Error("Passkey verification cancelled.");
        const response: any = credential.response;
        return encodeCredential({ id: credential.id, rawId: credential.rawId, type: credential.type, authenticatorAttachment: credential.authenticatorAttachment,
          clientExtensionResults: credential.getClientExtensionResults(), response: challenge.enroll
            ? { clientDataJSON: response.clientDataJSON, attestationObject: response.attestationObject, transports: response.getTransports?.() ?? [] }
            : { clientDataJSON: response.clientDataJSON, authenticatorData: response.authenticatorData, signature: response.signature, userHandle: response.userHandle } });
      };
      const showLoginRecoveryCodes = (codes: string[]): Promise<void> => new Promise(resolve => {
        const dialog = document.createElement("dialog"); dialog.className = "bp-auth-dialog";
        const title = document.createElement("h2"); title.textContent = "Save your recovery codes";
        const explanation = document.createElement("p"); explanation.textContent = "Keep these codes somewhere safe. They are shown only once.";
        const pre = document.createElement("pre"); pre.textContent = codes.join("\n");
        const button = document.createElement("button"); button.type = "button"; button.className = "btn btn-primary"; button.textContent = "I saved my recovery codes";
        button.addEventListener("click", () => { dialog.close(); dialog.remove(); resolve(); });
        dialog.addEventListener("cancel", event => event.preventDefault());
        dialog.append(title, explanation, pre, button); document.body.append(dialog); dialog.showModal();
      });
      const factorDialog = (challenge: any): Promise<Record<string, unknown> | null> => new Promise(resolve => {
        const dialog = document.createElement("dialog"); dialog.className = "bp-auth-dialog";
        dialog.style.cssText = "max-width:440px;width:90%;padding:24px;border:1px solid #888;border-radius:8px";
        const title = document.createElement("h2"); title.textContent = challenge.enroll ? "Set up authentication" : "Verify your identity";
        const explanation = document.createElement("p"); explanation.textContent = challenge.enroll ? "Add an authenticator or passkey to protect your account." : challenge.purpose === "login" ? "Complete verification to sign in." : "Verification covers eligible actions in this app until the token expires.";
        const form = document.createElement("form"); form.method = "dialog";
        const methods: string[] = challenge.method === "confirm" ? ["confirm"] : challenge.methods ?? [];
        const select = document.createElement("select"); select.className = "form-select mb-3";
        const labels: Record<string, string> = { confirm: "Confirm", totp: "Authenticator code", passkey: "Passkey", recovery: "Recovery code" };
        for (const method of methods) { const option = document.createElement("option"); option.value = method; option.textContent = labels[method] ?? method; select.append(option); }
        const code = document.createElement("input"); code.autocomplete = "one-time-code"; code.className = "form-control mb-3"; code.placeholder = "Verification code"; code.setAttribute("aria-label", "Verification code");
        const secret = document.createElement("p"); secret.textContent = challenge.totpSecret ? "Add this secret to your authenticator, then enter its code: " + challenge.totpSecret : "";
        secret.style.overflowWrap = "anywhere";
        const error = document.createElement("p"); error.setAttribute("role", "alert");
        const confirm = document.createElement("button"); confirm.type = "submit"; confirm.className = "btn btn-primary"; confirm.textContent = "Continue";
        const cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "btn btn-secondary ms-2"; cancel.textContent = "Cancel";
        const update = () => { code.hidden = ["confirm", "passkey"].includes(select.value); secret.hidden = select.value !== "totp"; };
        select.addEventListener("change", update); update();
        let done = false;
        const finish = (value: Record<string, unknown> | null) => { if (done) return; done = true; dialog.close(); dialog.remove(); resolve(value); };
        cancel.addEventListener("click", () => finish(null)); dialog.addEventListener("cancel", () => finish(null));
        form.addEventListener("submit", async event => {
          event.preventDefault(); confirm.disabled = true;
          try { finish(select.value === "passkey" ? { method: "passkey", credential: await getCredential(challenge) } : select.value === "confirm" ? { confirm: true } : { method: select.value, code: code.value }); }
          catch (failure) { error.textContent = (failure as Error).message; confirm.disabled = false; }
        });
        form.append(select, secret, code, error, confirm, cancel); dialog.append(title, explanation, form); document.body.append(dialog); dialog.showModal();
      });
      const requestElevation = async (challenge: any, base: string): Promise<void> => {
        if (elevationPending) {
          await elevationPending;
          const claims = jwtBody(validElevated(base)?.token ?? "");
          if (claims?.elevation && (challenge.minimum !== "mfa" || claims.elevation.assurance === "mfa")) return;
        }
        elevationPending = (async () => {
          const authId = shellRoot()?.getAttribute("data-bp-auth-service") || serviceIdForUrl(shellRoot()?.getAttribute("data-bp-login-url") || "");
          const authOrigin = originForServiceId(authId);
          if (!authOrigin || authOrigin === unresolvedServiceOrigin) throw new Error("Auth service unavailable.");
          const url = trimTrailingSlashes(authOrigin) + "/.well-known/bp/auth/elevate";
          const send = async (body: unknown) => {
            const response = await fetch(url, { method: "POST", headers: { Authorization: base, "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body), redirect: "error" });
            if (!response.ok) {
              const failure = await response.json().catch(() => null);
              throw new Error(failure?.message || "Additional verification failed. This action may require MFA even for administrators. Open Account to check your authenticator or passkey, then try again.");
            }
            return response.json();
          };
          const prepared = await send({ action: "start", context: { serviceId: challenge.serviceId, operationId: challenge.operationId, method: challenge.method }, requirement: { minimum: challenge.minimum, ...(challenge.maxAgeSeconds ? { maxAgeSeconds: challenge.maxAgeSeconds } : {}) } });
          const result = await factorDialog(prepared);
          if (!result) throw new Error("Verification cancelled.");
          if (baseAuthorization() !== base) throw new Error("Your session changed. Submit the action again.");
          const issued = await send({ action: "complete", challengeId: prepared.challengeId, secret: prepared.secret, ...result });
          const claims = jwtBody(issued.accessToken); const previous = jwtBody(base);
          if (!claims?.elevation || claims.tenantId !== previous?.tenantId || claims.appId !== previous?.appId || claims.sub !== previous?.sub || baseAuthorization() !== base) throw new Error("Your session changed. Submit the action again.");
          elevated = { token: issued.accessToken, base, expiresAt: Math.min(claims.exp, claims.elevation.expiresAt) };
        })();
        try { await elevationPending; } finally { elevationPending = null; }
      };
      const fetchWithElevation = async (url: RequestInfo | URL, init: RequestInit = {}, ctx?: any, transport = fetch): Promise<Response> => {
        const request = new Request(url, init);
        if (!serviceIdForUrl(request.url)) return transport(url, init);
        const base = baseAuthorization();
        const eligible = !!base && request.headers.get("Authorization") === base;
        const active = eligible ? validElevated(base) : null;
        if (active) request.headers.set("Authorization", "Bearer " + active.token);
        const original = request.clone();
        const response = await transport(request);
        const raw = response.status === 401 ? response.headers.get("BP-Auth-Challenge") : null;
        if (!raw || !eligible) return response;
        let challenge: any;
        try { challenge = JSON.parse(raw); } catch { return response; }
        const claims = jwtBody(base);
        if (challenge.version !== 1 || !["confirm", "mfa"].includes(challenge.minimum) || !claims || claims.tenantId !== challenge.tenantId || claims.appId !== challenge.appId) return response;
        const blocked = (message: string) => {
          if (ctx) ctx.__bpElevationHandled = true;
          clearFragmentLoading(ctx);
          if (ctx && requestTargetsMain(ctx) && ctx.__bpMainGeneration === mainRequestGeneration) setLoading(false);
          triggerBodyEvent("bp:auth:elevation-cancelled", { message });
          if (ctx?.sourceElement instanceof Element && isCurrentFragmentRequest(ctx)) {
            const outlet = mutationErrorOutlet(ctx.sourceElement);
            if (outlet) { outlet.textContent = message; outlet.hidden = false; }
          }
          if (!ctx) throw new Error(message);
          return response;
        };
        const hasUpload = init.body instanceof FormData && Array.from(init.body.values()).some(value => value instanceof File && value.size > 0);
        if (document.visibilityState === "hidden" || hasUpload || (ctx && (!ctx.sourceElement?.isConnected || ctx.sourceElement?.getAttribute?.("hx-trigger")?.includes("load") || ctx.sourceElement?.getAttribute?.("hx-trigger")?.includes("every")))) return blocked("Verify your identity before submitting this request again.");
        const generation = ctx?.__bpMainGeneration;
        try {
          await requestElevation(challenge, base);
          if (baseAuthorization() !== base || (ctx && (!ctx.sourceElement?.isConnected || (generation && generation !== mainRequestGeneration)))) return blocked("The page or session changed. Submit the action again.");
          const verified = validElevated(base);
          if (!verified) return blocked("Verification expired. Submit again.");
          original.headers.set("Authorization", "Bearer " + verified.token);
          // Exactly one retry, using the already-captured method, body and headers.
          const retry = await transport(original);
          if (retry.status === 401 && retry.headers.has("BP-Auth-Challenge")) return blocked("This action requires stronger or more recent verification.");
          return retry;
        } catch (failure) { return blocked((failure as Error).message); }
      };
      window.BetterPortalAuth = {
        factor: factorDialog,
        async fetch(url: string, init: RequestInit = {}) {
          if (!serviceIdForUrl(url)) throw new Error("Auth request must target an installed service.");
          const headers: Record<string, string> = Object.fromEntries(new Headers(init.headers));
          attachBpHeaders(headers, url);
          const response = await fetchWithElevation(url, { ...init, headers });
          applyBpHeaderDirectives(response, url);
          return response;
        }
      };

      // -- HTMX extension: bp-shell --

      const discardStaleResponse = (ctx: any): false => {
        // HTMX emits the immediate trigger from finally, even after cancellation.
        if (ctx?.hx) delete ctx.hx.trigger;
        return false;
      };
      const fragmentRequests = new WeakMap<Element, unknown>();
      // Retain ordering after completion without retaining request/response data.
      const fragmentGenerations = new WeakMap<Element, number>();
      const isCurrentFragmentRequest = (ctx: any): boolean => {
        const target = ctx?.__bpRequestTarget ?? ctx?.target;
        return !(target instanceof Element) || ctx?.__bpFragmentGeneration === undefined
          || fragmentGenerations.get(target) === ctx.__bpFragmentGeneration;
      };
      const clearFragmentLoading = (ctx: any, target?: Element | null) => {
        const requestTarget = ctx?.__bpRequestTarget ?? ctx?.target;
        target ??= requestTarget;
        if (!(target instanceof Element) || isMainTarget(target)) return;
        if (requestTarget instanceof Element && fragmentRequests.has(requestTarget) && fragmentRequests.get(requestTarget) !== ctx) return;
        if (fragmentRequests.has(target) && fragmentRequests.get(target) !== ctx) return;
        target.classList.remove("bp-fragment-loading");
      };
      htmx.registerExtension("bp-shell", {
        // Resolve relative service URLs before htmx processes the element.
        // This catches elements with existing hx-methods that resolveServiceLinks
        // already rewrote, PLUS any that were missed (dynamically added, etc.)
        htmx_before_init(elt: any) {
          if (!elt || !elt.getAttribute) return;
          if (isMainTarget(elt) && elt.getAttribute("hx-get") === "") {
            elt.removeAttribute("hx-get");
            return false;
          }
          if (elt instanceof Element && elt.closest(NO_ROUTE_SELECTOR)) return;
          if (elt instanceof Element) resolveServiceLinks(elt, false);
          if (elt instanceof Element) initializeBpElements(elt);
          if (elt instanceof Element && elt.hasAttribute(DOWNLOAD_ATTR)) bindDownload(elt);

        },

        htmx_after_process(elt: any) {
          if (elt instanceof Element) {
            if (elt.matches("style#bp-theme-style[data-bp-theme-default]") && elt.parentElement === document.head) {
              syncConfiguredThemeMode();
            }
            resolveServiceLinks(elt, false);
            initializeBpElements(elt);
          }
        },

        htmx_config_request(elt: any, detail: any) {
          const ctx = detail.ctx;
          if (!ctx || !ctx.request) return;
          ctx.__bpRequestTarget = ctx.target;
          liveBpHeaders();
          ctx.__bpAuthGeneration = authGeneration;
          const source = ctx.sourceElement instanceof Element
            ? ctx.sourceElement
            : elt instanceof Element
              ? elt
              : null;
          const isSseConnect = source?.hasAttribute?.("hx-sse:connect") || source?.hasAttribute?.("sse-connect");
          const mode = isSseConnect || !isMainTarget(ctx.target) ? "fragment" : "page";
          const acceptHeaderName = Object.keys(ctx.request.headers).find((key) => key.toLowerCase() === "accept") ?? "Accept";
          const acceptValue = ctx.request.headers[acceptHeaderName];
          if (!acceptValue || acceptValue.trim().toLowerCase() === "text/html") {
            ctx.request.headers[acceptHeaderName] = "text/html; mode=" + mode;
          }
          if (isSseConnect) ctx.request.headers["HX-Request-Type"] = "partial";

          // Attach stored BP headers (Authorization etc.) to every BP request -
          // this is what carries the login token to services after sign-in.
          // Rewrite same-origin action URLs (e.g. hx-post="" -> current path on theme origin)
          // to the owning service origin. Without this, a form rendered by a service-owned
          // route would POST back to the theme - which has no such route. Service inferred
          // from the element's nearest data-bp-service ancestor, falling back to bp-main's.
          try {
            const action = ctx.request?.action || "";
            if (!action) return;
            const rootUrl = source?.getAttribute("data-bp-root-url");
            if (rootUrl && ctx.request.method.toUpperCase() === "GET") ctx.push = tenantUrlWithGetValues(rootUrl, ctx.request.body);
            if (source?.closest?.(NO_ROUTE_SELECTOR)) {
              attachBpHeaders(ctx.request.headers, action, serviceContextFor(source).id);
              return;
            }
            const themeOrigin = window.location.origin;
            const url = new URL(action, themeOrigin);
            if (url.origin === themeOrigin && mode === "page" && ctx.request.method.toUpperCase() === "GET"
              && normalizePath(url.pathname) === "/" && !configuredRouteFor("/") && !explicitServiceContextFor(source).origin) {
              const fallback = resolveRootFallback(action);
              if (!fallback) {
                renderRouteError("Route Not Found", "No landing page is configured for this app.", undefined, source);
                setLoading(false);
                return false;
              }
              ctx.request.action = fallback.requestUrl;
              ctx.push = tenantUrlWithGetValues(fallback.tenantUrl, ctx.request.body);
            } else if (url.origin === themeOrigin) {
              const explicitContext = explicitServiceContextFor(source);
              if (explicitContext.origin) {
                ctx.request.action = explicitContext.origin + url.pathname + url.search;
              } else {
                // Authoritative fallback: if the path matches a known route's TENANT path,
                // rewrite to that route's service origin + service path. Correct even
                // for programmatic navigations (e.g. a post-login HX-Location to a
                // tenant path) where the DOM owning-element context belongs to a
                // different service (the auth service that rendered the login form).
                const routeMatch = matchTenantRoute(url.pathname);
                if (routeMatch) {
                  ctx.request.action =
                    routeMatch.route.serviceOrigin
                    + routeMatch.route.servicePath
                    + url.search;
                } else {
                  // Fallback: infer the service from the element's data-bp-service
                  // ancestor (or #bp-main). Used for in-context requests like a form
                  // POSTing back to the service-owned route that rendered it.
                  const ownerContext = serviceContextFor(source || mainOutlet());
                  const origin = ownerContext.origin || unresolvedServiceOrigin;
                  ctx.request.action = origin + url.pathname + url.search;
                }
              }
            }
          } catch { /* non-fatal */ }

          // Scope checks must use the final action after any service-origin rewrite.
          attachBpHeaders(ctx.request.headers, ctx.request?.action || "");
        },

        // Show loading state: main panel gets glaze, fragments get overlay
        htmx_before_request(_elt: any, detail: any) {
          const source = detail.ctx?.sourceElement;
          if (source instanceof Element && source.closest("[data-bp-route-error]")) return false;
          if (source instanceof Element && isDisabledControl(source)) return false;
          const bpElement = requestBpElement(detail.ctx?.__bpRoute || source);
          if (bpElement) { detail.ctx.__bpRoute = bpElement; showBpElementLoading(bpElement, detail.ctx); }
          const preload = (source as any)?._htmx?.preload;
          if (preload && preload.action === new URL(detail.ctx.request.action, window.location.href).href.replace(/#.*$/, "")
            && preload.headerState === JSON.stringify(liveBpHeaders()) && Date.now() < preload.expiresAt) {
            const fetchRequest = detail.ctx.fetch;
            detail.ctx.fetch = (input: RequestInfo | URL, init?: RequestInit) => preload.prefetch.then(
              (response: Response) => response.ok ? response : fetchRequest(input, init),
              () => fetchRequest(input, init)
            );
          }
          if (preload) delete (source as any)._htmx.preload;
          const transport = detail.ctx.fetch;
          detail.ctx.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            try {
              const authId = shellRoot()?.getAttribute("data-bp-auth-service") || "";
              const authOrigin = authId ? originForServiceId(authId) : "";
              const requestUrl = new URL(input instanceof Request ? input.url : String(input), window.location.origin);
              if (authOrigin && requestUrl.origin === new URL(authOrigin).origin
                && (requestUrl.searchParams.has("code") || requestUrl.searchParams.has("error"))) {
                const state = requestUrl.searchParams.get("state");
                if (state) {
                  const bytes = new TextEncoder().encode(state);
                  const digest = await crypto.subtle.digest("SHA-256", bytes);
                  const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
                  if (sessionStorage.getItem("bp:workos:oauth-state") === fingerprint) {
                    // Spend the browser proof on either callback result so a later
                    // code exchange cannot reuse the same OAuth state.
                    sessionStorage.removeItem("bp:workos:oauth-state");
                    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
                    headers.set("X-BP-WorkOS-State", state);
                    init = { ...init, headers };
                  }
                }
              }
            } catch { /* Browser storage may be disabled. The service will reject the callback. */ }
            return fetchWithElevation(input, init, detail.ctx, transport);
          };

          if (requestTargetEscapesLane(detail)) {
            if (source instanceof Element && sanitizeHtmxTarget(source)) {
              htmx.process(source);
            }
            return false;
          }
          const target = detail.ctx?.target;
          detail.ctx.__bpRequestTarget = target;
          if (requestTargetsMain(detail)) {
            closeContainingOffcanvas(detail.ctx?.sourceElement);
            if (isMainTarget(detail.ctx?.sourceElement)) disableInitialMainLoad();
            const action = detail.ctx?.request?.action || "";
            if (action && isThemeOriginUrl(action)) {
              const message = "Invalid BetterPortal route: content service resolves to the theme origin.";
              disableInitialMainLoad();
              renderRouteError("Route Configuration Error", message, { kind: "reload", label: "Reload" }, detail.ctx?.sourceElement);
              return false;
            }
            clearError();
            detail.ctx.__bpMainGeneration = ++mainRequestGeneration;
            mainPendingGeneration = mainRequestGeneration;
            if (hasLoaded()) setLoading(true);
          } else if (target instanceof Element) {
            fragmentRequests.set(target, detail.ctx);
            const generation = (fragmentGenerations.get(target) ?? 0) + 1;
            fragmentGenerations.set(target, generation);
            detail.ctx.__bpFragmentGeneration = generation;
            target.classList.add("bp-fragment-loading");
          }
          // Fragments can later retarget main, so retain the page they began on.
          detail.ctx.__bpPageGeneration = mainRequestGeneration;
        },

        // Only explicit themed status HTML may replace the main outlet on an
        // HTTP error. All other error bodies are data, not trusted shell UI.
        htmx_before_swap(_elt: any, detail: any) {
          const ctx = detail.ctx;
          if (isMainTarget(ctx?.target)) {
            if (ctx.__bpPageGeneration !== undefined && ctx.__bpPageGeneration !== mainRequestGeneration) return discardStaleResponse(ctx);
            if (typeof ctx.target === "string") ctx.target = mainOutlet();
            if (ctx.response?.status < 400 && ctx.__bpMainGeneration === undefined) {
              ctx.__bpMainGeneration = ++mainRequestGeneration;
              ctx.__bpPageGeneration = mainRequestGeneration;
            }
          }
          if (!isMainTarget(detail.ctx?.target) && detail.ctx?.__bpAuthGeneration !== undefined
            && detail.ctx.__bpAuthGeneration !== authGeneration) return discardStaleResponse(ctx);
          if (detail.ctx?.__bpElevationHandled) return false;
          if (detail.ctx?.response?.status >= 400 && detail.ctx?.sourceElement?.closest?.("#bp-login-form")) return false;
          const status = ctx?.response?.status;
          const target = ctx?.target;
          if (status >= 200 && status < 400) clearPartialErrors(ctx);
          const source = ctx?.sourceElement;
          if (source instanceof Element && (status === 401 || status === 403)) {
            const policy = source.getAttribute("data-bp-auth-status");
            if ((status === 401 && ["auto", "hide-unauthenticated", "hide-unauthorized"].includes(policy || "auto"))
              || (status === 403 && ["auto", "hide-unauthorized"].includes(policy || "auto"))) {
              source.setAttribute("data-bp-auth-denied", "");
              syncMenuVisibility();
            }
          }

          if (ctx?.__bpPartialErrorHandled) return false;
          const localError = source instanceof Element ? mutationErrorOutlet(source) : null;
          if (status && status >= 400 && localError && !isMainTarget(target)) {
            const contentType = ctx?.response?.headers?.get?.("content-type") || "";
            if (contentType.includes("text/html") && ctx?.text) localError.innerHTML = ctx.text;
            else localError.textContent = errorMessage(status);
            localError.hidden = false;
            localError.setAttribute("tabindex", "-1");
            htmx.process(localError);
            localError.focus({ preventScroll: true });
            if (target instanceof Element) clearFragmentLoading(ctx, target);
            return false;
          }
          if (localError && (!status || status < 400) && isCurrentFragmentRequest(ctx)) {
            localError.replaceChildren();
            localError.hidden = true;
          }
          if (target instanceof Element && !isMainTarget(target) && (!status || status < 400)) {
            ctx.__bpSplitPaneState = captureSplitPaneState(target);
          }

          const bpElement = requestBpElement(ctx?.__bpRoute || source);
          if (bpElement && !bpElementStateSwaps.has(bpElement) && (bpElement.getAttribute("data-bp-mode") === "embed" || status >= 400)) {
            const responseText = ctx?.text || "";
            if (status === 401 && bpElement.getAttribute("data-bp-mode") === "embed" && !bpElementAuthRetried.has(bpElement)) {
              bpElementAuthRetried.add(bpElement);
              void refreshStoredHeadersOnce(true).then((refreshed) => {
                if (refreshed) htmx.trigger(bpElement, "bp:route-retry");
                else renderBpElementState(bpElement, status, responseText);
              });
            } else {
              renderBpElementState(bpElement, status || 0, responseText);
            }
            return false;
          }

          // JSON is data, never markup - block it from swapping into ANY target
          // regardless of status. Scripts that want the body (login) read it via
          // htmx:afterRequest; error states surface via htmx:error / 401 flow.
          const swapContentType = ctx?.response?.headers?.get?.("content-type") || "";
          const isJson = swapContentType.includes("application/json");
          if (status && status >= 400 && source instanceof Element && source.closest("[data-bp-error-modal]") && !isMainTarget(target)) {
            if (target instanceof Element) clearFragmentLoading(ctx, target);
            showRequestErrorModal(status, isJson ? "" : (ctx?.text || ""), source);
            return false;
          }
          if (isJson) {
            if (status && status >= 400 && isMainTarget(target)) {
              // fall through to the error handling below (401->login etc.)
            } else {
              return false;
            }
          }

          if (status && status >= 400 && isMainTarget(target)) {
            if (status === 403 && ctx?.sourceElement instanceof Element) {
              const menuLink = ctx.sourceElement.closest("[data-bp-route-link]");
              if (menuLink) {
                menuLink.setAttribute("data-bp-auth-denied", "");
                syncMenuVisibility();
              }
            }
            const source = ctx?.sourceElement;
            if (status === 401 && source instanceof Element && source.closest("#bp-login-form")) {
              return false;
            }
            // On 401, load the login view INTO the shell (#bp-main) - the user
            // never leaves the theme origin. Services render in-shell via HTMX;
            // a full-page navigation to the auth service origin is wrong (and
            // such services may only be reachable from a browser with the shell
            // open). We use the login URL the THEME resolved from app.auth config,
            // never a service-supplied HX-Location (a content service has no
            // reliable knowledge of where the auth provider lives).
            setLoading(false);
            if (status === 401) {
              const loginUrl = shellRoot()?.getAttribute("data-bp-login-url");
              const action = ctx?.request?.action || "";
              if (loginUrl && action !== lastAuthRefreshRetryUrl) {
                setLoading(true);
                void refreshStoredHeadersOnce(true).then((refreshed) => {
                  if (ctx.__bpMainGeneration !== mainRequestGeneration) return;
                  if (refreshed) {
                    lastAuthRefreshRetryUrl = action;
                    if (retryMainRequest(ctx)) return;
                  }
                  lastAuthRefreshRetryUrl = "";
                  clearAuthorizationHeader();
                  loadLoginIntoShell(loginUrl);
                });
              } else if (loginUrl) {
                lastAuthRefreshRetryUrl = "";
                clearAuthorizationHeader();
                loadLoginIntoShell(loginUrl);
              } else {
                const source = ctx?.sourceElement instanceof Element ? ctx.sourceElement : activeRouteLink();
                renderRouteError("Session Expired", errorMessage(status), bannerActionForStatus(status), source);
              }
              return false;
            }
            if (isThemedStatusResponse(ctx)) {
              disposeBootstrapComponents(target);
              return;
            }
            return false;
          }
          if (isMainTarget(target)) {
            disposeBootstrapComponents(target);
          }
        },

        htmx_after_request(_elt: any, detail: any) {
          const ctx = detail.ctx;
          // These checks must precede header directives and HTMX navigation, not
          // just before_swap: obsolete requests must not redirect a newer page.
          if (ctx?.__bpMainGeneration !== undefined && ctx.__bpMainGeneration !== mainRequestGeneration) return discardStaleResponse(ctx);
          const responseTarget = typeof ctx?.hx?.retarget === "string"
            ? resolvePolicyTarget(ctx.sourceElement || document.body, ctx.hx.retarget) : ctx?.target;
          const historyValues = ctx?.hx?.pushurl || ctx?.hx?.replaceurl
            ? [ctx.hx.pushurl, ctx.hx.replaceurl] : [ctx?.push, ctx?.replace];
          const changesHistory = historyValues.some(value => value && value !== "false");
          const navigatesMain = isMainTarget(responseTarget) || ctx?.hx?.redirect || ctx?.hx?.location || ctx?.hx?.refresh === "true" || changesHistory;
          if (navigatesMain && ctx?.__bpPageGeneration !== undefined && ctx.__bpPageGeneration !== mainRequestGeneration) return discardStaleResponse(ctx);
          if (ctx?.__bpAuthGeneration !== undefined && ctx.__bpAuthGeneration !== authGeneration) return discardStaleResponse(ctx);
          if (ctx?.__bpElevationHandled) return false;
          const previousAuthorization = readBpHeaders().authorization?.value;
          // HTMX follows these before before_swap. Error responses belong to
          // the shell's status/auth flow, not service-supplied navigation.
          if (detail.ctx?.response?.status >= 400) {
            for (const key of ["location", "redirect", "refresh", "pushurl", "replaceurl", "retarget", "reswap"]) {
              if (detail.ctx.hx) delete detail.ctx.hx[key];
            }
          }
          scheduleBootstrapOverlaySync();
          if (ctx?.response?.status >= 400 && preserveMutationError(ctx, ctx.response.status)) return false;
          const bpElement = requestBpElement(detail.ctx?.__bpRoute || detail.ctx?.sourceElement);
          if (bpElement
            && bpElement.getAttribute("data-bp-state") === "loading"
            && detail.ctx?.response?.status
            && !(detail.ctx.response.status === 401 && bpElementAuthRetried.has(bpElement))) {
            if (bpElement.getAttribute("data-bp-mode") === "embed" || detail.ctx.response.status >= 400) {
              if (detail.ctx.response.status === 401 && bpElement.getAttribute("data-bp-mode") === "embed"
                && !bpElementAuthRetried.has(bpElement)) {
                bpElementAuthRetried.add(bpElement);
                void refreshStoredHeadersOnce(true).then(refreshed => {
                  if (refreshed) htmx.trigger(bpElement, "bp:route-retry");
                  else renderBpElementState(bpElement, 401, detail.ctx?.text || "");
                });
              } else renderBpElementState(bpElement, detail.ctx.response.status, detail.ctx?.text || "");
              if (requestTargetsMain(detail)) setLoading(false);
              else clearFragmentLoading(ctx);
              // A state replacement detaches the initiating control. Stop its response
              // here, before HTMX can swap the original body into another target.
              return false;
            }
          }
          // A successful redirect/retarget may leave its original component in
          // persistent shell chrome, so clear its error before HTMX navigates.
          if (ctx?.response?.status >= 200 && ctx.response.status < 400) clearPartialErrors(ctx);

          // Apply BP-SetHeader / BP-RemoveHeader directives from EVERY response
          // (success or error) before anything else - e.g. login's Authorization.
          try {
            applyBpHeaderDirectives(detail.ctx?.response, detail.ctx?.request?.action || "");
          } catch { /* non-fatal */ }

          // HTMX processes redirect headers immediately after this hook. Normalize
          // registered service URLs to tenant URLs and stop cycles before it does.
          try {
            const credentialsChanged = previousAuthorization !== readBpHeaders().authorization?.value;
            const redirect = ctx?.hx?.redirect;
            if (typeof redirect === "string" && redirect) {
              const destination = navigationUrl(redirect);
              if (!allowRedirect(ctx, destination, credentialsChanged)) return false;
              ctx.hx.redirect = destination;
            } else if (typeof ctx?.hx?.location === "string" && ctx.hx.location) {
              const raw = ctx.hx.location.trim();
              const config = raw.startsWith("{") ? JSON.parse(raw) : { path: raw };
              if (typeof config.path !== "string") throw new Error("Missing redirect path");
              const fallback = resolveRootFallback(config.path);
              const destination = fallback?.tenantUrl ?? navigationUrl(config.path);
              if (!allowRedirect(ctx, destination, credentialsChanged)) return false;
              ctx.hx.location = JSON.stringify({
                ...config,
                path: fallback?.requestUrl ?? destination,
                target: "#bp-main",
                swap: config.swap || "innerHTML",
                push: fallback && (config.push === true || config.push === "true") ? destination
                  : typeof config.push === "string" && config.push !== "true" && config.push !== "false"
                  ? navigationUrl(config.push)
                  : config.push ?? (config.replace == null ? destination : undefined),
                replace: fallback && (config.replace === true || config.replace === "true") ? destination
                  : typeof config.replace === "string" && !["true", "false"].includes(config.replace)
                  ? navigationUrl(config.replace) : config.replace
              });
            }
          } catch {
            renderRouteError("Route Configuration Error", "The service returned an invalid redirect destination.", undefined, ctx?.sourceElement);
            setLoading(false);
            return false;
          }

        },

        // After successful swap: clear loading, resolve service links, reload Bootstrap
        htmx_after_swap(_elt: any, detail: any) {
          const activeRoute = requestBpElement(detail.ctx?.__bpRoute || detail.ctx?.sourceElement);
          if (activeRoute?.getAttribute("data-bp-mode") === "action" && activeRoute.getAttribute("data-bp-state") === "loading"
            && detail.ctx?.response?.status < 400) renderBpElementState(activeRoute, detail.ctx.response.status);
          syncMenuVisibility();
          let target = detail.ctx?.target;
          if (!target) return;
          if (target instanceof Element && !target.isConnected && target.id) {
            target = document.getElementById(target.id) || target;
          }

          if (isMainTarget(target)) {
            clearRedirectChain();
            if (applyChromeFromResponse(detail)) {
              setActiveRoute(window.location.pathname);
            }
            disableInitialMainLoad();
            markLoaded();
            setLoading(false);
            clearError();
            cleanupTeleportedModals();
            cleanupTeleportedOffcanvas();
            teleportModals(target);
            teleportOffcanvas(target);
            if (shouldScrollMainSwap(detail)) scrollPageToTop();
            scheduleBootstrapOverlaySync();
          } else if (target instanceof Element) {
            clearFragmentLoading(detail.ctx, target);
            restoreSplitPaneState(target, detail.ctx?.__bpSplitPaneState);
          }

          if (target instanceof Element && (target.id === "bp-nav-mobile" || target.id === "bp-nav-desktop")) {
            void runMenuHealthChecks();
          }

          // Resolve links after swaps without re-processing the swap target.
          // Re-processing #bp-main can re-fire its hx-trigger="load" request.
          resolveServiceLinks(target, false);
          initializeBpElements(target);
          initBootstrapComponents(target);

          // Sync profile mirror for mobile offcanvas
          if (target === profileSlot()) syncProfileMirror();
        },

        // Early-cancelled responses do not swap or settle. Clear only this
        // request's loading state, leaving a newer request on the same target busy.
        htmx_finally_request(_elt: any, detail: any) {
          const ctx = detail.ctx;
          const route = ctx?.__bpRoute;
          if (route && pendingFormRequests.get(route) === ctx) {
            pendingFormRequests.delete(route);
            if (route.getAttribute("data-bp-state") === "loading") {
              route.setAttribute("aria-busy", "false");
              route.setAttribute("data-bp-state", "ok");
            }
          }
          if (ctx?.__bpMainGeneration === mainPendingGeneration) {
            mainPendingGeneration = undefined;
            if (!hasLoaded() && ctx.__bpAuthGeneration !== undefined && ctx.__bpAuthGeneration !== authGeneration) {
              disableInitialMainLoad();
              if (shellRoot()?.getAttribute("data-bp-navigation-url")) void refreshNavigation();
              else renderRouteError("Session changed", "Reload this page to continue with your current session.", { kind: "reload", label: "Reload" }, ctx.sourceElement);
            }
          }
          const target = ctx?.__bpRequestTarget ?? ctx?.target;
          if (target instanceof Element && fragmentRequests.get(target) === ctx) {
            clearFragmentLoading(ctx, target);
            fragmentRequests.delete(target);
          }
        },

        // Belt-and-suspenders: clear loading after settle
        htmx_after_settle(elt: any) {
          if (isMainTarget(elt)) setLoading(false);
          else if (elt instanceof Element && !fragmentRequests.has(elt)) elt.classList.remove("bp-fragment-loading");
          scheduleBootstrapOverlaySync();
        },

        // History pushes precede the swap and may be followed by a cancelled
        // swap. Commit presentation only in after_swap; history restoration
        // uses the same successful page request pipeline.

        htmx_response_error(_elt: any, detail: any) {
          const ctx = detail?.ctx;
          if (preserveMutationError(ctx, ctx?.response?.status || 0)) return;
          const bpElement = requestBpElement(ctx?.__bpRoute || ctx?.sourceElement);
          if (bpElement && bpElement.getAttribute("data-bp-state") === "loading") {
            renderBpElementState(bpElement, ctx?.response?.status || 0, ctx?.text || "");
          }
          if (!isMainTarget(ctx?.__bpRequestTarget ?? ctx?.target)) {
            if (!bpElement && !ctx?.sourceElement?.closest?.("#bp-login-form")) renderPartialError(ctx, ctx?.response?.status || 0);
            return;
          }
          setLoading(false);

          const status = ctx?.response?.status || 0;
          if (status === 401 || isThemedStatusResponse(ctx)) return;
          const source = ctx?.sourceElement instanceof Element ? ctx.sourceElement : activeRouteLink();
          if ([502, 503, 504].includes(status)) {
            const serviceId =
              source?.getAttribute("data-bp-service") ||
              currentServiceId();
            scheduleDevServiceRecovery(serviceId, ctx.request?.action, source, window.location.pathname);
          }
          renderRouteError(
            errorTitle(status),
            errorMessage(status),
            bannerActionForStatus(status),
            source
          );
        },

        // htmx v4 reports network, timeout, target, and swap failures here.
        htmx_error(_elt: any, detail: any) {
          const ctx = detail?.ctx;
          if (ctx?.__bpMainGeneration !== undefined && ctx.__bpMainGeneration !== mainRequestGeneration) return;
          if (requestTargetsMain(detail) && shellRoot()?.getAttribute("data-bp-navigation-url")
            && ctx?.__bpAuthGeneration !== undefined && ctx.__bpAuthGeneration !== authGeneration) {
            setLoading(false);
            return;
          }
          if (preserveMutationError(ctx, 0)) return;
          const target = ctx?.target;
          const bpElement = requestBpElement(ctx?.__bpRoute || ctx?.sourceElement);
          if (bpElement) renderBpElementState(bpElement, 0);

          // Clear fragment loading on error
          if (target instanceof Element && !isMainTarget(target)) {
            clearFragmentLoading(ctx, target);
          }

          if (!requestTargetsMain(detail)) {
            if (!bpElement) renderPartialError(ctx, 0);
            return;
          }

          // Themed status views already swapped meaningful content - no banner.
          setLoading(false);
          const source = ctx?.sourceElement instanceof Element ? ctx.sourceElement : activeRouteLink();
          const serviceId =
            source?.getAttribute("data-bp-service") ||
            currentServiceId();
          scheduleDevServiceRecovery(serviceId, ctx?.request?.action, source, window.location.pathname);
          renderRouteError(
            "Connection Error",
            "Service unavailable or blocked by network policy.",
            { kind: "reload", label: "Reload" },
            source
          );
        },
      });
    })();
  });
  return `${BETTERPORTAL_BROWSER_SOURCE_PREAMBLE}${body}`;
}


/** Presentation source inserted between HTMX and the shared runtime. */
export interface BuildBetterPortalShellRuntimeOptions {
  adapterSource?: BetterPortalShellRuntimeSource;
}

/**
 * Assemble HTMX, the optional adapter, shared runtime and SSE in dependency order.
 *
 * @param options - Theme adapter source, if the shell supplies presentation hooks.
 * @returns JavaScript response body and its content type.
 * @throws If an installed vendor asset cannot be read.
 */
export async function buildBetterPortalShellRuntimeAsset(
  options: BuildBetterPortalShellRuntimeOptions
): Promise<ShellRuntimeAsset> {
  const [htmx, sse] = await Promise.all([readTextAsset(HtmxPath), readTextAsset(HtmxSsePath)]);
  return {
    body: [htmx.body, BETTERPORTAL_BROWSER_SOURCE_PREAMBLE, options.adapterSource, betterPortalShellRuntimeSource(), sse.body]
      .filter(Boolean)
      .join("\n;\n"),
    contentType: "application/javascript; charset=utf-8"
  };
}

/** Load an allowlisted vendor asset, or return null for an unknown asset path. */
export async function loadShellRuntimeVendorAsset(assetPath: string): Promise<ShellRuntimeAsset | null> {
  const normalized = assetPath.replace(/^\/+/, "");
  const path = normalized === "htmx.min.js"
    ? HtmxPath
    : normalized === "hx-sse.min.js"
      ? HtmxSsePath
      : null;
  if (!path) return null;
  if (!VendorAssetCache.has(path)) VendorAssetCache.set(path, readTextAsset(path));
  return VendorAssetCache.get(path) ?? null;
}
