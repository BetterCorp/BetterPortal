import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import * as av from "anyvali";
import { createH3Router, type H3RouterObservabilityOptions } from "../src/adapters/h3.js";
import type { JwtClaims } from "../src/contracts/auth.js";
import { createNoopObservability } from "../src/contracts/observability.js";
import type { BetterPortalRegistry, RegisteredRoute } from "../src/contracts/registry.js";
import { createSse } from "../src/runtime/sse.js";
import { createHandler, createRawHandler } from "../src/runtime/handler.js";
import type { RouteHandler } from "../src/contracts/route.js";
import type { BetterPortalApp, BetterPortalResolvedApp, BetterPortalTenant } from "../src/contracts/platformConfig.js";
import { createBetterPortalApp, createBetterPortalNodeHandler } from "../src/runtime/h3.js";
import { uuidv7 } from "../src/runtime/uuid.js";

const tenant: BetterPortalTenant = {
  id: uuidv7(),
  slug: "tenant",
  title: "Tenant",
  active: true,
  branding: {},
  services: [],
  activatedPlatformServices: []
};

function route(path: string, viewId: string, handler: RouteHandler = () => ({ ok: true }), response = av.object({ ok: av.bool() })): RegisteredRoute {
  return {
    viewId,
    path,
    methods: ["GET"],
    paramNames: [],
    schemas: { response },
    handlers: { GET: handler },
    methodRoutes: {
      GET: {
        method: "GET",
        operationId: viewId,
        title: viewId,
        description: "",
        schemas: { response },
        handler,
        auth: { required: false, permissions: [] },
        cacheHints: {},
        demoScenarios: []
      }
    },
    title: viewId,
    description: "",
    auth: { required: false, permissions: [] },
    cacheHints: {},
    demoScenarios: [],
    renderers: {}
  };
}

test("typed route factories expose plugin and BP service config context", async () => {
  class TestPlugin {
    label(): string {
      return "typed";
    }
  }

  type TestServiceConfig = {
    enabled: boolean;
  };

  const ResponseSchema = av.object({
    label: av.string().minLength(1),
    enabled: av.bool()
  });

  const handle = createHandler.forContext<TestPlugin, TestServiceConfig>()(
    { response: ResponseSchema },
    (ctx) => ({
      label: ctx.plugin.label(),
      enabled: ctx.config?.enabled ?? false
    })
  );

  const result = await handle({
    config: { enabled: true },
    plugin: new TestPlugin()
  } as Parameters<typeof handle>[0]);

  assert.deepEqual(result, { label: "typed", enabled: true });
});

async function withServer(
  app: BetterPortalApp,
  registry: BetterPortalRegistry,
  handler: (baseUrl: string) => Promise<void>,
  options: { tenant?: BetterPortalTenant; serviceId?: string; router?: H3RouterObservabilityOptions } = {}
): Promise<void> {
  const h3 = createBetterPortalApp();
  h3.use("/**", (event) => {
    (event as unknown as { __bpApp: BetterPortalApp }).__bpApp = app;
  });
  createH3Router(registry, h3, {
    ...options.router,
    resolveContext: options.router?.resolveContext ?? (() => ({ tenant: options.tenant ?? tenant, app })),
    serviceId: options.serviceId
  });
  const server: Server = createServer(createBetterPortalNodeHandler(h3));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.equal(typeof address, "object");
  assert.ok(address);
  try {
    await handler(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test("route-level telemetry does not record callback query values", async () => {
  const app = { id: uuidv7(), tenantId: tenant.id, hostnames: ["app.local"], routes: [], slots: [], fragments: {} } as unknown as BetterPortalApp;
  let attributes: Record<string, unknown> | undefined;
  await withServer(app, { routes: [route("/.well-known/trace", "trace")] }, async baseUrl => {
    const response = await fetch(`${baseUrl}/.well-known/trace?code=private-code&state=private-state&custom=private-value`);
    assert.equal(response.status, 200);
  }, { router: { createRequestObservability: (_name, received) => {
    attributes = received;
    return createNoopObservability();
  } } });
  const logged = new URL(String(attributes?.["url.full"]));
  for (const name of ["code", "state", "custom"]) assert.equal(logged.searchParams.get(name), "[REDACTED]");
});

test("registered routes reject oversized streamed JSON and multipart bodies before parsing", async () => {
  const serviceId = uuidv7();
  const app = { id: uuidv7(), tenantId: tenant.id, hostnames: ["app.local"], routes: [
    { id: uuidv7(), path: "/bounded", serviceId, viewId: "bounded", enabled: true, operations: ["bounded"] }
  ], slots: [], fragments: {} } as unknown as BetterPortalApp;
  const registered = route("/bounded", "bounded");
  const post = { ...registered.methodRoutes!.GET!, method: "POST" as const };
  const postRoute: RegisteredRoute = {
    ...registered,
    methods: ["POST"],
    handlers: { POST: post.handler },
    methodRoutes: { POST: post }
  };
  await withServer(app, { routes: [postRoute] }, async baseUrl => {
    const oversizedJson = JSON.stringify({ data: "a".repeat(1024 * 1024) });
    const jsonResponse = await fetch(`${baseUrl}/bounded`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(oversizedJson)); controller.close(); } }),
      duplex: "half"
    } as RequestInit);
    assert.equal(jsonResponse.status, 413);

    const boundary = "bp-upload-boundary";
    const multipart = `--${boundary}\r\nContent-Disposition: form-data; name="payload"\r\n\r\n${"x".repeat(26 * 1024 * 1024)}\r\n--${boundary}--\r\n`;
    const multipartResponse = await fetch(`${baseUrl}/bounded`, {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(multipart)); controller.close(); } }),
      duplex: "half"
    } as RequestInit);
    assert.equal(multipartResponse.status, 413);
  }, { serviceId });
});

