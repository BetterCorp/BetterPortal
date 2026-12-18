import * as av from "anyvali";
import { createH3Router } from "../../src/adapters/h3.js";
import type { BetterPortalApp, BetterPortalTenant } from "../../src/contracts/platformConfig.js";
import type { RegisteredRoute, RegisteredViewRenderer, StatusRenderersByKind } from "../../src/contracts/registry.js";
import type { BpStreamHandler } from "../../src/contracts/streaming.js";
import { createHandler } from "../../src/runtime/handler.js";
import { createBetterPortalApp } from "../../src/runtime/h3.js";
import { jsx } from "../../src/jsx-runtime.js";

const ResponseSchema = av.object({ message: av.string() });
const RequestSchema = av.object({ name: av.string().minLength(1) }).unknownKeys("reject");
export function statusService(options: {
  onSubmit?: () => never;
  stream?: BpStreamHandler;
  app?: ReturnType<typeof createBetterPortalApp>;
  renderPublicError?: RegisteredViewRenderer["renderPublicError"];
  render?: RegisteredViewRenderer["render"]; statusRenderer?: boolean; authRequired?: boolean;
} = {}) {
  let calls = 0;
  const handler = options.stream ?? createHandler({ request: RequestSchema, response: ResponseSchema }, ctx => {
    calls++;
    options.onSubmit?.();
    ctx.setStatus!(422);
    ctx.diagnostic({ code: "form.invalid_pair", reason: "The supplied record requires correction" });
    return { message: "Choose a different related record." };
  });
  const verb: "GET" | "POST" = options.stream ? "GET" : "POST";
  const method = { method: verb, operationId: "form.save", title: "Save", description: "Validate a form",
    schemas: options.stream ? { response: options.stream.responseSchema } : { request: RequestSchema, response: ResponseSchema }, handler,
    auth: { required: options.authRequired ?? false, permissions: [] }, cacheHints: {}, demoScenarios: [] };
  const render: RegisteredViewRenderer["render"] = options.render ?? (data => jsx("p", { id: "service-validation", children: ResponseSchema.parse(data).message }));
  const page = { rendererId: "default", type: "page" as const, method: verb, render, renderPublicError: options.renderPublicError };
  const statuses: Record<number, StatusRenderersByKind> = {
    400: { pages: [{ ...page, render: () => jsx("main", { id: "framework-error", children: "Invalid request" }) }] },
    401: { pages: [{ ...page, render: () => jsx("main", { id: "auth-error", children: "Sign in required" }) }] }
  };
  if (options.statusRenderer !== false) {
    statuses[422] = {
      pages: [page], components: { errors: { ...page, rendererId: "errors", type: "component" } },
      fragments: { "body.errors": { ...page, rendererId: "errors", type: "fragment", fragmentLocation: "body", fragmentId: "errors" } }
    };
  }
  const route: RegisteredRoute = {
    ...method, viewId: "form.index", path: "/save", methods: [verb], paramNames: [],
    handlers: { [verb]: handler }, methodRoutes: { [verb]: method },
    renderers: { bootstrap5: { pages: [], components: [], fragments: [] } },
    statusRenderers: { bootstrap5: statuses }
  };
  const shell = { serviceId: "service", service: "test", renderer: "bootstrap5" };
  const appConfig = {
    id: "app", tenantId: "tenant", slug: "app", title: "Form", hostnames: ["app.test"], originOverrides: [], refererOverrides: [],
    defaultRoute: "/save", shell,
    themeConfig: { mode: "system", bootstrap: {}, light: {}, dark: {} }, menu: [], slots: [], fragments: {}, shellFragments: {},
    routes: [{ id: "save", kind: "api", path: "/save", serviceId: "service", viewId: route.viewId, enabled: true, operations: [method.operationId] }]
  } satisfies BetterPortalApp;
  const tenant: BetterPortalTenant = { id: "tenant", slug: "tenant", title: "Tenant", active: true, branding: {}, services: [], activatedPlatformServices: [] };
  const app = options.app ?? createBetterPortalApp();
  app.use("/**", event => { (event as unknown as { __bpApp: BetterPortalApp }).__bpApp = appConfig; });
  createH3Router({ routes: [route] }, app, { serviceId: "service", resolveContext: () => ({ tenant, app: appConfig }) });
  return { app, calls: () => calls, request: (accept: string, query = "", name = "Synthetic") => app.fetch(new Request(`https://service.test/save${query}`, {
    method: verb, headers: { accept, "content-type": "application/x-www-form-urlencoded" }, body: options.stream ? undefined : new URLSearchParams({ name })
  })) };
}
