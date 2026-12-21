/* @jsxImportSource @betterportal/framework */
import type { ThemeMode } from "../modes.js";
import { css } from "jsx-htmx";
import { createPluginManifest, ThemeLlmsDocumentPaths, type ConfigSchemaDescriptor, type PluginManifest, type HtmlRenderable } from "@betterportal/framework";
import {
  betterPortalChromeAttributes,
  type BetterPortalShellChrome
} from "@betterportal/theme-runtime";

export interface EmbeddedShellContext {
  title: string;
  themeMode?: ThemeMode;
  assetBaseUrl: string;
  assetVersion?: string;
  bodyHtml: HtmlRenderable;
  aiManifestUrl?: string;
  automationCatalogUrl?: string;
  managementDiscoveryUrl?: string;
  sessionId?: string;
}

export interface EmbeddedRouteLink {
  id: string;
  href: string;
  viewId?: string;
  kind?: "page" | "api" | "fragment";
  requestUrl?: string;
  /** Service endpoint base, including its deployment path prefix. */
  serviceBaseUrl?: string;
  servicePath?: string;
  methods?: string[];
  fixedParams?: Record<string, string>;
  serviceId: string;
  active: boolean;
  error?: string;
}

export interface EmbeddedHostPageContext {
  title: string;
  themeMode?: ThemeMode;
  assetBaseUrl: string;
  assetVersion?: string;
  initialRouteUrl?: string;
  initialServiceId?: string;
  initialRouteError?: string;
  navigationUrl?: string;
  routeLinks: EmbeddedRouteLink[];
  serviceOrigins?: Record<string, string>;
  authServiceId?: string;
  chrome?: BetterPortalShellChrome;
  aiManifestUrl?: string;
  automationCatalogUrl?: string;
  managementDiscoveryUrl?: string;
  sessionId?: string;
}

export const EmbeddedConfigSchemas: ConfigSchemaDescriptor[] = (["tenant", "app"] as const).map(scope => ({
  id: "theme.embedded." + scope,
  title: "Embedded appearance",
  description: "Default appearance for this " + scope + ".",
  scope,
  jsonSchema: { mode: "string" },
  fields: [{
    key: "mode", title: "Default mode", scope, required: false,
    description: scope === "app" ? "Clear to inherit the tenant setting." : "Clear to use each app’s theme configuration.",
    ownership: "bp", sourceOfTruth: "bp", visibility: "protected",
    ui: { control: "select", options: [
      { value: "system", label: "System (automatic)" },
      { value: "light", label: "Light" },
      { value: "dark", label: "Dark" }
    ] }
  }]
}));

export const EmbeddedManifest: PluginManifest = createPluginManifest({
  pluginId: "org.betterportal.theme.embedded",
  title: "BetterPortal Embedded Theme",
  description: "Minimal wrapper theme for BetterPortal embed use cases.",
  version: "1.0.0",
  category: "theme",
  deploymentModes: ["bp-hosted", "customer-hosted", "self-hosted"],
  capabilities: ["theme", "theme.embed", "theme.htmx", "theme.setup.embedded.v1"],
  supportedRenderers: ["bootstrap5"],
  shell: { service: "embedded", renderer: "bootstrap5", fragments: [] },
  supportedRenderModes: ["fragment", "embed"],
  views: [],
  configSchemas: EmbeddedConfigSchemas,
  permissions: [],
  adminApis: [],
  cacheHints: {
    metadataTtlSeconds: 1800
  }
});