test("HTML renderers receive limited tenant and app presentation context", async () => {
  const serviceId = uuidv7();
  const shellServiceId = uuidv7();
  const brandedTenant = {
    ...tenant,
    branding: { brandName: "Acme", logoUrl: "https://app.local/logo.svg", primaryColor: "#123456" }
  };
  const app = {
    id: uuidv7(),
    tenantId: tenant.id,
    slug: "app",
    title: "App",
    hostnames: ["app.local"],
    originOverrides: [],
    refererOverrides: [],
    shell: { serviceId: shellServiceId, service: "bootstrap1", renderer: "bootstrap5" },
    themeConfig: { mode: "system", bootstrap: {}, light: {}, dark: {} },
    defaultRoute: "/page",
    routes: [{ id: uuidv7(), path: "/page", serviceId, viewId: "page.index", enabled: true, operations: ["page.index"] }],
    menu: [],
    slots: [],
    fragments: {},
    auth: {
      serviceId,
      loginViewId: "login.index",
      logoutViewId: "logout.index",
      refreshViewId: "refresh.index",
      expectedIssuer: "https://auth.local",
      expectedAudience: "app",
      jwksUri: "https://auth.local/.well-known/jwks.json",
      roles: []
    }
  } as unknown as BetterPortalApp;
  const pageRoute = {
    ...route("/page", "page.index"),
    methodRoutes: {
      GET: {
        ...route("/page", "page.index").methodRoutes.GET!,
        auth: { required: true, permissions: [] }
      }
    },
    renderers: {
      bootstrap5: {
        pages: [{
          rendererId: "default",
          type: "page",
          method: "GET",
          render: (_data: unknown, context: import("../src/contracts/registry.js").ViewRenderContext) => JSON.stringify(context)
        }],
        components: [],
        fragments: []
      }
    },
    statusRenderers: {
      bootstrap5: {
        401: {
          pages: [{
            rendererId: "default",
            type: "page",
            method: "GET",
            render: (_data: unknown, context: import("../src/contracts/registry.js").ViewRenderContext) => JSON.stringify(context)
          }]
        }
      }
    }
  } satisfies RegisteredRoute;

  const claims: JwtClaims = {
    iss: "https://auth.local",
    aud: "app",
    sub: "user",
    exp: Math.floor(Date.now() / 1000) + 60,
    iat: Math.floor(Date.now() / 1000),
    jti: uuidv7(),
    realm: "runtime",
    tenantId: tenant.id,
    appId: app.id,
    roles: ["reader"],
    tokenType: "access"
  };

  await withServer(app, { routes: [pageRoute] }, async (baseUrl) => {
    const unauthorized = await fetch(`${baseUrl}/page`, { headers: { accept: "text/html" } });
    assert.equal(unauthorized.status, 401);
    assert.equal((JSON.parse(await unauthorized.text()) as { app: { title: string } }).app.title, "App");

    const response = await fetch(`${baseUrl}/page`, { headers: { accept: "text/html", authorization: "Bearer valid" } });
    assert.equal(response.status, 200);
    const context = JSON.parse(await response.text()) as Record<string, any>;
    assert.deepEqual(context.tenant, {
      id: tenant.id,
      slug: "tenant",
      title: "Tenant",
      branding: brandedTenant.branding
    });
    assert.deepEqual(context.app, {
      id: app.id,
      tenantId: tenant.id,
      slug: "app",
      title: "App",
      defaultRoute: "/page",
      shell: { serviceId: shellServiceId, service: "bootstrap1", renderer: "bootstrap5" },
      auth: { serviceId, loginViewId: "login.index", logoutViewId: "logout.index" }
    });
    assert.equal(context.app.auth.expectedIssuer, undefined);
    assert.equal(context.app.routes, undefined);
  }, {
    tenant: brandedTenant,
    serviceId,
    router: {
      resolveAuth: () => ({
        verifier: { verify: async () => claims },
        appAuthConfig: { ...app.auth!, roles: [{ id: "reader", title: "Reader", permissions: [{ serviceId, viewId: "page.index", permissions: ["read"] }] }] },
        tenantId: tenant.id,
        appId: app.id
      })
    }
  });
});

test("tenant denial keeps diagnostics out of JSON, status views and SSE", async () => {
  const app = {
    id: uuidv7(), tenantId: tenant.id, slug: "app", title: "Test", hostnames: ["app.test"],
    originOverrides: [], refererOverrides: [], defaultRoute: "/page",
    shell: { serviceId: uuidv7(), service: "test", renderer: "bootstrap5" },
    themeConfig: { mode: "system", bootstrap: {}, light: {}, dark: {} },
    routes: [{ id: uuidv7(), kind: "page", path: "/page", serviceId: uuidv7(), viewId: "page.index", enabled: true, operations: ["page.index"] }],
    menu: [], slots: [], fragments: {}, shellFragments: {}
  } satisfies BetterPortalResolvedApp;
  const outcomes: unknown[][] = [];
  const warnings: unknown[][] = [];
  const h3 = createBetterPortalApp({
    createRequestObservability: () => {
      const obs = createNoopObservability();
      obs.logger.warn = (...args: unknown[]) => { warnings.push(args); };
      // Route warnings use a child span. Outcomes are recorded on the request.
      const startSpan = obs.startSpan.bind(obs);
      obs.startSpan = (...args) => {
        const child = startSpan(...args);
        child.logger.warn = obs.logger.warn;
        return child;
      };
      obs.end = (attrs = {}) => {
        outcomes.push([attrs["bp.http.outcome_code"], attrs["bp.http.outcome_reason"]]);
      };
      return obs;
    }
  });
  h3.use("/**", event => {
    Object.assign(event, { __bpApp: app, __bpTenantId: tenant.id, __bpAppId: app.id });
  });
  let calls = 0;
  const page = route("/page", "page.index", () => { calls++; return { ok: true }; });
  const denial = { allowed: false, reason: "Private synthetic diagnostic", upgradeUrl: "/upgrade", retryAfterSeconds: 30 };
  let mode = "deny";
  createH3Router({ routes: [{
    ...page,
    sse: createSse({ input: av.any(), event: av.any() }, input => input),
    statusRenderers: { bootstrap5: { 426: { pages: [{
      rendererId: "default", type: "page", method: "GET", render: data => JSON.stringify(data)
    }] } } }
  }] }, h3, {
    resolveContext: () => ({ tenant, app }),
    validateTenantApp: () => {
      if (mode === "throw") throw new Error(denial.reason);
      return mode === "allow" ? { allowed: true } : denial;
    }
  });
  const request = (accept: string, path = "/page") =>
    h3.fetch(new Request(`https://app.test${path}`, { headers: { accept } }));
  const reason = "Service unavailable for this app";
  const json = await request("application/json");
  assert.equal(json.status, 426);
  assert.equal(json.headers.get("retry-after"), "30");
  assert.deepEqual(await json.json(), { status: 426, error: "Upgrade Required", reason, upgradeUrl: "/upgrade" });
  const html = await request("text/html");
  assert.equal(html.status, 426);
  assert.match(html.headers.get("content-type") ?? "", /^text\/html/);
  assert.deepEqual(JSON.parse(await html.text()), { status: 426, reason, upgradeUrl: "/upgrade" });
  const stream = await request("text/event-stream", "/page/__sse");
  assert.equal(stream.status, 426);
  assert.deepEqual(await stream.json(), { error: reason });
  mode = "throw";
  const failed = await request("application/json");
  assert.equal(failed.status, 426);
  assert.deepEqual(await failed.json(), { status: 426, error: "Upgrade Required", reason });
  const failedStream = await request("text/event-stream", "/page/__sse");
  assert.equal(failedStream.status, 426);
  assert.deepEqual(await failedStream.json(), { error: reason });
  const deniedRoute = ["route.tenant_app_unavailable", reason];
  const deniedStream = ["tenant_app.not_allowed", reason];
  assert.deepEqual(outcomes, [deniedRoute, deniedRoute, deniedStream, deniedRoute, deniedStream]);
  assert(warnings.some(([message]) => message === "Tenant-app validation rejected"));
  assert(warnings.some(([message]) => message === "Tenant-app validation failed"));
  assert(!JSON.stringify(warnings).includes(denial.reason));
  assert.equal(calls, 0);
  mode = "allow";
  assert.deepEqual(await (await request("application/json")).json(), { ok: true });
  assert.equal(calls, 1);
});

test("authenticated BP well-known routes use route-aware auth and skip app activation", async () => {
  const app: BetterPortalApp = {
    id: uuidv7(),
    tenantId: tenant.id,
    slug: "management",
    title: "Management",
    hostnames: ["root.local"],
    originOverrides: [],
    refererOverrides: [],
    themeConfig: { mode: "system", bootstrap: {}, light: {}, dark: {} },
    defaultRoute: "/",
    routes: [],
    menu: [],
    slots: [],
    fragments: {}
  };
  const managementBase = route("/.well-known/bp/config/example", "config.example");
  const managementRoute = {
    ...managementBase,
    methodRoutes: {
      GET: { ...managementBase.methodRoutes.GET!, auth: { required: true, permissions: [] } }
    }
  } satisfies RegisteredRoute;
  let activationChecks = 0;
  const claims: JwtClaims = {
    iss: "https://auth.local",
    aud: "management",
    sub: "admin",
    exp: Math.floor(Date.now() / 1000) + 60,
    iat: Math.floor(Date.now() / 1000),
    jti: uuidv7(),
    realm: "runtime",
    tenantId: tenant.id,
    appId: app.id,
    roles: ["*"],
    tokenType: "access"
  };

  await withServer(app, { routes: [managementRoute] }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/.well-known/bp/config/example`, {
      headers: { authorization: "Bearer management-token", accept: "application/json" }
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(activationChecks, 0);
  }, {
    router: {
      resolveAuth: (_event, resolvedRoute) => {
        assert.equal(resolvedRoute, managementRoute);
        return {
          verifier: { verify: async (token) => {
            assert.equal(token, "management-token");
            return claims;
          } },
          tenantId: tenant.id,
          appId: app.id,
          platformRoot: { tenantId: tenant.id, appId: app.id }
        };
      },
      validateTenantApp: () => {
        activationChecks++;
        return { allowed: false };
      }
    }
  });
});

test("allows only app-mounted generated routes", async () => {
  const serviceId = uuidv7();
  const app: BetterPortalApp = {
    id: uuidv7(),
    tenantId: tenant.id,
    slug: "app",
    title: "App",
    hostnames: ["app.local"],
    originOverrides: [],
    refererOverrides: [],
    themeConfig: { mode: "system", bootstrap: {}, light: {}, dark: {} },
    defaultRoute: "/allowed",
    routes: [{
      id: uuidv7(),
      path: "/my/allowed",
      serviceId,
      viewId: "allowed.index",
      enabled: true,
      operations: ["allowed.index"]
    }],
    menu: [],
    slots: [],
    fragments: {}
  };

  await withServer(app, {
    routes: [
      route("/allowed", "allowed.index"),
      route("/hidden", "hidden.index")
    ]
  }, async (baseUrl) => {
    const allowed = await fetch(`${baseUrl}/allowed`, { headers: { accept: "application/json" } });
    assert.equal(allowed.status, 200);
    assert.deepEqual(await allowed.json(), { ok: true });

    const hidden = await fetch(`${baseUrl}/hidden`, { headers: { accept: "application/json" } });
    assert.equal(hidden.status, 404);
    assert.deepEqual(await hidden.json(), { error: "Route not found" });
  });
});

test("raw routes return file responses without ResponseSchema negotiation", async () => {
  const serviceId = uuidv7();
  const app: BetterPortalApp = {
    id: uuidv7(),
    tenantId: tenant.id,
    slug: "app",
    title: "App",
    hostnames: ["app.local"],
    originOverrides: [],
    refererOverrides: [],
    themeConfig: { mode: "system", bootstrap: {}, light: {}, dark: {} },
    defaultRoute: "/download",
    routes: [{
      id: uuidv7(),
      path: "/download",
      serviceId,
      viewId: "download.index",
      enabled: true,
      operations: ["download.index"]
    }],
    menu: [],
    slots: [],
    fragments: {}
  };

  await withServer(app, {
    routes: [{
      viewId: "download.index",
      path: "/download",
      methods: ["GET"],
      paramNames: [],
      schemas: {},
      handlers: {
        GET: createRawHandler({}, (ctx) => ctx.file(new Uint8Array([1, 2, 3]), {
          filename: "report.pdf",
          contentType: "application/pdf",
          size: 3
        }))
      },
      methodRoutes: {
        GET: {
          method: "GET",
          operationId: "download.index",
          title: "Download",
          description: "",
          schemas: {},
          handler: createRawHandler({}, (ctx) => ctx.file(new Uint8Array([1, 2, 3]), {
            filename: "report.pdf",
            contentType: "application/pdf",
            size: 3
          })),
          raw: true,
          auth: { required: false, permissions: [] },
          cacheHints: {},
          demoScenarios: []
        }
      },
      raw: true,
      title: "Download",
      description: "",
      auth: { required: false, permissions: [] },
      cacheHints: {},
      demoScenarios: [],
      renderers: {}
    }]
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/download`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/pdf");
    assert.equal(response.headers.get("content-length"), "3");
    assert.equal(response.headers.get("content-disposition"), 'attachment; filename="report.pdf"');
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3]);
  });
});