function EmbeddedDocument(context: EmbeddedShellContext): HtmlRenderable {
  const version = context.assetVersion ? `?v=${encodeURIComponent(context.assetVersion)}` : "";
  return (
    <html lang="en" data-bs-theme={context.themeMode === "dark" ? "dark" : "light"} data-bp-theme-default={context.themeMode ?? "system"}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="htmx-config" content='{"selfRequestsOnly":false,"historyCacheSize":0,"mode":"cors","extensions":"bp-shell, sse"}' />
        <link rel="llms" href={ThemeLlmsDocumentPaths.overview} />
        <link rel="alternate" type="application/json" title="BetterPortal AI Manifest" href={context.aiManifestUrl ?? "/.well-known/bp/ai.json"} />
        <meta name="betterportal:ai-manifest" content={context.aiManifestUrl ?? "/.well-known/bp/ai.json"} />
        {context.automationCatalogUrl ? <meta name="betterportal:automation-catalog" content={context.automationCatalogUrl} /> : ""}
        {context.managementDiscoveryUrl ? <meta name="betterportal:management-discovery" content={context.managementDiscoveryUrl} /> : ""}
        {context.sessionId ? <meta name="betterportal:session-id" content={context.sessionId} /> : ""}
        <title>{context.title}</title>
        <link rel="stylesheet" href={`${context.assetBaseUrl}/bootstrap.css${version}`} />
        <script src={`${context.assetBaseUrl}/embedded-core.js${version}`} fetchpriority="high" defer></script>
        <style>{css({
          "html, body": {
            width: "100%",
            height: "100%",
            margin: 0,
            padding: 0,
            background: "transparent"
          },
          "body.shell-embed": {
            width: "100%",
            minHeight: "100%",
            overflow: "hidden"
          },
          ".bp-embedded": {
            width: "100%",
            height: "100%",
            minHeight: "100%",
            position: "relative"
          },
          ".bp-embedded__main": {
            width: "100%",
            height: "100%",
            minHeight: "100%",
            position: "relative"
          },
          ".bp-embedded__loader": {
            width: "100%",
            minHeight: "12rem",
            display: "grid",
            placeItems: "center",
            color: "var(--bs-secondary-color)",
            font: "14px/1.4 system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
          },
          ".bp-embedded__error": {
            boxSizing: "border-box",
            width: "100%",
            padding: "1rem",
            color: "var(--bs-danger-text-emphasis)",
            background: "var(--bs-danger-bg-subtle)",
            border: "1px solid #fecaca",
            font: "14px/1.4 system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
          },
          ".bp-embedded__loading": {
            opacity: "0.72",
            transition: "opacity 120ms ease"
          }
        })}</style>
      </head>
      <body class="shell-embed">{context.bodyHtml}</body>
    </html>
  );
}

export function renderEmbeddedShell(context: EmbeddedShellContext): string {
  return `<!DOCTYPE html>${EmbeddedDocument(context)}`;
}

function buildServiceMap(routeLinks: EmbeddedRouteLink[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const route of routeLinks) {
    if (route.serviceId && !map[route.serviceId]) {
      try {
        if (!route.requestUrl) continue;
        map[route.serviceId] = new URL(route.requestUrl).origin;
      } catch {
        continue;
      }
    }
  }
  return map;
}

function EmbeddedBody(context: EmbeddedHostPageContext): HtmlRenderable {
  const serviceMap = context.serviceOrigins ?? buildServiceMap(context.routeLinks);
  const hasInitialRouteError = Boolean(context.initialRouteError);
  return (
    <div
      class="bp-embedded"
      data-bp-shell-root=""
      data-bp-embedded-root=""
      data-bp-services={JSON.stringify(serviceMap)}
      data-bp-routes={JSON.stringify(context.routeLinks)}
      data-bp-navigation-url={context.navigationUrl}
      data-bp-auth-service={context.authServiceId}
      data-bp-initial-service={context.initialServiceId}
      data-bp-menu-health="false"
      {...betterPortalChromeAttributes(context.chrome)}
      hx-ext="bp-shell"
    >
      <div
        id="bp-main"
        class="bp-embedded__main"
        data-bp-main-outlet=""
        data-bp-service={context.initialServiceId}
        hx-get={context.initialRouteUrl ?? ""}
        hx-trigger={context.initialRouteUrl && !hasInitialRouteError ? "load" : undefined}
        hx-target="this"
        hx-swap="innerHTML"
      >
        {hasInitialRouteError ? (
          <div class="bp-embedded__error">{context.initialRouteError}</div>
        ) : (
          <div class="bp-embedded__loader">Loading</div>
        )}
      </div>
    </div>
  );
}

export function renderEmbeddedHostPage(context: EmbeddedHostPageContext): string {
  return renderEmbeddedShell({
    title: context.title,
    themeMode: context.themeMode,
    assetBaseUrl: context.assetBaseUrl,
    assetVersion: context.assetVersion,
    aiManifestUrl: context.aiManifestUrl,
    automationCatalogUrl: context.automationCatalogUrl,
    managementDiscoveryUrl: context.managementDiscoveryUrl,
    sessionId: context.sessionId,
    bodyHtml: EmbeddedBody(context)
  });
}