test("builds service and app route URLs for the current plugin service", async () => {
  const pluginId = "service.test.reports";
  const serviceInstanceId = uuidv7();
  const scopedTenant: BetterPortalTenant = {
    ...tenant,
    services: [{
      id: serviceInstanceId,
      hostname: "http://service.local",
      serviceId: pluginId,
      capabilities: [],
      deploymentMode: "self-hosted",
      createdAt: new Date(0).toISOString(),
      enabled: true
    }]
  };
  const app: BetterPortalApp = {
    id: uuidv7(),
    tenantId: scopedTenant.id,
    slug: "app",
    title: "App",
    hostnames: ["https://app.local"],
    originOverrides: [],
    refererOverrides: [],
    themeConfig: { mode: "system", bootstrap: {}, light: {}, dark: {} },
    defaultRoute: "/reports/:reportId",
    routes: [{
      id: uuidv7(),
      path: "/reports/:reportId",
      serviceId: serviceInstanceId,
      viewId: "reports.detail.index",
      enabled: true,
      operations: ["reports.detail.index"],
      resolvedMethods: ["GET"]
    }, {
      id: uuidv7(),
      path: "/self",
      serviceId: serviceInstanceId,
      viewId: "self.index",
      enabled: true,
      operations: ["self.index"],
      resolvedMethods: ["GET"]
    }],
    menu: [],
    slots: [],
    fragments: {}
  };

  await withServer(app, {
    routes: [
      { ...route("/reports/:reportId", "reports.detail.index"), sse: createSse({ input: av.any(), event: av.any() }, input => input) },
      route(
        "/self",
        "self.index",
        (ctx) => ({
          serviceUrl: ctx.route?.({ viewId: "reports.detail.index", params: { reportId: "r1" }, query: { token: "t1" } })?.absoluteApiPath ?? null,
          componentUrl: ctx.route?.({ viewId: "reports.detail.index", params: { reportId: "r1" }, component: "active" })?.viewPath ?? null,
          sseUrl: ctx.route?.({ viewId: "reports.detail.index", params: { reportId: "r1" }, sse: true, fragment: "body.live" })?.viewPath ?? null,
          uiUrl: ctx.route?.({ viewId: "reports.detail.index", params: { reportId: "r1" }, query: { token: "t1" } })?.absoluteUiPath ?? null
        }),
        av.object({ serviceUrl: av.string(), componentUrl: av.string(), sseUrl: av.string(), uiUrl: av.string() })
      )
    ]
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/self`, { headers: { accept: "application/json" } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      serviceUrl: "http://service.local/reports/r1?token=t1",
      componentUrl: "/reports/r1?_c=active",
      sseUrl: "/reports/r1/__sse?_f=body.live",
      uiUrl: "https://app.local/reports/r1?token=t1"
    });
  }, { tenant: scopedTenant, serviceId: pluginId });
});

test("absolute app route URLs prefer the matched request origin", async () => {
  const pluginId = "service.test.auth";
  const serviceInstanceId = uuidv7();
  const scopedTenant: BetterPortalTenant = {
    ...tenant,
    services: [{
      id: serviceInstanceId,
      hostname: "http://service.local",
      serviceId: pluginId,
      capabilities: [],
      deploymentMode: "self-hosted",
      createdAt: new Date(0).toISOString(),
      enabled: true
    }]
  };
  const app: BetterPortalApp = {
    id: uuidv7(),
    tenantId: scopedTenant.id,
    slug: "app",
    title: "App",
    hostnames: ["https://betterportal.cloud", "https://my.betterportal.app"],
    originOverrides: [],
    refererOverrides: [],
    themeConfig: { mode: "system", bootstrap: {}, light: {}, dark: {} },
    defaultRoute: "/login-2",
    routes: [{
      id: uuidv7(),
      path: "/login-2",
      serviceId: serviceInstanceId,
      viewId: "login.index",
      enabled: true,
      operations: ["login.index"],
      resolvedMethods: ["GET"]
    }],
    menu: [],
    slots: [],
    fragments: {}
  };

  await withServer(app, {
    routes: [
      route(
        "/login",
        "login.index",
        (ctx) => ({ uiUrl: ctx.route?.({ viewId: "login.index" })?.absoluteUiPath ?? null }),
        av.object({ uiUrl: av.string() })
      )
    ]
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/login`, {
      headers: { accept: "application/json", origin: "https://my.betterportal.app" }
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      uiUrl: "https://my.betterportal.app/login-2"
    });
  }, { tenant: scopedTenant, serviceId: pluginId });
});

test("routeUrl UI fields only resolve GET page mounts", async () => {
  const pluginId = "service.test.routes";
  const serviceInstanceId = uuidv7();
  const scopedTenant: BetterPortalTenant = {
    ...tenant,
    services: [{
      id: serviceInstanceId,
      hostname: "http://service.local",
      serviceId: pluginId,
      capabilities: [],
      deploymentMode: "self-hosted",
      createdAt: new Date(0).toISOString(),
      enabled: true
    }]
  };
  const app: BetterPortalApp = {
    id: uuidv7(),
    tenantId: scopedTenant.id,
    slug: "app",
    title: "App",
    hostnames: ["https://app.local"],
    originOverrides: [],
    refererOverrides: [],
    themeConfig: { mode: "system", bootstrap: {}, light: {}, dark: {} },
    defaultRoute: "/page",
    routes: [
      { id: uuidv7(), kind: "page", path: "/page", serviceId: serviceInstanceId, viewId: "page.index", enabled: true, operations: ["page.index"], resolvedMethods: ["GET"] },
      { id: uuidv7(), kind: "api", path: "/_bp/service/test/api", serviceId: serviceInstanceId, viewId: "api.index", enabled: true, operations: ["api.index"], resolvedMethods: ["GET"] },
      { id: uuidv7(), kind: "page", path: "/mutate", serviceId: serviceInstanceId, viewId: "mutation.index", enabled: true, operations: ["mutation.index"], resolvedMethods: ["POST"] },
      { id: uuidv7(), kind: "page", path: "/self", serviceId: serviceInstanceId, viewId: "self.index", enabled: true, operations: ["self.index"], resolvedMethods: ["GET"] }
    ],
    menu: [],
    slots: [],
    fragments: {}
  };

  await withServer(app, {
    routes: [
      route("/page", "page.index"),
      route("/api", "api.index"),
      route("/mutate", "mutation.index"),
      route("/self", "self.index", (ctx) => ({
        uiPage: ctx.route?.({ viewId: "page.index" })?.uiPath ?? null,
        uiApi: ctx.route?.({ viewId: "api.index" })?.uiPath ?? null,
        uiMutation: ctx.route?.({ viewId: "mutation.index" })?.uiPath ?? null,
        serviceApi: ctx.route?.({ viewId: "api.index" })?.apiPath ?? null,
        serviceMutation: ctx.route?.({ viewId: "mutation.index" })?.apiPath ?? null
      }), av.object({
        uiPage: av.nullable(av.string()),
        uiApi: av.nullable(av.string()),
        uiMutation: av.nullable(av.string()),
        serviceApi: av.nullable(av.string()),
        serviceMutation: av.nullable(av.string())
      }))
    ]
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/self`, { headers: { accept: "application/json" } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      uiPage: "/page",
      uiApi: null,
      uiMutation: null,
      serviceApi: "/api",
      serviceMutation: "/mutate"
    });
  }, { tenant: scopedTenant, serviceId: pluginId });
});

test("route helpers resolve dependency services from the application route index", async () => {
  const sourcePluginId = "service.test.source";
  const authPluginId = "service.test.auth";
  const sourceServiceId = uuidv7();
  const authServiceId = uuidv7();
  const scopedTenant: BetterPortalTenant = {
    ...tenant,
    services: [{
      id: sourceServiceId,
      hostname: "http://source.local",
      serviceId: sourcePluginId,
      capabilities: [],
      deploymentMode: "self-hosted",
      createdAt: new Date(0).toISOString(),
      enabled: true
    }, {
      id: authServiceId,
      hostname: "http://auth.local",
      serviceId: authPluginId,
      capabilities: [],
      deploymentMode: "self-hosted",
      createdAt: new Date(0).toISOString(),
      enabled: true
    }]
  };
  const selfMount = {
    id: uuidv7(), kind: "page" as const, path: "/self", serviceId: sourceServiceId,
    viewId: "self.index", enabled: true, operations: ["self.index"], resolvedMethods: ["GET"]
  };
  const app: BetterPortalResolvedApp = {
    id: uuidv7(),
    tenantId: scopedTenant.id,
    slug: "app",
    title: "App",
    hostnames: ["https://app.local"],
    originOverrides: [],
    refererOverrides: [],
    shell: { serviceId: sourceServiceId, service: "test", renderer: "bootstrap5" },
    themeConfig: { mode: "system", bootstrap: {}, light: {}, dark: {} },
    defaultRoute: "/self",
    routes: [selfMount],
    appRoutes: [selfMount, {
      id: uuidv7(), kind: "page", path: "/login", serviceId: authServiceId,
      viewId: "login.index", resolvedServicePath: "/login", enabled: true, operations: ["login.index"], resolvedMethods: ["GET"]
    }, {
      id: uuidv7(), kind: "api", path: `/_bp/service/${authServiceId}/exchange`, serviceId: authServiceId,
      viewId: "auth.exchange", resolvedServicePath: "/exchange", enabled: true, operations: ["auth.exchange"], resolvedMethods: ["POST"]
    }],
    menu: [],
    slots: [],
    fragments: {}
  };

  const sourceRoute = {
    ...route("/self", "self.index", (ctx) => ({
      aliasService: ctx.route?.({ viewId: "auth.exchange", method: "POST", serviceId: "auth" })?.absoluteApiPath ?? null,
      instanceService: ctx.route?.({ viewId: "auth.exchange", method: "POST", serviceId: authServiceId })?.apiPath ?? null,
      aliasUi: ctx.route?.({ viewId: "login.index", serviceId: "auth" })?.uiPath ?? null,
      localCollision: ctx.route?.({ viewId: "auth.exchange" })?.apiPath ?? null
    }), av.object({
      aliasService: av.nullable(av.string()),
      instanceService: av.nullable(av.string()),
      aliasUi: av.nullable(av.string()),
      localCollision: av.nullable(av.string())
    })),
    renderers: {
      bootstrap5: {
        pages: [{
          rendererId: "default",
          type: "page" as const,
          method: "GET" as const,
          render: (_data: unknown, ctx: import("../src/contracts/registry.js").ViewRenderContext) => JSON.stringify({
            service: ctx.route({ viewId: "auth.exchange", method: "POST", serviceId: "auth" })?.absoluteApiPath,
            ui: ctx.route({ viewId: "login.index", serviceId: "auth" })?.uiPath
          })
        }],
        components: [],
        fragments: []
      }
    }
  } satisfies RegisteredRoute;

  await withServer(app, {
    dependencies: { auth: authPluginId },
    routes: [sourceRoute]
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/self`, { headers: { accept: "application/json" } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      aliasService: "http://auth.local/exchange",
      instanceService: "/exchange",
      aliasUi: "/login",
      localCollision: null
    });
    const html = await fetch(`${baseUrl}/self`, { headers: { accept: "text/html" } });
    assert.equal(html.status, 200);
    assert.deepEqual(JSON.parse(await html.text()), {
      service: "http://auth.local/exchange",
      ui: "/login"
    });
  }, { tenant: scopedTenant, serviceId: sourcePluginId });
});

test("route caller modes default to user and delegated calls verify both credentials", async () => {
  const serviceId = uuidv7();
  const sourceServiceId = uuidv7();
  const app: BetterPortalApp = {
    id: uuidv7(),
    tenantId: tenant.id,
    slug: "caller-modes",
    title: "Caller modes",
    hostnames: ["caller.local"],
    originOverrides: [],
    refererOverrides: [],
    themeConfig: { mode: "system", bootstrap: {}, light: {}, dark: {} },
    defaultRoute: "/delegated",
    routes: [
      { id: uuidv7(), path: "/delegated", serviceId, viewId: "delegated.action", enabled: true, operations: ["delegated.action"] },
      { id: uuidv7(), path: "/user", serviceId, viewId: "user.action", enabled: true, operations: ["user.action"] }
    ],
    menu: [],
    slots: [],
    fragments: {}
  };
  const responseSchema = av.object({ mode: av.string(), user: av.bool(), service: av.bool() });
  const delegatedBase = route("/delegated", "delegated.action", (ctx) => ({
      mode: ctx.callerMode ?? "none",
      user: Boolean(ctx.user),
      service: Boolean(ctx.serviceCaller)
    }), responseSchema);
  const delegatedRoute = {
    ...delegatedBase,
    methodRoutes: {
      GET: { ...delegatedBase.methodRoutes.GET!, auth: { required: true, callers: ["delegated"], permissions: [] } }
    }
  } satisfies RegisteredRoute;
  const userBase = route("/user", "user.action");
  const userRoute = {
    ...userBase,
    methodRoutes: {
      GET: { ...userBase.methodRoutes.GET!, auth: { required: true, permissions: [] } }
    }
  } satisfies RegisteredRoute;
  const now = Math.floor(Date.now() / 1000);
  const userClaims: JwtClaims = {
    iss: "https://auth.local",
    aud: "caller-modes",
    sub: "user",
    exp: now + 60,
    iat: now,
    jti: uuidv7(),
    realm: "runtime",
    tenantId: tenant.id,
    appId: app.id,
    roles: ["reader"],
    tokenType: "access"
  };
  const serviceToken = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "BP-S2S-JWT", kid: "test" })).toString("base64url")}.${Buffer.from("{}").toString("base64url")}.signature`;

  await withServer(app, { routes: [delegatedRoute, userRoute] }, async (baseUrl) => {
    const headers = {
      authorization: "Bearer user-token",
      "x-bp-service-authorization": `Bearer ${serviceToken}`,
      "x-bp-service-id": sourceServiceId,
      "x-bp-tenant-id": tenant.id,
      "x-bp-app-id": app.id,
      accept: "application/json"
    };
    const delegated = await fetch(`${baseUrl}/delegated`, { headers });
    assert.equal(delegated.status, 200);
    assert.deepEqual(await delegated.json(), { mode: "delegated", user: true, service: true });

    assert.equal((await fetch(`${baseUrl}/delegated`, { headers: { authorization: "Bearer user-token" } })).status, 403);
    assert.equal((await fetch(`${baseUrl}/delegated`, { headers: { ...headers, "x-bp-tenant-id": uuidv7() } })).status, 401);
    assert.equal((await fetch(`${baseUrl}/user`, {
      headers: { ...headers, authorization: `Bearer ${serviceToken}`, "x-bp-service-authorization": "" }
    })).status, 403);
  }, {
    serviceId,
    router: {
      resolveAuth: () => ({
        verifier: { verify: async (token) => {
          assert.equal(token, "user-token");
          return userClaims;
        } },
        serviceVerifier: { verify: async (token, context) => {
          assert.equal(token, serviceToken);
          assert.equal(context.mode, "delegated");
          assert.equal(context.sourceServiceId, sourceServiceId);
          return {
            iss: sourceServiceId,
            sub: sourceServiceId,
            aud: serviceId,
            tenantId: tenant.id,
            appId: app.id,
            bindingId: uuidv7(),
            iat: now,
            exp: now + 60,
            jti: uuidv7(),
            tokenType: "service"
          };
        } },
        tenantId: tenant.id,
        appId: app.id,
        appAuthConfig: { serviceId, expectedIssuer: "https://auth.local", expectedAudience: "caller-modes", jwksUri: "https://auth.local/jwks", roleClaimPath: "roles", roles: [{ id: "reader", title: "Reader", permissions: [
          { serviceId, viewId: "delegated.action", permissions: ["read"] }, { serviceId, viewId: "user.action", permissions: ["read"] }
        ] }] }
      })
    }
  });
});

test("elevation is enforced before effects; root and conditional handlers cannot bypass it", async () => {
  const serviceId = uuidv7();
  const app = { id: uuidv7(), tenantId: tenant.id, slug: "app", title: "App", hostnames: ["app.local"], originOverrides: [], refererOverrides: [], themeConfig: { mode: "system", bootstrap: {}, light: {}, dark: {} }, defaultRoute: "/secure", routes: [], menu: [], slots: [], fragments: {} } as unknown as BetterPortalApp;
  let effects = 0;
  const secured = route("/secure", "secure.index", () => { effects++; return { ok: true }; });
  secured.methodRoutes.GET!.auth = { required: false, permissions: [], elevation: { minimum: "mfa" } };
  const conditional = route("/conditional", "conditional.index", ctx => { ctx.requireElevation!({ minimum: "mfa" }); effects++; return { ok: true }; });
  conditional.methodRoutes.GET!.auth = { required: true, permissions: [] };
  app.routes = [secured, conditional].map(r => ({ id: uuidv7(), path: r.path, serviceId, viewId: r.viewId, enabled: true, operations: [r.viewId] }));
  let claims: JwtClaims = { iss: "test", aud: "test", sub: "root", jti: uuidv7(), iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 60, ...{ tenantId: tenant.id, appId: app.id }, roles: ["*"], realm: "runtime", tokenType: "access" };
  await withServer(app, { routes: [secured, conditional] }, async baseUrl => {
    for (const path of ["/secure", "/conditional"]) {
      const response = await fetch(baseUrl + path, { headers: { Authorization: "Bearer valid", Accept: "application/json" } });
      assert.equal(response.status, 401); assert.ok(response.headers.has("BP-Auth-Challenge"));
    }
    assert.equal(effects, 0);
    const missing = await fetch(baseUrl + "/secure", { headers: { Accept: "application/json" } });
    assert.equal(missing.status, 401); assert.equal(missing.headers.has("BP-Auth-Challenge"), false);
    claims = { ...claims, elevation: { assurance: "mfa", verifiedAt: claims.iat, expiresAt: claims.exp } };
    for (const path of ["/secure", "/conditional"]) assert.equal((await fetch(baseUrl + path, { headers: { Authorization: "Bearer valid", Accept: "application/json" } })).status, 200);
    assert.equal(effects, 2);
  }, { serviceId, router: { resolveAuth: () => ({ verifier: { verify: async () => claims }, tenantId: tenant.id, appId: app.id, platformRoot: { tenantId: tenant.id, appId: app.id } }) } });
});

test("renderer destinations encode queries and expose both service and mounted UI paths", async () => {
  const observability = createNoopObservability();
  observability.startSpan = () => observability;
  const serviceId = uuidv7();
  const app = {
    id: uuidv7(), tenantId: tenant.id, slug: "navigation", title: "Navigation",
    hostnames: ["app.local"], originOverrides: [], refererOverrides: [],
    shell: { serviceId, service: "test", renderer: "bootstrap5" },
    themeConfig: { mode: "system", bootstrap: {}, light: {}, dark: {} },
    defaultRoute: "/archive/call", menu: [], slots: [], fragments: {},
    routes: [{ id: uuidv7(), kind: "page", path: "/archive/call", serviceId,
      viewId: "archive.call", resolvedServicePath: "/call", enabled: true,
      operations: ["archive.call"], resolvedMethods: ["GET"] }]
  } as BetterPortalApp;
  const pageRoute = {
    ...route("/call", "archive.call"),
    renderers: {
      bootstrap5: {
        pages: [{
          rendererId: "default", type: "page" as const, method: "GET" as const,
          render: (_data: unknown, ctx: import("../src/contracts/registry.js").ViewRenderContext) => {
            assert.equal(ctx.route({ viewId: "archive.call", query: { id: "call 42&x" } })?.apiPath, "/call?id=call+42%26x");
            assert.equal(ctx.route({ viewId: "archive.call", query: { id: "call 42&x" } })?.uiPath, "/archive/call?id=call+42%26x");
            assert.equal(ctx.route({ viewId: "missing.page" }), null);
            const target = ctx.route({ viewId: "archive.call" })!;
            return `<a href="${target.uiPath}">Call</a><form action="${target.apiPath}"></form>`;

          }
        }],
        components: [], fragments: []
      }
    }
  } satisfies RegisteredRoute;
  await withServer(app, { routes: [pageRoute] }, async baseUrl => {
    const response = await fetch(`${baseUrl}/call`, { headers: { accept: "text/html" } });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /href="\/archive\/call"/);
    assert.match(body, /action="\/call"/);

  }, { serviceId, router: { createRequestObservability: () => observability } });
});


test("renderer app URLs resolve parameterized mounts and reject missing or ambiguous mounts", async () => {
  const serviceId = uuidv7();
  for (const paths of [[], ["/archive/call/:id"], ["/archive/call/:id", "/alternate/call/:id"]]) {
    const app = {
      id: uuidv7(), tenantId: tenant.id, slug: "navigation", title: "Navigation",
      hostnames: ["app.local"], originOverrides: [], refererOverrides: [],
      shell: { serviceId, service: "test", renderer: "bootstrap5" },
      themeConfig: { mode: "system", bootstrap: {}, light: {}, dark: {} },
      defaultRoute: "/source", menu: [], slots: [], fragments: {},
      routes: [{ id: uuidv7(), kind: "page", path: "/source", serviceId,
        viewId: "source", resolvedServicePath: "/source", enabled: true,
        operations: ["source"], resolvedMethods: ["GET"] },
      ...paths.map(path => ({ id: uuidv7(), kind: "page", path, serviceId,
        viewId: "archive.call", resolvedServicePath: "/call/:id", enabled: true,
        operations: ["archive.call"], resolvedMethods: ["GET"] }))]
    } as BetterPortalApp;
    const source = {
      ...route("/source", "source"),
      renderers: { bootstrap5: {
        pages: [{ rendererId: "default", type: "page" as const, method: "GET" as const,
          render: (_data: unknown, ctx: import("../src/contracts/registry.js").ViewRenderContext) => {
            const options = { params: { id: "call 42" }, query: { tab: "recording" } };
            return JSON.stringify({ service: ctx.route({ viewId: "archive.call", ...options })?.apiPath,
              app: ctx.route({ viewId: "archive.call", ...options })?.uiPath,
              missingParams: ctx.route({ viewId: "archive.call" }) });
          }
        }], components: [], fragments: []
      } }
    } satisfies RegisteredRoute;
    await withServer(app, { routes: [source, route("/call/:id", "archive.call")] }, async baseUrl => {
      const response = await fetch(`${baseUrl}/source`, { headers: { accept: "text/html" } });
      assert.equal(response.status, 200);
      assert.deepEqual(JSON.parse(await response.text()), {
        service: "/call/call%2042?tab=recording",
        app: paths.length === 1 ? "/archive/call/call%2042?tab=recording" : null,
        missingParams: null
      }, `mounts: ${paths.join(", ") || "none"}`);
    }, { serviceId });
  }
});

test("BPRoute rejects user controls for required service/delegated-only operations", async () => {
  const { BPRoute } = await import("../src/runtime/element.js");
  const serviceId = uuidv7();
  const app = { id: uuidv7(), tenantId: tenant.id, slug: "app", title: "App", hostnames: ["app.local"], originOverrides: [], refererOverrides: [], themeConfig: { mode: "system", bootstrap: {}, light: {}, dark: {} }, shell: { serviceId, service: "test", renderer: "bootstrap5" }, defaultRoute: "/page", menu: [], slots: [], fragments: {}, routes: [] } as unknown as BetterPortalApp;
  const page = route("/page", "page");
  page.methodRoutes.GET!.auth = { required: true, permissions: [] };
  const target = route("/target", "target");
  target.renderers = { bootstrap5: { pages: [{ rendererId: "default", type: "page", method: "GET", render: () => "target" }], components: [], fragments: [] } };
  page.renderers = { bootstrap5: { pages: [{ rendererId: "default", type: "page", method: "GET", render: (_data, ctx) => BPRoute({ ctx, viewId: "target", children: '<bp-ok>Allowed</bp-ok><bp-noperm>Denied</bp-noperm>' }) }], components: [], fragments: [] } };
  app.routes = [page, target].map(r => ({ id: uuidv7(), kind: "page", resolvedMethods: ["GET"], path: r.path, resolvedServicePath: r.path, serviceId, viewId: r.viewId, enabled: true, operations: [r.viewId] }));
  const now = Math.floor(Date.now() / 1000);
  let claims: JwtClaims = { iss: "test", aud: "test", sub: "root", jti: uuidv7(), iat: now, exp: now + 60, tenantId: tenant.id, appId: app.id, roles: ["*"], realm: "runtime", tokenType: "access" };
  await withServer(app, { routes: [page, target] }, async baseUrl => {
    for (const callers of [["service"], ["delegated"], ["user"]] as const) {
      target.methodRoutes.GET!.auth = { required: true, permissions: [], callers: [...callers] };
      const response = await fetch(baseUrl + "/page", { headers: { Authorization: "Bearer valid", Accept: "text/html", "BP-Renderer": "bootstrap5" } });
      assert.equal(response.status, 200);
      const html = await response.text();
      assert.match(html, callers[0] === "user" ? /data-bp-state="ok"/ : /data-bp-state="noperm"/);
    }
    target.methodRoutes.GET!.auth = { required: true, callers: ["user"], permissions: [], elevation: { minimum: "mfa" } };
    const elevated = await fetch(baseUrl + "/page", { headers: { Authorization: "Bearer valid", Accept: "text/html" } });
    assert.equal(elevated.status, 200);
    assert.match(await elevated.text(), /data-bp-state="noperm"/);
    target.methodRoutes.GET!.auth = { required: false, permissions: [{ serviceId, viewId: "target", permissions: ["read"] }] };
    page.methodRoutes.GET!.auth = { required: false, permissions: [] };
    claims = { ...claims, roles: [] };
    for (const headers of [{ Accept: "text/html" }, { Accept: "text/html", Authorization: "Bearer valid" }]) {
      const optional = await fetch(baseUrl + "/page", { headers });
      assert.equal(optional.status, 200);
      assert.match(await optional.text(), /data-bp-state="ok"/);
      const actual = await fetch(baseUrl + "/target", { headers: { ...headers, Accept: "application/json" } });
      assert.equal(actual.status, 200);
    }
    target.methodRoutes.GET!.auth.elevation = { minimum: "mfa" };
    const anonymousElevation = await fetch(baseUrl + "/page", { headers: { Accept: "text/html" } });
    assert.match(await anonymousElevation.text(), /data-bp-state="noauth"/);
    claims = { ...claims, elevation: { assurance: "mfa", verifiedAt: now, expiresAt: now + 60 } };
    const optionalElevated = await fetch(baseUrl + "/page", { headers: { Authorization: "Bearer valid", Accept: "text/html" } });
    assert.match(await optionalElevated.text(), /data-bp-state="ok"/);
  }, { serviceId, router: { resolveAuth: () => ({ verifier: { verify: async () => claims }, tenantId: tenant.id, appId: app.id, platformRoot: { tenantId: tenant.id, appId: app.id } }) } });
});

test("configured non-multipart capacity applies to actual chunked Node HTTP requests", async () => {
  const serviceId = uuidv7();
  const app = { id: uuidv7(), tenantId: tenant.id, hostnames: ["app.local"], routes: [
    { id: uuidv7(), path: "/bounded", serviceId, viewId: "bounded", enabled: true, operations: ["bounded"] }
  ], slots: [], fragments: {} } as unknown as BetterPortalApp;
  let calls = 0;
  const registered = route("/bounded", "bounded", () => { calls++; return { ok: true }; });
  const post = { ...registered.methodRoutes!.GET!, method: "POST" as const };
  const postRoute: RegisteredRoute = {
    ...registered, methods: ["POST"], handlers: { POST: post.handler }, methodRoutes: { POST: post }
  };
  const bound = 1024 * 1024 + 128;
  await withServer(app, { routes: [postRoute] }, async baseUrl => {
    for (const size of [bound, bound + 1]) {
      const prefix = JSON.stringify({ text: "é漢", base64: "AAECAwQ=", padding: "" });
      const bytes = new TextEncoder().encode(prefix.replace('"padding":""', `"padding":"${"x".repeat(size - Buffer.byteLength(prefix))}"`));
      assert.equal(bytes.byteLength, size);
      for (const streamed of [false, true]) {
        let offset = 0;
        const body = streamed ? new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset === bytes.length) { controller.close(); return; }
            controller.enqueue(bytes.subarray(offset, offset + 8192));
            offset = Math.min(offset + 8192, bytes.length);
          }
        }) : bytes;
        const response = await fetch(`${baseUrl}/bounded`, {
          method: "POST", headers: { "content-type": "application/json" }, body, duplex: "half"
        } as RequestInit);
        assert.equal(response.status, size === bound ? 200 : 413);
        await response.arrayBuffer();
      }
    }
    assert.equal(calls, 2);
  }, { serviceId, router: { maxJsonBodyBytes: bound } });
});
