import { filterFields } from "../runtime/permissions.js";
import { servicePermissions } from "../runtime/userChecks.js";
import { PublicFailure } from "../runtime/publicError.js";
import * as av from "anyvali";
import { matchesAppAudience } from "../runtime/auth/appAudience.js";
import { effectiveRouteAuth, hasRoutePermissions, resolvePermissionServiceId } from "../runtime/auth/routePolicy.js";
import { createRouteResult, viewRouteResolver, type RouteAccess } from "../runtime/routeResult.js";
import { routeMountServicePath, safeServiceBaseUrl } from "../runtime/configProvider.js";
import type { RouteInput, RouteOptions, RouteResolver } from "../contracts/routing.js";
import { ElevationRequired, requireElevation, elevationResponse } from "../runtime/auth/elevation.js";
import { createEventStream, getRequestIP, getRequestURL } from "h3";
import { decodeFormBody } from "./formBody.js";
import type { HttpMethod } from "../contracts/common.js";
import type { JsonValue } from "../contracts/json.js";
import type { BpSchemaOutput, PluginManifest } from "../contracts/manifest.js";
import { renderThemeLlmsDrop, ThemeLlmsDocumentPaths, type ThemeLlmsContext } from "../runtime/llms.js";
import type { BetterPortalObservability, ObservabilityAttributes } from "../contracts/observability.js";
import type { BPRouteReference, BetterPortalRegistry, RegisteredRoute, ViewRenderContext } from "../contracts/registry.js";
import type {
  ApiAuthRequirement,
  FileResponseOptions,
  JwtVerifier,
  MultipartRequest,
  RawResponseBody,
  RouteHandler,
  RouteHandlerContext,
  SseMapperContext,
  ServiceTokenVerifier,
  UploadedFile,
  ValidatedServiceClaims,
  ValidatedUserClaims
} from "../contracts/route.js";
import type { BetterPortalApp, BetterPortalRouteChrome } from "../contracts/platformConfig.js";
import { BetterPortalRouteChromeSchema } from "../contracts/chrome.js";
import { isStreamHandler, type BpStreamHandler, type StreamShellContext } from "../contracts/streaming.js";
import { driveStream, driveStreamBuffered, ndjsonStreamResponse } from "../runtime/stream.js";
import type { AppAuthConfig, JwtClaims } from "../contracts/auth.js";
import type { ApiCallerMode } from "../contracts/m2m.js";
import {
  acceptHeaderFromEvent,
  annotateCoreHttpOutcome,
  annotateHttpOutcome,
  ensureCoreHttpOutcome,
  eventObservability,
  withHttpFailureHandling,
  htmlResponse,
  jsonResponse,
  redactTelemetryUrl,
  withCoreHttpOutcome,
  type BetterPortalEvent,
  type BetterPortalH3App
} from "../runtime/h3.js";
import { buildHostCandidates, hostFromHeaderValue, toHtmlString } from "../runtime/http.js";
import { parseAcceptHeader, resolveRequestedRepresentation } from "../runtime/media.js";
import { resolveRenderer } from "../runtime/registry.js";
import { createBpHeadersCollector } from "../runtime/bpHeaders.js";
import { isServiceToken } from "../runtime/auth/serviceToken.js";
import {
  resolveStatusRenderer,
  shouldFallThroughToDefaultRenderer,
  statusForbidsBody
} from "../runtime/statusViews.js";

// -- Helpers ----------------------------------------------------------

type MethodRegistrar = (path: string, handler: (event: BetterPortalEvent) => Response | Promise<Response>) => void;

const METHOD_WRITE_BODY: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH"]);
/** Host-owned non-multipart write-body bound, measured in encoded bytes. */
export const MaxJsonBodyBytesSchema = av.int().min(1).max(Number.MAX_SAFE_INTEGER).default(1024 * 1024);
const MAX_BUFFERED_MULTIPART_BYTES = 25 * 1024 * 1024;
const MAX_MULTIPART_BODY_BYTES = MAX_BUFFERED_MULTIPART_BYTES + 128 * 1024;
const PLATFORM_ROOT_PERMISSION_ROLE_ID = "*";

class MultipartTooLargeError extends Error {
  constructor() {
    super("Multipart payload exceeds buffered upload limit");
  }
}

async function readBoundedRouteBody(event: BetterPortalEvent, maxBytes: number): Promise<Uint8Array | Response> {
  const declaredLength = event.req.headers.get("content-length");
  if (declaredLength !== null && /^\d+$/.test(declaredLength) && Number(declaredLength) > maxBytes) {
    void event.req.body?.cancel().catch(() => undefined);
    return coreJsonResponse({ error: "Request body too large" }, 413, "request.body.too_large", "Request body too large");
  }
  const reader = event.req.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let used = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > maxBytes - used) {
        void reader.cancel().catch(() => undefined);
        return coreJsonResponse({ error: "Request body too large" }, 413, "request.body.too_large", "Request body too large");
      }
      chunks.push(value);
      used += value.byteLength;
    }
  } catch {
    return coreJsonResponse({ error: "Invalid request body" }, 400, "request.body.invalid", "Invalid request body");
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(used);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

type RuntimeRouteHandlerContext = RouteHandlerContext<any, any, any, any> & { readonly plugin?: unknown };
type RuntimeSseMapperContext = SseMapperContext & { readonly plugin?: unknown };

export interface H3RouterObservabilityOptions {
  /** Encoded-byte limit for non-multipart POST/PUT/PATCH bodies; defaults to 1 MiB. */
  readonly maxJsonBodyBytes?: number;
  createRequestObservability?: (
    name: string,
    attributes: ObservabilityAttributes
  ) => BetterPortalObservability;
  /** Identifier of the service hosting this router (used by ctx.serviceId). */
  serviceId?: string;
  /** Current installed instance used for URL resolution; evaluated after configuration/installation changes. */
  resolveRouteServiceId?: () => string | undefined;
  /** Resolve auth context for a request. Protected operations fail closed when no auth context is available. */
  resolveAuth?: (event: BetterPortalEvent, route: RegisteredRoute) => Promise<H3AuthContext | undefined> | H3AuthContext | undefined;
  /**
   * Validate that the resolved (tenantId, appId) is allowed to use this service.
   * Returning `{ allowed: false }` emits 426 Upgrade Required with optional upgradeUrl.
   * Called for every request after tenant/app context is resolved.
   */
  validateTenantApp?: (tenantId: string, appId: string) => Promise<import("../contracts/auth.js").TenantAppValidation> | import("../contracts/auth.js").TenantAppValidation;
  /** Extra per-request context supplied by the host service/plugin. */
  resolveContext?: (event: BetterPortalEvent, route: RegisteredRoute) => Promise<Partial<RuntimeRouteHandlerContext>> | Partial<RuntimeRouteHandlerContext>;
}

type RequiredHandlerContext =
  Omit<Partial<RuntimeRouteHandlerContext>, "response" | "file">
  & Pick<RuntimeRouteHandlerContext, "tenant" | "app">;
type ViewRenderContextSource = Pick<RouteHandlerContext, "tenant" | "app" | "method" | "path" | "params" | "query" | "route" | "can">;

export interface H3AuthContext {
  /** Concrete owning binding, resolved by the host from trusted scoped configuration. */
  readonly permissionServiceId?: string | null;
  readonly verifier?: JwtVerifier;
  readonly serviceVerifier?: ServiceTokenVerifier;
  readonly tenantId: string;
  readonly appId: string;
  readonly appAuthConfig?: AppAuthConfig;
  /**
   * Service-id alias map: tenant service-instance id (UUIDv7) → pluginId.
   * Role grants in app.auth reference instance ids; route auth requirements
   * are authored against pluginIds. The permission check accepts either.
   */
  readonly serviceIdAliases?: Readonly<Record<string, string>>;
  readonly platformRoot?: {
    readonly tenantId?: string;
    readonly appId?: string;
  };
}

interface RequiredPermissionDescriptor {
  readonly serviceId: string;
  readonly viewId: string;
  readonly permissions: ReadonlyArray<string>;
}

function methodRegistrar(app: BetterPortalH3App, method: HttpMethod): MethodRegistrar {
  switch (method) {
    case "GET": return (p, h) => app.get(p, h);
    case "POST": return (p, h) => app.post(p, h);
    case "PUT": return (p, h) => app.put(p, h);
    case "PATCH": return (p, h) => app.patch(p, h);
    case "DELETE": return (p, h) => app.delete(p, h);
    case "OPTIONS": return (p, h) => app.options(p, h);
  }
}

function queryFromUrl(url: URL, application = false): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of url.searchParams.entries()) {
    if (application && (key === "_f" || key === "_c")) continue;
    result[key] = value;
  }
  return result;
}

function headersFromEvent(event: BetterPortalEvent): Record<string, string> {
  const result: Record<string, string> = {};
  const raw = event.req.headers;
  if (raw instanceof Headers) {
    raw.forEach((value, key) => { result[key] = value; });
  }
  return result;
}

function parseRouteParams(
  rawParams: Record<string, string>,
  schema: RegisteredRoute["schemas"]["params"]
): Record<string, string> | Response {
  try {
    const params = Object.fromEntries(Object.entries(rawParams).map(([name, value]) => [name, decodeURIComponent(value)]));
    for (const [name, value] of Object.entries(params)) {
      if (!value || value.length > 100) {
        return coreJsonResponse(
          { error: `Invalid path parameter: ${name}` },
          400,
          "request.params.invalid",
          `Invalid path parameter: ${name}`,
          { "bp.request.parameter": name }
        );
      }
    }
    return schema ? schema.parse(params) as Record<string, string> : params;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return coreJsonResponse({
      error: "Invalid path parameters",
      detail: reason
    }, 400, "request.params.invalid", reason);
  }
}

function escapeContentDispositionValue(value: string): string {
  return value.replace(/["\\\r\n]/g, "_");
}

function responseHelper(body: RawResponseBody = null, init: ResponseInit = {}): Response {
  return new Response(body, init);
}

function coreResponse(
  response: Response,
  code: string,
  reason: string,
  attributes?: ObservabilityAttributes
): Response {
  return withCoreHttpOutcome(response, { code, reason, attributes });
}

function coreJsonResponse(
  body: JsonValue,
  status: number,
  code: string,
  reason: string,
  attributes?: ObservabilityAttributes,
  headers?: HeadersInit
): Response {
  return coreResponse(jsonResponse(body, status, headers), code, reason, attributes);
}

function parseRequestValue<T>(
  schema: { parse(value: unknown): T },
  value: unknown,
  code: string,
  target: string
): { value: T } | { response: Response } {
  try {
    return { value: schema.parse(value) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      response: coreJsonResponse(
        { error: `Invalid ${target}`, detail: reason },
        400,
        code,
        reason,
        { "bp.request.validation_target": target }
      )
    };
  }
}

function fileResponseHelper(body: RawResponseBody, options: FileResponseOptions = {}): Response {
  const headers = new Headers(options.headers);
  if (options.contentType && !headers.has("content-type")) headers.set("content-type", options.contentType);
  if (typeof options.size === "number" && !headers.has("content-length")) headers.set("content-length", String(options.size));
  if (options.filename && !headers.has("content-disposition")) {
    headers.set("content-disposition", `${options.disposition ?? "attachment"}; filename="${escapeContentDispositionValue(options.filename)}"`);
  }
  return new Response(body, { status: options.status ?? 200, headers });
}

async function formDataToRequest(fd: FormData): Promise<{ body: Record<string, unknown>; multipart: MultipartRequest }> {
  const body = decodeFormBody(fd);
  const fields: MultipartRequest["fields"] = {};
  const files: MultipartRequest["files"] = {};
  let totalFileBytes = 0;

  const pushValue = <T>(target: Record<string, T | T[]>, key: string, value: T) => {
    const existing = Object.hasOwn(target, key) ? target[key] : undefined;
    if (existing === undefined) target[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else target[key] = [existing, value];
  };

  for (const [key, value] of fd) {
    if (typeof value === "string") {
      pushValue(fields, key, value);
    } else {
      totalFileBytes += value.size;
      if (totalFileBytes > MAX_BUFFERED_MULTIPART_BYTES) {
        throw new MultipartTooLargeError();
      }
      const file: UploadedFile = {
        fieldName: key,
        filename: value.name,
        contentType: value.type || "application/octet-stream",
        size: value.size,
        data: new Uint8Array(await value.arrayBuffer())
      };
      pushValue(files, key, file);
    }
  }

  return { body, multipart: { fields, files } };
}

async function resolveRequiredHandlerContext(
  event: BetterPortalEvent,
  routerOptions: H3RouterObservabilityOptions,
  route: RegisteredRoute
): Promise<RequiredHandlerContext | null> {
  const extraContext = await routerOptions.resolveContext?.(event, route) ?? {};
  return extraContext.tenant && extraContext.app
    ? extraContext as RequiredHandlerContext
    : null;
}

export function isBpManagementAuthRoute(route: RegisteredRoute): boolean {
  if (route.path.startsWith("/.well-known/bp/auth/users/")) return false;
  return Object.values(route.methodRoutes ?? {}).some((operation) => operation?.auth.required) && (
    route.path === "/.well-known/bp"
    || route.path.startsWith("/.well-known/bp/")
  );
}

export function isBpManagementAuthPath(routes: ReadonlyArray<RegisteredRoute>, pathname: string): boolean {
  return routes.some((route) => isBpManagementAuthRoute(route) && routePathsMatch(route.path, pathname));
}

/**
 * Extract the `fragment` parameter from the Accept header.
 * Format: `text/html; fragment=nav.profile`
 */
function fragmentFromAcceptHeader(headerValue?: string): string | undefined {
  const entries = parseAcceptHeader(headerValue);
  for (const entry of entries) {
    if (entry.mediaType === "text/html" && entry.parameters.fragment) {
      return entry.parameters.fragment;
    }
  }
  return undefined;
}

function chromeContentTypeParams(chrome?: BetterPortalRouteChrome): string {
  if (!chrome) return "";
  const params: string[] = [];
  for (const [rawKey, value] of Object.entries(chrome)) {
    if (!["string", "number", "boolean"].includes(typeof value) && !Array.isArray(value)) continue;
    if (typeof value === "number" && !Number.isFinite(value)) continue;
    const key = rawKey
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .replace(/[_\s]+/g, "-")
      .toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(key)) continue;
    const stringValue = Array.isArray(value) ? encodeURIComponent(JSON.stringify(value))
      : typeof value === "string" ? encodeURIComponent(value) : String(value);
    params.push(`bp-chrome-${key}=${stringValue}`);
    if (Array.isArray(value)) params.push(`bp-array-chrome-${key}=true`);
  }
  return params.length ? `; ${params.join("; ")}` : "";
}

function htmlContentType(mode: string, chrome?: BetterPortalRouteChrome): string {
  return `text/html; mode=${mode}${chromeContentTypeParams(chrome)}`;
}

function rendererFromEvent(event: BetterPortalEvent): string | undefined {
  return (event as unknown as { __bpApp?: { shell?: { renderer?: string } } }).__bpApp?.shell?.renderer;
}

async function prepareSseContext(
  registryRoutes: ReadonlyArray<RegisteredRoute>,
  dependencyAliases: Readonly<Record<string, string>>,
  route: RegisteredRoute,
  event: BetterPortalEvent,
  obs: BetterPortalObservability | undefined,
  routerOptions: H3RouterObservabilityOptions
): Promise<RuntimeRouteHandlerContext | Response> {
  const operation = route.methodRoutes?.GET;
  if (!operation) {
    return coreJsonResponse({ error: "SSE GET operation metadata is missing" }, 500, "route.operation_missing", "SSE GET operation metadata is missing");
  }
  const url = getRequestURL(event);
  const rawQuery = queryFromUrl(url, true);
  const queryResult = operation.schemas.query
    ? parseRequestValue(operation.schemas.query, rawQuery, "request.query.invalid", "query parameters")
    : { value: rawQuery };
  if ("response" in queryResult) return queryResult.response;
  const rawParams: Record<string, string> =
    (event as unknown as { context: { params?: Record<string, string> } }).context?.params ?? {};
  const params = parseRouteParams(rawParams, operation.schemas.params ?? route.schemas.params);
  if (params instanceof Response) return params;

  const extraContext = await resolveRequiredHandlerContext(event, routerOptions, route);
  if (!extraContext) {
    return coreJsonResponse({ error: "BetterPortal tenant/app context required" }, 400, "sse.context_unresolved", "BetterPortal tenant/app context required");
  }
  const allowance = appAllowsRoute(extraContext.app, route, "GET", url, acceptHeaderFromEvent(event));
  if (!allowance.allowed) {
    return rejectUnallowedAppRoute(obs, route, "GET", extraContext, allowance.reason ?? "route_not_mounted_for_app");
  }

  const authResolved = await loadAuthContext(event, route, routerOptions, obs);
  const owner = requestPermissionOwner(authResolved, routerOptions);
  const apiAuth = effectiveRouteAuth(operation.auth, owner, route.viewId, "GET");
  const authResult = await resolveRequestAuth(apiAuth, event, authResolved, route, "GET", owner, obs, operation.auth.permissions ?? []);
  if (authResult.error) {
    return coreJsonResponse(
      { error: authResult.error, status: authResult.status } as unknown as JsonValue,
      authResult.status,
      authResult.code ?? "auth.unclassified",
      authResult.error
    );
  }
  if (operation.auth.elevation) {
    if (authResult.callerMode === "service") return jsonResponse({ error: "Human authentication is required for elevation" }, 403);
    try { requireElevation(authResult.user, operation.auth.elevation); }
    catch (error) {
      if (error instanceof ElevationRequired && authResolved) return elevationResponse(error.requirement, { tenantId: authResolved.tenantId, appId: authResolved.appId, serviceId: routerOptions.serviceId, operationId: operation.operationId, method: "GET" });
      throw error;
    }
  }
  const tenantApp = readTenantAppFromEvent(event);
  if (tenantApp && routerOptions.validateTenantApp && !isBpManagementAuthRoute(route)) {
    let validation: Awaited<ReturnType<NonNullable<H3RouterObservabilityOptions["validateTenantApp"]>>>;
    try {
      validation = await routerOptions.validateTenantApp(tenantApp.tenantId, tenantApp.appId);
    } catch {
      validation = { allowed: false, reason: "Tenant-app validation error" };
    }
    if (!validation.allowed) {
      return coreJsonResponse({ error: validation.reason ?? "Service unavailable for this app" }, 426, "tenant_app.not_allowed", validation.reason ?? "Service unavailable for this app");
    }
  }

  return {
    params,
    query: queryResult.value as Record<string, unknown>,
    headers: headersFromEvent(event),
    request: {},
    method: "GET",
    path: url.pathname,
    rawEvent: event,
    user: authResult.user,
    serviceCaller: authResult.serviceCaller,
    callerMode: authResult.callerMode,
    ...extraContext,
    ...permissionContext(authResolved, owner, authResult.user?.roles),
    serviceId: routerOptions.serviceId,
    route: createRouteResolver(event, registryRoutes, extraContext, dependencyAliases, routerOptions.resolveRouteServiceId?.() ?? routerOptions.serviceId, { path: url.pathname.replace(/\/__sse\/?$/, ""), template: route.path, method: "GET", params, query: queryResult.value as Record<string, unknown> }),
    diagnostic: (diagnostic) => annotateHttpOutcome(event, diagnostic),
    chrome: (chrome) => { BetterPortalRouteChromeSchema.parse(chrome); },
    response: responseHelper,
    file: fileResponseHelper,
    ...(obs ? { obs } : {})
  };
}

// -- Router registration ----------------------------------------------

/**
 * Register all routes from a BetterPortalRegistry onto an H3 app.
 *
 * For each registered route and method, the adapter:
 * 1. Parses and validates input (query, headers, body) against route schemas.
 * 2. Calls the route handler to produce response data.
 * 3. Content-negotiates the response (JSON, HTML page/fragment/component, or metadata).
 */
export function createH3Router(
  registry: BetterPortalRegistry,
  app: BetterPortalH3App,
  options: H3RouterObservabilityOptions = {}
): void {
  const maxJsonBodyBytes = MaxJsonBodyBytesSchema.parse(options.maxJsonBodyBytes);
  for (const route of registry.routes) {
    for (const method of route.methods) {
      const register = methodRegistrar(app, method);
      register(route.path, async (event) => {
        return withRequestObservability(event, route, method, options, (obs) =>
          withHttpFailureHandling(event, () =>
            handleRouteRequest(registry.routes, registry.dependencies ?? {}, route, method, event, maxJsonBodyBytes, obs, options), obs)
        );
      });
    }

    // Streaming routes (createStreamHandler) expose their frame stream at
    // `{path}/__sse` (spec/streaming.md section 2.3). A hand-written sse.ts wins if
    // both exist.
    const streamGetHandler = route.handlers.GET;
    if (!route.sse && isStreamHandler(streamGetHandler)) {
      app.get(`${route.path}/__sse`, async (event) => {
        return withRequestObservability(
          event,
          route,
          "GET",
          options,
          (obs) => handleStreamSse(registry.routes, registry.dependencies ?? {}, route, streamGetHandler, event, obs, options),
          { "bp.route.stream_sse": true }
        );
      });
    }

    if (route.sse) {
      const sseHandler = route.sse.handler as (ctx: RuntimeSseMapperContext) => AsyncIterable<unknown>;
      const eventSchema = route.sse.eventSchema;
      app.get(`${route.path}/__sse`, async (event) => {
        return withRequestObservability(event, route, "GET", options, async (obs) => {
        const context = await prepareSseContext(
          registry.routes,
          registry.dependencies ?? {},
          route,
          event,
          obs,
          options
        );
        if (context instanceof Response) return context;

        const abort = new AbortController();
        const result = sseHandler({
          event,
          params: context.params as Record<string, string>,
          query: context.query as Record<string, unknown>,
          tenant: context.tenant,
          app: context.app,
          user: context.user,
          can: context.can,
          serviceCaller: context.serviceCaller,
          callerMode: context.callerMode,
          serviceId: context.serviceId,
          route: context.route,
          config: context.config,
          ...(context.plugin ? { plugin: context.plugin } : {}),
          signal: abort.signal,
          ...(obs ? { obs } : {})
        });

        // Renderer identity comes only from the server-resolved app shell.
        const fragmentKey = queryFromUrl(getRequestURL(event))._f as string | undefined;
        let sseRender: ((data: unknown, context: ViewRenderContext) => unknown) | undefined;
        let sseRenderContext: ViewRenderContext | undefined;
        if (fragmentKey) {
          const renderer = rendererFromEvent(event);

          if (renderer) {
            const resolved = resolveRenderer(route, renderer, "fragment", "GET", undefined, fragmentKey);
            if (resolved?.renderer.sseRender) {
              sseRender = resolved.renderer.sseRender as (data: unknown, context: ViewRenderContext) => unknown;
              sseRenderContext = createViewRenderContext(
                route,
                { ...context, path: context.path.replace(/\/__sse\/?$/, "") },
                registry.dependencies ?? {},
                renderer,
                "fragment",
                "fragment",
                fragmentKey,
                200
              );
            }
          }
        }

        const stream = createEventStream(event);
        stream.onClosed(() => abort.abort());

        (async () => {
          try {
            for await (const raw of result) {
              const data = filterFields(eventSchema, eventSchema.parse(raw), context.can);
              const payload = sseRender && sseRenderContext
                ? String(sseRender(data, sseRenderContext))
                : typeof data === "string" ? data : JSON.stringify(data);
              await stream.push({ data: payload });
            }
          } catch {
            // Contract or renderer failed; close so the client reconnects.
          }
          await stream.close().catch(() => {});
        })();

        return stream.send();
        }, { "bp.route.sse": true });
      });
    }
  }
}

function requestAttributes(
  event: BetterPortalEvent,
  route: RegisteredRoute,
  method: HttpMethod,
  extra: ObservabilityAttributes = {}
): ObservabilityAttributes {
  const requestUrl = getRequestURL(event);
  const requestIp = getRequestIP(event, { xForwardedFor: true });

  return {
    "http.request.method": method,
    "url.full": redactTelemetryUrl(requestUrl),
    "url.path": requestUrl.pathname,
    "network.protocol.name": requestUrl.protocol.replace(":", ""),
    "bp.route.path": route.path,
    "bp.route.view_id": route.viewId,
    ...route.methodRoutes?.[method]?.operationId
      ? { "bp.route.operation_id": route.methodRoutes[method]!.operationId }
      : {},
    ...(requestIp ? { "client.address": requestIp } : {}),
    ...extra
  };
}

function responseStatus(event: BetterPortalEvent, result: unknown): number {
  if (result instanceof Response) return result.status;
  return event.res.status || 200;
}

function roundedDuration(durationMs: number): number {
  return Math.round(durationMs * 100) / 100;
}

function logRequest(
  obs: BetterPortalObservability,
  route: RegisteredRoute,
  method: HttpMethod,
  status: number,
  durationMs: number
): void {
  const attrs = {
    method,
    path: route.path,
    status,
    durationMs: roundedDuration(durationMs)
  };

  if (status >= 500) {
    obs.logger.error("BetterPortal request failed: {method} {path} -> {status} in {durationMs}ms", attrs);
    return;
  }

  if (status >= 400) {
    obs.logger.warn("BetterPortal request completed: {method} {path} -> {status} in {durationMs}ms", attrs);
    return;
  }

  obs.logger.info("BetterPortal request completed: {method} {path} -> {status} in {durationMs}ms", attrs);
}

function logNegotiationFailure(
  obs: BetterPortalObservability | undefined,
  route: RegisteredRoute,
  method: HttpMethod,
  reason: string,
  attributes: ObservabilityAttributes = {}
): void {
  if (!obs) return;
  obs.logger.warn("BetterPortal representation negotiation failed: {method} {path} -> {status} reason={reason}", {
    method,
    path: route.path,
    status: 406,
    reason,
    "bp.route.view_id": route.viewId,
    "bp.route.operation_id": route.methodRoutes?.[method]?.operationId ?? "",
    ...attributes
  });
}

function normalizeRoutePath(path: string): string {
  const bare = path.split("?")[0]?.split("#")[0] ?? "/";
  const normalized = `/${bare}`.replace(/\/+/g, "/").replace(/\/$/, "");
  return normalized || "/";
}

function routePathsMatch(left: string, right: string): boolean {
  const a = normalizeRoutePath(left).split("/").filter(Boolean);
  const b = normalizeRoutePath(right).split("/").filter(Boolean);
  if (a.length !== b.length) return false;
  return a.every((segment, index) => {
    const other = b[index];
    if (pathParamName(segment) !== null || pathParamName(other) !== null) return true;
    try { return decodeURIComponent(segment) === decodeURIComponent(other); } catch { return false; }
  });
}

function appAllowsRoute(
  app: BetterPortalApp,
  route: RegisteredRoute,
  method: HttpMethod,
  url: URL,
  acceptHeader?: string
): { allowed: boolean; reason?: string } {
  // Well-known routes are control-plane/service endpoints. Their access policy
  // is declared by the route and must not depend on being mounted as an app page.
  if (route.path.startsWith("/.well-known/")) return { allowed: true };

  const operationId = route.methodRoutes?.[method]?.operationId;
  if (!operationId) return { allowed: false, reason: "operation_not_registered" };
  const legacyOperationId = `legacy:${route.viewId}:${method}`;
  const appRoute = app.routes.find((candidate) => {
    const servicePath = routeMountServicePath(candidate);
    return candidate.enabled !== false
      && candidate.viewId === route.viewId
      && (candidate.operations.includes(operationId) || candidate.operations.includes(legacyOperationId))
      && (!servicePath || routePathsMatch(servicePath, route.path));
  });
  if (appRoute) return { allowed: true };

  const fragmentKey = url.searchParams.get("_f") ?? fragmentFromAcceptHeader(acceptHeader);
  if (method === "GET" && fragmentKey) {
    const dot = fragmentKey.indexOf(".");
    const location = dot > 0 ? fragmentKey.slice(0, dot) : "";
    const fragmentId = dot > 0 ? fragmentKey.slice(dot + 1) : fragmentKey;
    const fragment = (location ? app.fragments[location] ?? [] : Object.values(app.fragments).flat()).find((candidate) =>
      candidate.enabled !== false
      && candidate.fragmentId === fragmentId
      && routePathsMatch(candidate.targetPath, route.path)
    );
    if (fragment) return { allowed: true };
  }

  if (method === "GET") {
    const slot = app.slots.find((candidate) =>
      candidate.enabled !== false
      && candidate.viewId === route.viewId
    );
    if (slot) return { allowed: true };
  }

  return { allowed: false, reason: "route_not_mounted_for_app" };
}

function pathParamName(segment: string): string | null {
  if (segment.startsWith(":") && segment.length > 1) return segment.slice(1);
  return null;
}

function fillAppPath(path: string, params: RouteOptions["params"] = {}): string | null {
  const [pathPart, queryPart] = path.split("?", 2);
  let unresolved = false;
  const resolved = pathPart.split("/").map((segment) => {
    const name = pathParamName(segment);
    const value = name ? params[name] : undefined;
    if (name && (value === null || value === undefined)) {
      unresolved = true;
      return "";
    }
    return name ? encodeURIComponent(String(value)) : segment;
  }).join("/");
  if (unresolved) return null;
  return queryPart ? `${resolved}?${queryPart}` : resolved;
}

function appOrigin(app: BetterPortalApp, override?: string): string | null {
  for (const value of override ? [override] : app.hostnames) {
    try {
      const raw = value.trim();
      if (!raw) continue;
      const parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") continue;
      return parsed.origin;
    } catch { /* Ignore unsafe configured app hosts. */ }
  }
  return null;
}

function requestAppOrigin(app: BetterPortalApp, event: BetterPortalEvent): string | undefined {
  const headers = event.req.headers;
  for (const candidate of buildHostCandidates(headers, "theme")) {
    for (const hostname of app.hostnames.filter(entry => hostFromHeaderValue(entry) === candidate.host)) {
      const origin = appOrigin(app, hostname);
      if (origin) return origin;
    }
  }
  return undefined;
}

function serviceOrigin(extraContext: RequiredHandlerContext, serviceId: string, override?: string): string | null {
  if (override) return appOrigin(extraContext.app, override);
  const service = extraContext.tenant.services.find((candidate) =>
    candidate.enabled && (candidate.id === serviceId || candidate.serviceId === serviceId)
  );
  return service ? safeServiceBaseUrl(service) ?? null : null;
}

function appendQuery(path: string, query: RouteOptions["query"] = {}, absoluteOrigin?: string, sse = false): string {
  const url = new URL(absoluteOrigin ? absoluteOrigin.replace(/\/+$/, "") + path : path, "http://betterportal.invalid");
  if (sse) url.pathname = `${url.pathname.replace(/\/+$/, "")}/__sse`;
  for (const [key, value] of Object.entries(query)) {
    if (Array.isArray(value)) {
      const pairs = [...url.searchParams];
      const index = pairs.findIndex(([name]) => name === key);
      const retained = pairs.filter(([name]) => name !== key);
      retained.splice(index < 0 ? retained.length : index, 0, ...value.filter(item => item !== null && item !== undefined).map(item => [key, String(item)] as [string, string]));
      url.search = "";
      for (const [name, item] of retained) url.searchParams.append(name, item);
    } else if (value !== null && value !== undefined) url.searchParams.set(key, String(value));
    else url.searchParams.delete(key);
  }
  return absoluteOrigin ? url.toString() : `${url.pathname}${url.search}${url.hash}`;
}

function renderUrl(path: string, options: RouteOptions = {}, origin?: string): string {
  const query = { ...(options.query ?? {}), _c: null as string | null, _f: null as string | null };
  if (options.component) query._c = options.component;
  if (options.fragment) query._f = options.fragment;
  return appendQuery(path, query, origin, options.sse);
}

function createElementResolver(
  extraContext: RequiredHandlerContext,
  dependencyAliases: Readonly<Record<string, string>>
): ViewRenderContext["element"] {
  return (reference: BPRouteReference) => {
    if (!reference.fragment.trim()) return { unavailable: "fragment_required" };

    if (reference.service === "shell") {
      const shellServiceId = extraContext.app.shell?.serviceId;
      const origin = shellServiceId ? serviceOrigin(extraContext, shellServiceId) : null;
      if (!shellServiceId || !origin) return { unavailable: "shell_unavailable" };
      const path = `/.well-known/bp/shell/fragment/${encodeURIComponent(reference.fragment)}`;
      return { serviceId: shellServiceId, url: appendQuery(path, reference.args?.query, origin) };
    }

    if (!reference.path?.startsWith("/")) return { unavailable: "service_path_required" };
    const pluginId = dependencyAliases[reference.service] ?? reference.service;
    const serviceIds = new Set(extraContext.tenant.services
      .filter((service) => service.enabled && (service.serviceId === pluginId || service.id === pluginId))
      .map((service) => service.id));
    const mounts = appRouteIndex(extraContext.app).filter((mount) => {
      const servicePath = routeMountServicePath(mount);
      return mount.enabled !== false
        && serviceIds.has(mount.serviceId)
        && Boolean(servicePath)
        && routePathsMatch(servicePath!, reference.path!);
    });
    if (mounts.length !== 1) return { unavailable: mounts.length ? "ambiguous_provider" : "service_unavailable" };
    const mount = mounts[0];
    const origin = serviceOrigin(extraContext, mount.serviceId);
    if (!origin) return { unavailable: "service_unavailable" };
    const servicePath = fillAppPath(routeMountServicePath(mount)!, {
      ...mount.fixedParams,
      ...(reference.args?.params ?? {})
    });
    if (!servicePath) return { unavailable: "path_params_required" };
    return {
      serviceId: mount.serviceId,
      url: renderUrl(servicePath, { query: reference.args?.query, fragment: reference.fragment }, origin)
    };
  };
}

function createViewRenderContext(
  route: RegisteredRoute,
  ctx: ViewRenderContextSource,
  dependencyAliases: Readonly<Record<string, string>>,
  renderer: string,
  mode: import("../contracts/common.js").RenderMode,
  kind: "page" | "fragment" | "component",
  key: string | undefined,
  status: number
): ViewRenderContext {
  const routeResolver = viewRouteResolver(input => ctx.route?.(input) ?? null);
  return {
    ...(ctx.can ? { can: ctx.can } : {}),
    tenant: {
      id: ctx.tenant.id,
      slug: ctx.tenant.slug,
      title: ctx.tenant.title,
      branding: { ...ctx.tenant.branding }
    },
    app: {
      id: ctx.app.id,
      tenantId: ctx.app.tenantId,
      slug: ctx.app.slug,
      title: ctx.app.title,
      defaultRoute: ctx.app.defaultRoute,
      ...(ctx.app.shell ? { shell: { ...ctx.app.shell } } : {}),
      ...(ctx.app.auth ? {
        auth: {
          serviceId: ctx.app.auth.serviceId,
          ...(ctx.app.auth.loginViewId ? { loginViewId: ctx.app.auth.loginViewId } : {}),
          ...(ctx.app.auth.logoutViewId ? { logoutViewId: ctx.app.auth.logoutViewId } : {}),
          ...(ctx.app.auth.redirects ? { redirects: structuredClone(ctx.app.auth.redirects) } : {})
        }
      } : {})
    },
    request: { method: ctx.method, path: ctx.path, params: ctx.params, query: ctx.query },
    routeInfo: { viewId: route.viewId, path: route.path, renderer, mode, kind, key, status },
    route: routeResolver,
    element: createElementResolver(ctx as RequiredHandlerContext, dependencyAliases)
  };
}
function appRouteIndex(app: RequiredHandlerContext["app"]): ReadonlyArray<RequiredHandlerContext["app"]["routes"][number]> {
  return app.appRoutes ?? app.routes;
}

function serviceReferenceIds(
  extraContext: RequiredHandlerContext,
  reference: string,
  dependencyAliases: Readonly<Record<string, string>>
): Set<string> {
  const serviceKey = dependencyAliases[reference] ?? reference;
  const ids = new Set<string>([serviceKey]);
  for (const service of extraContext.tenant.services) {
    if (!service.enabled || (service.id !== serviceKey && service.serviceId !== serviceKey)) continue;
    ids.add(service.id);
    if (service.serviceId) ids.add(service.serviceId);
  }
  return ids;
}

/** Resolve every destination from one method-aware service/mount lookup. */
function createRouteResolver(
  event: BetterPortalEvent,
  routes: ReadonlyArray<RegisteredRoute>,
  extraContext: RequiredHandlerContext,
  aliases: Readonly<Record<string, string>>,
  currentServiceId: string | undefined,
  current: { path: string; template: string; method: HttpMethod; params: Record<string, string>; query: Record<string, unknown> },
  access?: (requirement: ApiAuthRequirement, serviceId: string, viewId: string, method: HttpMethod) => RouteAccess
): RouteResolver {
  const resolve: RouteResolver = (input: RouteInput = {}) => {
    // Also reject legacy options from untyped callers, rather than silently guessing.
    if (typeof input !== "object" || input === null || "absolute" in input || "origin" in input) return null;
    if (input.path !== undefined && input.viewId !== undefined || input.component && input.fragment) return null;
    const self = input.path === undefined && input.viewId === undefined;
    const currentRoute = routes.find(route => route.methods.includes(current.method) && route.path === current.template);
    const inferred = new Set(appRouteIndex(extraContext.app).filter(mount => mount.enabled !== false && mount.viewId === currentRoute?.viewId).map(mount => mount.serviceId));
    const owner = currentServiceId ?? extraContext.serviceId ?? (inferred.size === 1 ? [...inferred][0] : undefined);
    const reference = input.serviceId ?? owner;
    if (!reference) return null;
    const ids = serviceReferenceIds(extraContext, reference, aliases);
    const ownerKey = owner ? aliases[owner] ?? owner : undefined;
    const owners = extraContext.tenant.services.filter(service => service.enabled && (service.id === ownerKey || service.serviceId === ownerKey));
    const currentInstance = owners.length === 1 ? owners[0].id : owners.length === 0 ? owner : undefined;
    const targetInstances = extraContext.tenant.services.filter(service => service.enabled && ids.has(service.id));
    const ownService = currentInstance !== undefined && (targetInstances.length === 1
      ? targetInstances[0].id === currentInstance
      : targetInstances.length === 0 && reference === currentInstance);
    if (self && !ownService) return null;
    if (!ownService && !extraContext.tenant.services.some(service => service.enabled && ids.has(service.id))) return null;
    const method = input.method ?? (self ? current.method : "GET");
    if (input.sse && (method !== "GET" || !ownService)) return null;
    const params = { ...(self ? current.params : {}), ...input.params };
    const embeddedQuery: Record<string, string | string[]> = {};
    const queryOffset = input.path?.indexOf("?") ?? -1;
    const embeddedPairs = new URLSearchParams(queryOffset >= 0 ? input.path!.slice(queryOffset + 1) : "");
    for (const key of new Set(embeddedPairs.keys())) {
      const values = embeddedPairs.getAll(key);
      embeddedQuery[key] = values.length === 1 ? values[0]! : values;
    }
    const inheritedQuery = { ...current.query };
    if (self) {
      const requestPairs = getRequestURL(event).searchParams;
      for (const key of new Set(requestPairs.keys())) {
        const values = requestPairs.getAll(key);
        if (values.length > 1 && Object.prototype.hasOwnProperty.call(inheritedQuery, key)) inheritedQuery[key] = values;
      }
    }
    const query = { ...(self ? inheritedQuery : {}), ...embeddedQuery, ...input.query } as RouteOptions["query"];
    if (input.component && input.fragment) return null;
    const suppliedPath = self ? currentRoute?.path ?? current.path : input.path;
    if (suppliedPath !== undefined && (!suppliedPath.startsWith("/") || suppliedPath.startsWith("//") || suppliedPath.includes("\\") || suppliedPath.includes("#") || [...suppliedPath].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))) return null;
    const pathname = suppliedPath?.split("?", 1)[0];
    let serviceId = ownService ? currentInstance! : reference;
    let path: string | null = null;
    let selectedDeclaration: RegisteredRoute | undefined;
    let viewId = input.viewId;
    if (ownService) {
      let candidates = routes.filter(route => route.methods.includes(method) && (viewId !== undefined
        ? route.viewId === viewId
        : pathname !== undefined && routePathsMatch(route.path, pathname)));
      // A supplied template identifies its declaration before wildcard matching.
      const exact = pathname === undefined ? [] : candidates.filter(route => normalizeRoutePath(route.path) === normalizeRoutePath(pathname));
      if (exact.length) candidates = exact;
      const resolved = candidates.flatMap(route => {
        const mounts = appRouteIndex(extraContext.app).filter(mount => mount.enabled !== false && mount.serviceId === currentInstance
          && mount.viewId === route.viewId && mount.resolvedMethods?.includes(method)
          && (input.mountId === undefined || mount.id === input.mountId)
          && (!routeMountServicePath(mount) || routePathsMatch(routeMountServicePath(mount)!, route.path)));
        const defaults = mounts.length ? mounts.map(mount => mount.fixedParams ?? {}) : [{}];
        return defaults.flatMap(fixed => {
          const concrete = fillAppPath(suppliedPath ?? route.path, { ...fixed, ...params });
          return concrete && !concrete.split("?", 1)[0].split("/").some(part => pathParamName(part)) ? [{ route, path: concrete }] : [];
        });
      });
      // Concrete paths follow the router's earliest literal-segment precedence.
      const rank = (path: string) => path.split("/").map(part => pathParamName(part) ? "1" : "0").join("");
      const parameterCount = (path: string) => path.split("/").filter(part => pathParamName(part)).length;
      const compare = (a: string, b: string) => input.viewId === undefined ? rank(a).localeCompare(rank(b)) : parameterCount(b) - parameterCount(a);
      resolved.sort((a, b) => compare(a.route.path, b.route.path));
      const best = resolved[0];
      if (!best) return null;
      if (input.sse && !best.route.sse && !isStreamHandler(best.route.handlers.GET)) return null;
      if (new Set(resolved.filter(entry => compare(entry.route.path, best.route.path) === 0).map(entry => entry.path)).size !== 1) return null;
      path = best.path; viewId = best.route.viewId; selectedDeclaration = best.route;
    } else {
      let targets = appRouteIndex(extraContext.app).filter(mount => mount.enabled !== false && ids.has(mount.serviceId)
        && (mount.resolvedMethods?.includes(method) ?? false)
        && (input.mountId === undefined || mount.id === input.mountId)
        && (viewId !== undefined ? mount.viewId === viewId : pathname !== undefined && Boolean(routeMountServicePath(mount)) && routePathsMatch(routeMountServicePath(mount)!, pathname)));
      const exact = pathname === undefined ? [] : targets.filter(mount => normalizeRoutePath(routeMountServicePath(mount)!) === normalizeRoutePath(pathname));
      if (exact.length) targets = exact;
      if (pathname !== undefined && targets.length) {
        const rank = (mount: typeof targets[number]) => routeMountServicePath(mount)!.split("/").map(part => pathParamName(part) ? "1" : "0").join("");
        const best = targets.map(rank).sort()[0];
        targets = targets.filter(mount => rank(mount) === best);
      }
      const resolved = targets.flatMap(mount => {
        const concrete = fillAppPath(suppliedPath ?? routeMountServicePath(mount) ?? "", { ...mount.fixedParams, ...params });
        return concrete ? [{ mount, path: concrete }] : [];
      });
      const unique = new Map(resolved.map(entry => [`${entry.mount.serviceId}\0${entry.path}`, entry]));
      if (unique.size !== 1) return null;
      const entry = [...unique.values()][0];
      serviceId = entry.mount.serviceId; path = entry.path; viewId = entry.mount.viewId;
    }
    try {
      if (path.split("?", 1)[0].split("/").some(part => [".", ".."].includes(decodeURIComponent(part)))) return null;
    } catch { return null; }
    const serviceBase = serviceOrigin(extraContext, serviceId) ?? undefined;
    const options = { ...input, params, query };
    const apiPath = renderUrl(path, { query, sse: input.sse });
    const viewPath = renderUrl(path, options);
    const pageMounts = method === "GET" && !input.sse && !input.component && !input.fragment
      ? appRouteIndex(extraContext.app).filter(mount => mount.enabled !== false && (mount.kind ?? "page") === "page"
        && (mount.resolvedMethods?.includes("GET") ?? false) && mount.serviceId === serviceId && mount.viewId === viewId
        && (input.mountId === undefined || input.mountId === mount.id))
      : [];
    const pagePaths = new Set(pageMounts.flatMap(mount => {
      const values = { ...mount.fixedParams, ...params, ...routeParamsFromPath(routeMountServicePath(mount) ?? (ownService ? routes.find(route => route.viewId === viewId && routePathsMatch(route.path, path!.split("?", 1)[0]))?.path : undefined) ?? "", path!.split("?", 1)[0]) };
      const uiNames = new Set(mount.path.split("/").flatMap(part => pathParamName(part) ? [pathParamName(part)!] : []));
      if (Object.entries(mount.fixedParams ?? {}).some(([name, value]) => !uiNames.has(name) && values[name] !== value)) return [];
      const target = fillAppPath(mount.path, values);
      const service = fillAppPath(routeMountServicePath(mount) ?? (ownService ? routes.find(route => route.viewId === viewId && routePathsMatch(route.path, path!.split("?", 1)[0]))?.path : undefined) ?? "", values);
      return target && service && routePathsMatch(service, path!.split("?", 1)[0]) ? [renderUrl(target, { query })] : [];
    }));
    const uiPath = pagePaths.size === 1 ? [...pagePaths][0] : null;
    const appBase = requestAppOrigin(extraContext.app, event) ?? (extraContext.app.hostnames.length ? appOrigin(extraContext.app) : undefined);
    const target = selectedDeclaration;
    return createRouteResult({
      apiPath, viewPath, uiPath,
      absoluteApiPath: serviceBase ? renderUrl(path, { query, sse: input.sse }, serviceBase) : null,
      absoluteViewPath: serviceBase ? renderUrl(path, options, serviceBase) : null,
      absoluteUiPath: uiPath && appBase ? new URL(uiPath, appBase).toString() : null
    }, resolve, input, "apiPath", { serviceId, method, access: target && access ? access(target.methodRoutes?.[method]?.auth ?? { required: false, permissions: [] }, serviceId, viewId, method) : "unknown" });
  };
  return resolve;
}

function routeParamsFromPath(template: string, path: string): Record<string, string> {
  const parts = path.split("/");
  return Object.fromEntries(template.split("/").flatMap((part, index) => {
    const name = pathParamName(part);
    if (!name || parts[index] === undefined) return [];
    try { return [[name, decodeURIComponent(parts[index])]]; } catch { return []; }
  }));
}

function rejectUnallowedAppRoute(
  obs: BetterPortalObservability | undefined,
  route: RegisteredRoute,
  method: HttpMethod,
  extraContext: RequiredHandlerContext,
  reason: string
): Response {
  obs?.logger.warn("BP route rejected by app allowlist: tenant={tenantId} app={appId} route={viewId} method={method} reason={reason}", {
    tenantId: extraContext.tenant.id,
    appId: extraContext.app.id,
    viewId: route.viewId,
    method,
    reason,
    "bp.route.view_id": route.viewId,
    "bp.route.operation_id": route.methodRoutes?.[method]?.operationId ?? "",
    "bp.route.path": route.path,
    "bp.app.id": extraContext.app.id,
    "bp.tenant.id": extraContext.tenant.id,
    "bp.route_allowlist.reason": reason
  });
  return coreJsonResponse(
    { error: "Route not found" },
    404,
    "route.not_mounted",
    reason,
    {
      "bp.route.view_id": route.viewId,
      "bp.route.operation_id": route.methodRoutes?.[method]?.operationId ?? "",
      "bp.route.path": route.path,
      "bp.route_allowlist.reason": reason
    }
  );
}

async function withRequestObservability<T>(
  event: BetterPortalEvent,
  route: RegisteredRoute,
  method: HttpMethod,
  options: H3RouterObservabilityOptions,
  handler: (obs?: BetterPortalObservability) => Promise<T> | T,
  extraAttributes: ObservabilityAttributes = {}
): Promise<T> {
  const startedAt = performance.now();
  const eventObs = eventObservability(event);
  const ownsObs = !eventObs;
  const obs = eventObs ?? options.createRequestObservability?.(
    "bp.http.request",
    requestAttributes(event, route, method, extraAttributes)
  );

  try {
    const result = await handler(obs);
    if (obs && ownsObs) {
      const status = responseStatus(event, result);
      const durationMs = performance.now() - startedAt;
      logRequest(obs, route, method, status, durationMs);
      obs.end({
        "http.response.status_code": status,
        "duration.ms": roundedDuration(durationMs)
      });
    }
    return result;
  } catch (error) {
    const normalizedError = error instanceof Error ? error : new Error(String(error));
    if (obs) {
      const durationMs = performance.now() - startedAt;
      obs.error(normalizedError, { "error.name": normalizedError.name });
      if (ownsObs) {
        logRequest(obs, route, method, event.res.status || 500, durationMs);
        obs.end({
          "http.response.status_code": event.res.status || 500,
          "duration.ms": roundedDuration(durationMs)
        });
      }
    }
    throw error;
  }
}

async function withSpan<T>(
  obs: BetterPortalObservability | undefined,
  name: string,
  attributes: ObservabilityAttributes,
  handler: () => Promise<T> | T
): Promise<T> {
  if (!obs) return handler();
  const startedAt = performance.now();
  const span = obs.startSpan(name, attributes);
  try {
    const result = await handler();
    span.end({ "duration.ms": roundedDuration(performance.now() - startedAt) });
    return result;
  } catch (error) {
    const normalizedError = error instanceof Error ? error : new Error(String(error));
    span.error(normalizedError, { "error.name": normalizedError.name });
    span.end({ "duration.ms": roundedDuration(performance.now() - startedAt) });
    throw error;
  }
}

async function handleRouteRequest(
  registryRoutes: ReadonlyArray<RegisteredRoute>,
  dependencyAliases: Readonly<Record<string, string>>,
  route: RegisteredRoute,
  method: HttpMethod,
  event: BetterPortalEvent,
  maxJsonBodyBytes: number,
  obs?: BetterPortalObservability,
  routerOptions: H3RouterObservabilityOptions = {}
): Promise<Response> {
  const methodRoute = route.methodRoutes?.[method];
  const handler = methodRoute?.handler;
  const schemas = {
    ...route.schemas,
    ...(methodRoute?.schemas ?? {}),
    params: methodRoute?.schemas.params ?? route.schemas.params
  };
  if (!handler || !methodRoute) {
    return coreJsonResponse(
      { error: `No handler for ${method} ${route.path}` },
      405,
      "route.handler_missing",
      `No handler for ${method} ${route.path}`
    );
  }

  // -- Parse inputs -------------------------------------------------

  const url = getRequestURL(event);
  const rawQuery = queryFromUrl(url, true);
  const rawHeaders = headersFromEvent(event);

  let rawBody: Record<string, unknown> = {};
  let rawMultipart: MultipartRequest | undefined;
  if (METHOD_WRITE_BODY.has(method)) {
    const rawContentType = event.req.headers.get("content-type") || "";
    const contentType = rawContentType.split(";", 1)[0]!.trim().toLowerCase();
    const maxBodyBytes = contentType === "multipart/form-data"
      ? MAX_MULTIPART_BODY_BYTES
      : maxJsonBodyBytes;
    const bodyBytes = await readBoundedRouteBody(event, maxBodyBytes);
    if (bodyBytes instanceof Response) return bodyBytes;
    if (contentType === "application/x-www-form-urlencoded" || contentType === "multipart/form-data") {
      // Decode native dotted/indexed form names before schema validation (incl. plain hx-post).
      try {
        const fd = await new Response(bodyBytes.buffer as ArrayBuffer, { headers: { "content-type": rawContentType } }).formData();
        const parsedForm = await formDataToRequest(fd);
        rawBody = parsedForm.body;
        rawMultipart = parsedForm.multipart;
      } catch (err) {
        if (err instanceof MultipartTooLargeError) {
          return coreJsonResponse(
            { error: "Multipart payload too large" },
            413,
            "request.multipart.too_large",
            err.message
          );
        }
        const reason = err instanceof Error ? err.message : String(err);
        return coreJsonResponse(
          { error: "Invalid form request", detail: reason },
          400,
          "request.body.invalid",
          reason,
          { "bp.request.validation_target": "request body" }
        );
      }
    } else {
      let parsed: unknown = null;
      try { parsed = JSON.parse(new TextDecoder().decode(bodyBytes)); } catch { /* Invalid JSON remains an empty body for schema validation. */ }
      rawBody = (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        ? parsed as Record<string, unknown>
        : {};
    }
  }

  // -- Validate against schemas -------------------------------------
  // RequestSchema is only enforced for methods that carry a body. GET/DELETE/OPTIONS
  // pass rawBody (empty {}) through unparsed so routes with both GET + POST handlers
  // don't fail GET because POST's RequestSchema has required fields.

  const queryResult = schemas.query
    ? parseRequestValue(schemas.query, rawQuery, "request.query.invalid", "query parameters")
    : { value: rawQuery };
  if ("response" in queryResult) return queryResult.response;
  const query = queryResult.value;

  const headersResult = schemas.headers
    ? parseRequestValue(schemas.headers, rawHeaders, "request.headers.invalid", "request headers")
    : { value: rawHeaders };
  if ("response" in headersResult) return headersResult.response;
  const headers = headersResult.value;

  const requestResult = schemas.request && METHOD_WRITE_BODY.has(method)
    ? parseRequestValue(schemas.request, rawBody, "request.body.invalid", "request body")
    : { value: rawBody };
  if ("response" in requestResult) return requestResult.response;
  const request = requestResult.value;

  const multipartResult = schemas.multipart
    ? parseRequestValue(schemas.multipart, rawMultipart ?? { fields: {}, files: {} }, "request.multipart.invalid", "multipart request")
    : { value: undefined };
  if ("response" in multipartResult) return multipartResult.response;
  const multipart = multipartResult.value;

  // Path params - H3 populates event.context.params for `:paramName` routes
  const rawParams: Record<string, string> = (event as unknown as { context: { params?: Record<string, string> } }).context?.params ?? {};
  const params = parseRouteParams(rawParams, schemas.params);
  if (params instanceof Response) return params;

  const extraContext = await resolveRequiredHandlerContext(event, routerOptions, route);
  if (!extraContext) {
    return coreJsonResponse(
      { error: "BetterPortal tenant/app context required" },
      400,
      "route.context_unresolved",
      "BetterPortal tenant/app context required"
    );
  }

  const routeAllowlistAcceptHeader = acceptHeaderFromEvent(event);
  const routeAllowance = appAllowsRoute(extraContext.app, route, method, url, routeAllowlistAcceptHeader);
  if (!routeAllowance.allowed) {
    return rejectUnallowedAppRoute(obs, route, method, extraContext, routeAllowance.reason ?? "route_not_mounted_for_app");
  }

  let presentationAccess: (requirement: ApiAuthRequirement, serviceId: string, viewId: string, method: HttpMethod) => RouteAccess = () => "unknown";
  const routeResolver = createRouteResolver(event, registryRoutes, extraContext, dependencyAliases, routerOptions.resolveRouteServiceId?.() ?? routerOptions.serviceId, { path: url.pathname, template: route.path, method, params, query: query as Record<string, unknown> }, (...args) => presentationAccess(...args));
  const earlyRenderContext = (status: number): ViewRenderContext | undefined => {
    const renderer = rendererFromEvent(event);
    return renderer ? createViewRenderContext(route, {
      tenant: extraContext.tenant,
      app: extraContext.app,
      method,
      path: url.pathname,
      params,
      query: query as Record<string, unknown>,
      route: routeResolver
    }, dependencyAliases, renderer, "page", "page", undefined, status) : undefined;
  };

  // -- Auth resolution (per spec section 0.5) ----------------------

  const authResolved = await loadAuthContext(event, route, routerOptions, obs);
  const owner = requestPermissionOwner(authResolved, routerOptions);
  const apiAuth = effectiveRouteAuth(methodRoute.auth, owner, route.viewId, method);
  const authResult = await resolveRequestAuth(apiAuth, event, authResolved, route, method, owner, obs, methodRoute.auth.permissions ?? []);
  presentationAccess = (requirement, serviceId, viewId, method) => presentationRouteAccess(
    effectiveRouteAuth(requirement, serviceId, viewId, method), authResult.user, authResolved);
  if (authResult.error) {
    return renderAuthError(
      route,
      event,
      method,
      authResult.status,
      authResult.code ?? "auth.unclassified",
      authResult.error,
      authResult.requiredPermissions,
      earlyRenderContext(authResult.status)
    );
  }

  if (apiAuth.elevation) {
    if (authResult.callerMode === "service") return jsonResponse({ error: "Human authentication is required for elevation" }, 403);
    try { requireElevation(authResult.user, apiAuth.elevation); }
    catch (error) {
      if (error instanceof ElevationRequired && authResolved) return elevationResponse(error.requirement, { tenantId: authResolved.tenantId, appId: authResolved.appId, serviceId: routerOptions.serviceId, operationId: methodRoute.operationId, method });
      throw error;
    }
  }

  // -- Tenant/app activation check (validateTenantApp hook -> 426) -----

  const tenantApp = readTenantAppFromEvent(event);
  if (tenantApp && routerOptions.validateTenantApp && !isBpManagementAuthRoute(route)) {
    try {
      const validation = await routerOptions.validateTenantApp(tenantApp.tenantId, tenantApp.appId);
      if (!validation.allowed) {
        obs?.logger.warn("Tenant-app validation rejected: tenant={tenantId} app={appId} reason={reason}", {
          tenantId: tenantApp.tenantId,
          appId: tenantApp.appId,
          reason: validation.reason ?? "(unspecified)"
        });
        return renderUpgradeRequired(route, event, method, validation, earlyRenderContext(426));
      }
    } catch (err) {
      obs?.logger.warn("validateTenantApp threw: {msg}", { msg: (err as Error).message });
      // Fail-open: validation error treated as block.
      return renderUpgradeRequired(route, event, method, {
        allowed: false,
        reason: "Tenant-app validation error"
      }, earlyRenderContext(426));
    }
  }

  // -- Build context and invoke handler -----------------------------

  const bpHeaders = createBpHeadersCollector();
  let pageChrome = methodRoute.chrome;
  const ctx: RouteHandlerContext = {
    params,
    query: query as Record<string, unknown>,
    headers: headers as Record<string, string>,
    request: request as Record<string, unknown>,
    multipart: multipart as MultipartRequest | undefined,
    method,
    path: url.pathname,
    rawEvent: event,
    user: authResult.user,
    serviceCaller: authResult.serviceCaller,
    callerMode: authResult.callerMode,
    ...extraContext,
    ...permissionContext(authResolved, owner, authResult.user?.roles),
    bpHeaders,
    requireElevation: (requirement) => {
      requireElevation(authResult.user, requirement);
    },
    responseHeaders: event.res.headers,
    setStatus: (status) => { event.res.status = status; },
    diagnostic: (diagnostic) => annotateHttpOutcome(event, diagnostic),
    chrome: (chrome) => { pageChrome = { ...pageChrome, ...BetterPortalRouteChromeSchema.parse(chrome) }; },
    serviceId: routerOptions.serviceId,
    route: routeResolver,
    response: responseHelper,
    file: fileResponseHelper,
    ...(obs ? { obs } : {})
  };

  let rawData: unknown;
  try {
    const streaming = isStreamHandler(handler);
    if (streaming) {
      // Only buffered representations can still choose an HTTP error status.
      const streamed = await handleStreamRepresentation(route, handler, ctx, event, url, method, obs, dependencyAliases);
      if (streamed) {
        applyBpHeadersToEvent(event, bpHeaders);
        return streamed;
      }
    }
    rawData = await withCoreFailure(event, "handler.exception", () => withSpan(obs, "bp.route.handler", {
      "bp.route.view_id": route.viewId,
      "bp.route.operation_id": methodRoute.operationId,
      "bp.route.path": route.path,
      "http.request.method": method,
      ...(streaming ? { "bp.route.stream_buffered": true } : {})
    }, async () => {
      try {
        return streaming ? await driveStreamBuffered(handler, ctx, true) : await (handler as RouteHandler)(ctx);
      } catch (error) {
        if (error instanceof PublicFailure) return error;
        throw error;
      }
    }));
  } catch (error) {
    if (error instanceof PermissionDenied) return jsonResponse({ error: "Permission required" }, 403);
    if (error instanceof ElevationRequired) {
      if (!authResult.user || !authResolved || authResult.callerMode === "service") return jsonResponse({ error: "Authentication required" }, authResult.callerMode === "service" ? 403 : 401);
      return elevationResponse(error.requirement, { tenantId: authResolved.tenantId, appId: authResolved.appId, serviceId: routerOptions.serviceId, operationId: methodRoute.operationId, method });
    }
    throw error;
  }

  // -- Emit BP-managed headers -------------------------------------

  applyBpHeadersToEvent(event, bpHeaders);

  if (rawData instanceof Response) {
    return rawData;
  }

  // -- Status decision ---------------------------------------------

  const failure = rawData instanceof PublicFailure ? rawData : undefined;
  const handlerStatus = failure?.status ?? (event.res.status || 200);
  if (failure) {
    ensureCoreHttpOutcome(event, { code: failure.code, reason: failure.message });
  } else if (handlerStatus < 200 || handlerStatus >= 400) {
    ensureCoreHttpOutcome(event, {
      code: "response.status_unclassified",
      reason: `Handler returned HTTP ${handlerStatus} without an explicit diagnostic`
    });
  }

  // -- Content negotiation ------------------------------------------

  const acceptHeader = acceptHeaderFromEvent(event);
  const representation = resolveRequestedRepresentation(acceptHeader);

  if (failure && representation.kind !== "html") return jsonResponse(failure.body, handlerStatus);

  // Metadata
  if (representation.kind === "metadata") {
    return jsonResponse({
      viewId: route.viewId,
      title: route.title,
      description: route.description,
      path: route.path,
      operationId: methodRoute.operationId,
      method,
      auth: { ...methodRoute.auth, callers: [...(methodRoute.auth.callers ?? ["user"])] },
      cacheHints: methodRoute.cacheHints
    } as JsonValue, 200, {
      "content-type": "application/vnd.betterportal.metadata+json; charset=utf-8"
    });
  }

  // For non-success status codes that forbid a body, return empty.
  if (statusForbidsBody(handlerStatus)) {
    return new Response(null, { status: handlerStatus });
  }

  // -- Validate response against schema (all representations) ------
  // Skipped when status indicates no body is expected.
  let data: unknown;
  if (!failure) {
    if (!schemas.response) {
      const reason = `Route "${route.viewId}" has no ResponseSchema and did not return a raw Response`;
      return coreJsonResponse({ error: "Internal Server Error" }, 500, "response.schema_missing", reason);
    }
    try {
      data = filterFields(schemas.response, schemas.response.parse(rawData), ctx.can);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return coreJsonResponse({ error: "Internal Server Error" }, 500, "response.schema_invalid", reason);
    }
  }

  // NDJSON only exists for streaming views; those were handled before
  // negotiation, so reaching here means the view does not stream.
  if (representation.kind === "ndjson") {
    logNegotiationFailure(obs, route, method, "ndjson_not_streaming", {
      "http.request.accept": acceptHeader ?? "",
      "bp.representation.kind": representation.kind
    });
    return coreJsonResponse(
      { error: "NDJSON streaming is not supported by this view" },
      406,
      "representation.ndjson_not_supported",
      "NDJSON streaming is not supported by this view"
    );
  }

  // JSON - already validated above, no redundant parse
  if (representation.kind === "json") {
    return jsonResponse(data as JsonValue, handlerStatus);
  }

  // Determine the renderer kind requested
  const fragmentKey = url.searchParams.get("_f") ?? fragmentFromAcceptHeader(acceptHeader);
  const componentId = url.searchParams.get("_c");
  const requestedKind: "page" | "component" | "fragment" =
    fragmentKey ? "fragment" : componentId ? "component" : "page";
  const requestedKey = fragmentKey ?? componentId ?? undefined;
  const statusMode = representation.mode === "fragment" || requestedKind !== "page" ? "fragment" : "status";
  const renderer = rendererFromEvent(event);
  if (!renderer) {
    if (failure) return htmlResponse(failure.html, handlerStatus, htmlContentType(statusMode, methodRoute.chrome));
    logNegotiationFailure(obs, route, method, "renderer_not_resolved", {
      "http.request.accept": acceptHeader ?? "",
      "bp.representation.kind": representation.kind
    });
    return coreJsonResponse(
      { error: "Renderer could not be resolved from the app shell" },
      406,
      "representation.renderer_unresolved",
      "Renderer could not be resolved from the app shell"
    );
  }

  const renderContext = createViewRenderContext(route, ctx, dependencyAliases, renderer, representation.mode ?? "page", requestedKind, requestedKey, handlerStatus);

  // Status-specific renderer lookup (any non-undefined status code)
  if (handlerStatus !== 200) {
    const statusRenderer = resolveStatusRenderer(route, renderer, handlerStatus, requestedKind, requestedKey, method);
    if (failure && !statusRenderer?.renderPublicError) {
      return htmlResponse(failure.html, handlerStatus, htmlContentType(statusMode, methodRoute.chrome));
    }
    if (statusRenderer) {
      if (handlerStatus < 200 || handlerStatus >= 400) {
        ensureCoreHttpOutcome(event, {
          code: "response.status_unclassified",
          reason: `Handler returned HTTP ${handlerStatus} without an explicit diagnostic`
        });
      }
      const html = await withCoreFailure(event, "render.status_failed", () => withSpan(obs, "bp.view.render", {
        "bp.route.view_id": route.viewId,
        "bp.route.operation_id": methodRoute.operationId,
        "bp.view.renderer": renderer,
        "bp.view.kind": requestedKind,
        "bp.view.status": handlerStatus
      }, () => failure
        ? statusRenderer.renderPublicError!({ status: handlerStatus, code: failure.code, message: failure.message }, renderContext)
        : statusRenderer.render(data, renderContext)));
      // A declared service validation renderer can supply a local fragment.
      // Framework-owned/auth error pages use their separate status response path.
      return htmlResponse(toHtmlString(html), handlerStatus, htmlContentType(statusMode, methodRoute.chrome));
    }
    // No specific renderer found.
    if (!shouldFallThroughToDefaultRenderer(handlerStatus)) {
      // 4xx/5xx without a specific renderer -> empty body with status.
      ensureCoreHttpOutcome(event, {
        code: "response.status_unclassified",
        reason: `Handler returned HTTP ${handlerStatus} without an explicit diagnostic`
      });
      return new Response(null, { status: handlerStatus });
    }
    // 2xx without specific -> fall through to default renderer, but keep handlerStatus.
  }

  // Fragment request via `_f` query param or Accept header
  if (fragmentKey) {
    const resolved = resolveRenderer(route, renderer, "fragment", method, undefined, fragmentKey);
    if (!resolved) {
      logNegotiationFailure(obs, route, method, "fragment_renderer_not_found", {
        "http.request.accept": acceptHeader ?? "",
        "bp.view.renderer": renderer,
        "bp.view.kind": "fragment",
        "bp.view.key": fragmentKey
      });
      return coreJsonResponse({
        error: `No fragment renderer found for fragment="${fragmentKey}" in renderer "${renderer}"`
      }, 406, "representation.fragment_not_found", `Fragment renderer "${fragmentKey}" was not found`);
    }

    const html = await withCoreFailure(event, "render.fragment_failed", () => withSpan(obs, "bp.view.render", {
      "bp.route.view_id": route.viewId,
      "bp.route.operation_id": methodRoute.operationId,
      "bp.view.renderer": renderer,
      "bp.view.kind": "fragment",
      "bp.view.key": fragmentKey
    }, () => resolved.renderer.render(data, renderContext)));
    return htmlResponse(toHtmlString(html), handlerStatus, htmlContentType("fragment", methodRoute.chrome));
  }

  // Component request via `_c` query param
  if (componentId) {
    const resolved = resolveRenderer(route, renderer, "component", method, componentId);
    if (!resolved) {
      logNegotiationFailure(obs, route, method, "component_renderer_not_found", {
        "http.request.accept": acceptHeader ?? "",
        "bp.view.renderer": renderer,
        "bp.view.kind": "component",
        "bp.view.key": componentId
      });
      return coreJsonResponse({
        error: `No component renderer found for _c="${componentId}" in renderer "${renderer}"`
      }, 406, "representation.component_not_found", `Component renderer "${componentId}" was not found`);
    }

    const html = await withCoreFailure(event, "render.component_failed", () => withSpan(obs, "bp.view.render", {
      "bp.route.view_id": route.viewId,
      "bp.route.operation_id": methodRoute.operationId,
      "bp.view.renderer": renderer,
      "bp.view.kind": "component",
      "bp.view.key": componentId
    }, () => resolved.renderer.render(data, renderContext)));
    return htmlResponse(toHtmlString(html), handlerStatus, htmlContentType("fragment", methodRoute.chrome));
  }

  // Page request - only page renderers allowed
  const resolved = resolveRenderer(route, renderer, "page", method);
  if (!resolved) {
    logNegotiationFailure(obs, route, method, "page_renderer_not_found", {
      "http.request.accept": acceptHeader ?? "",
      "bp.view.renderer": renderer,
      "bp.view.kind": "page"
    });
    return coreJsonResponse({
      error: `No page renderer found for renderer "${renderer}"`
    }, 406, "representation.page_not_found", `Page renderer "${renderer}" was not found`);
  }

  const html = await withCoreFailure(event, "render.page_failed", () => withSpan(obs, "bp.view.render", {
    "bp.route.view_id": route.viewId,
    "bp.route.operation_id": methodRoute.operationId,
    "bp.view.renderer": renderer,
    "bp.view.kind": "page"
  }, () => resolved.renderer.render(data, renderContext)));
  const mode = representation.mode ?? "page";
  const chrome = mode === "page" && method === "GET" && handlerStatus >= 200 && handlerStatus < 300
    ? pageChrome : methodRoute.chrome;
  return htmlResponse(toHtmlString(html), handlerStatus, htmlContentType(mode, chrome));
}

// -- Streaming routes (spec/streaming.md) ----------------------------

type AnyStreamHandler = BpStreamHandler<any, any, any, any, any>;

/**
 * Handle representations that stream, returning null for buffered ones so the
 * caller falls through to standard negotiation over `{ items, summary? }`.
 */
async function handleStreamRepresentation(
  route: RegisteredRoute,
  handler: AnyStreamHandler,
  ctx: RouteHandlerContext,
  event: BetterPortalEvent,
  url: URL,
  method: HttpMethod,
  obs?: BetterPortalObservability,
  dependencyAliases: Readonly<Record<string, string>> = {}
): Promise<Response | null> {
  const acceptHeader = acceptHeaderFromEvent(event);
  const representation = resolveRequestedRepresentation(acceptHeader);

  if (representation.kind === "ndjson") {
    return ndjsonStreamResponse(handler, ctx);
  }

  if (representation.kind !== "html") return null;

  // Fragment/component selectors render over the buffered data set.
  if (url.searchParams.get("_f") || url.searchParams.get("_c")) return null;

  const renderer = rendererFromEvent(event);
  if (!renderer) return null;

  const streamSet = route.renderers[renderer]?.stream;
  if (!streamSet) return null;

  // Full-page request with a page renderer available -> buffered render of the
  // complete data set (crawlers, no-SSE clients). Fragment swaps stream.
  if (representation.mode === "page" && resolveRenderer(route, renderer, "page", method)) {
    return null;
  }

  const shellCtx: StreamShellContext = {
    sseConnectPath: `${url.pathname}/__sse${url.search}`,
    params: ctx.params,
    query: ctx.query
  };
  const html = await withCoreFailure(event, "render.stream_shell_failed", () => withSpan(obs, "bp.view.render", {
    "bp.route.view_id": route.viewId,
    "bp.view.renderer": renderer,
    "bp.view.kind": "stream-shell"
  }, () => streamSet.renderShell(shellCtx, createViewRenderContext(route, ctx, dependencyAliases, renderer, "fragment", "page", undefined, 200))));
  return htmlResponse(toHtmlString(html), 200, htmlContentType("fragment", route.methodRoutes?.[method]?.chrome));
}

/**
 * SSE delivery of the frame stream at `{path}/__sse`. With a theme context and
 * stream renderers, event payloads are server-rendered HTML; otherwise frame
 * JSON (spec/streaming.md section 2.3, section 4.1). Runs the generator itself - no stream
 * state is shared with the shell request.
 */
async function handleStreamSse(
  registryRoutes: ReadonlyArray<RegisteredRoute>,
  dependencyAliases: Readonly<Record<string, string>>,
  route: RegisteredRoute,
  handler: AnyStreamHandler,
  event: BetterPortalEvent,
  obs: BetterPortalObservability | undefined,
  routerOptions: H3RouterObservabilityOptions
): Promise<Response | BodyInit> {
  const ctx = await prepareSseContext(
    registryRoutes,
    dependencyAliases,
    route,
    event,
    obs,
    routerOptions
  );
  if (ctx instanceof Response) return ctx;

  const renderer = rendererFromEvent(event);
  const streamSet = renderer ? route.renderers[renderer]?.stream : undefined;

  const renderContext = streamSet && renderer ? createViewRenderContext(route, ctx, dependencyAliases, renderer, "fragment", "page", undefined, 200) : undefined;
  const stream = createEventStream(event);

  (async () => {
    try {
      const abort = new AbortController();
      stream.onClosed(() => abort.abort());
      await driveStream(handler, { ...ctx, signal: abort.signal }, {
        onItem: async (item) => {
          await stream.push({
            event: "item",
            data: streamSet
              ? toHtmlString(streamSet.renderItem(item, renderContext!))
              : JSON.stringify({ kind: "item", data: item })
          });
        },
        onSummary: async (summary) => {
          if (streamSet && !streamSet.renderSummary) return;
          await stream.push({
            event: "summary",
            data: streamSet?.renderSummary
              ? toHtmlString(streamSet.renderSummary(summary, renderContext!))
              : JSON.stringify({ kind: "summary", data: summary })
          });
        },
        onError: async (frame) => {
          await stream.push({
            event: "error",
            data: streamSet?.renderError
              ? toHtmlString(streamSet.renderError(frame, renderContext!))
              : JSON.stringify(frame)
          });
        },
        onEnd: async (count) => {
          await stream.push({
            event: "end",
            data: streamSet ? "" : JSON.stringify({ kind: "end", count })
          });
        }
      });
    } catch (error) {
      // client disconnected mid-stream or push failed - nothing left to report
      obs?.logger.warn("BP stream SSE aborted: {msg}", { msg: (error as Error).message });
    }
    await stream.close().catch(() => {});
  })();

  return stream.send();
}

// -- Auth resolver ----------------------------------------------------

interface AuthResult {
  user?: ValidatedUserClaims;
  serviceCaller?: ValidatedServiceClaims;
  callerMode?: ApiCallerMode;
  error?: string;
  code?: string;
  status: number;
  requiredPermissions?: ReadonlyArray<RequiredPermissionDescriptor>;
}

class PermissionDenied extends Error {}

function permissionContext(auth: H3AuthContext | undefined, owner: string, roles?: string[]) {
  const granted = new Set(auth && owner && roles
    ? servicePermissions({ auth: auth.appAuthConfig }, roles, [owner]) : []);
  return {
    can: (key: string) => granted.has(key),
    requirePermission(key: string) { if (!granted.has(key)) throw new PermissionDenied("Permission required"); }
  };
}

function requestPermissionOwner(auth: H3AuthContext | undefined, options: H3RouterObservabilityOptions): string {
  // null is an explicit rejection by the host; never replace it with a plugin alias.
  if (auth?.permissionServiceId !== undefined) return auth.permissionServiceId ?? "";
  return resolvePermissionServiceId(options.resolveRouteServiceId?.() ?? options.serviceId ?? "", auth?.serviceIdAliases) ?? "";
}

async function loadAuthContext(
  event: BetterPortalEvent,
  route: RegisteredRoute,
  routerOptions: H3RouterObservabilityOptions,
  obs?: BetterPortalObservability
): Promise<H3AuthContext | undefined> {
  try {
    return await routerOptions.resolveAuth?.(event, route);
  } catch (err) {
    obs?.logger.warn("Auth resolver threw: {msg}", { msg: (err as Error).message });
    return undefined;
  }
}

/**
 * Resolve authentication and authorization per spec section 0.5.
 * Returns either a validated user (or undefined for anonymous) or an error.
 */
async function resolveRequestAuth(
  apiAuth: ApiAuthRequirement,
  event: BetterPortalEvent,
  authContext: H3AuthContext | undefined,
  route: RegisteredRoute,
  method: HttpMethod,
  permissionServiceId: string,
  obs?: BetterPortalObservability,
  additionalPermissions: ApiAuthRequirement["permissions"] = apiAuth.permissions
): Promise<AuthResult> {
  const required = apiAuth.required;
  const primaryHeader = event.req.headers.get("authorization");
  const secondaryHeader = event.req.headers.get("x-bp-service-authorization");
  const primary = primaryHeader?.startsWith("Bearer ") ? primaryHeader.slice(7) : null;
  const secondary = secondaryHeader?.startsWith("Bearer ") ? secondaryHeader.slice(7) : null;
  const callerMode: ApiCallerMode | undefined = secondaryHeader !== null
    ? "delegated"
    : primary && isServiceToken(primary)
      ? "service"
      : primary
        ? "user"
        : undefined;

  const machineEnvelope = secondaryHeader !== null || Boolean(primary && isServiceToken(primary)) || event.req.headers.has("x-bp-service-id");
  if (machineEnvelope && (!primary || !callerMode || callerMode === "user")) {
    return { status: 401, error: "Incomplete service authentication envelope", code: "s2s.headers_missing" };
  }
  if (!primary || !callerMode) {
    if (required) return { status: 401, error: "Authentication required", code: "auth.required" };
    return { status: 200 };
  }

  const allowedCallers = apiAuth.callers ?? ["user"];
  if (!allowedCallers.includes(callerMode)) {
    if (required || machineEnvelope) return { status: 403, error: `${callerMode} callers are not allowed`, code: "auth.caller_not_allowed" };
    return { status: 200 };
  }

  if (!authContext) {
    if (required || machineEnvelope) return { status: 503, error: "Auth context unavailable", code: "auth.context_unavailable" };
    return { status: 200 };
  }

  if (callerMode === "user") {
    return resolveUserRequestAuth(primary, apiAuth, authContext, obs);
  }

  const sourceServiceId = event.req.headers.get("x-bp-service-id");
  const tenantId = event.req.headers.get("x-bp-tenant-id");
  const appId = event.req.headers.get("x-bp-app-id");
  if (!sourceServiceId || !tenantId || !appId) {
    return { status: 401, error: "Service, tenant, and app headers are required for S2S calls", code: "s2s.headers_missing" };
  }
  if (tenantId !== authContext.tenantId || appId !== authContext.appId) {
    return { status: 401, error: "S2S headers do not match the resolved tenant/app", code: "s2s.context_mismatch" };
  }
  if (!authContext.serviceVerifier) {
    return { status: 503, error: "Service auth context unavailable", code: "s2s.verifier_unavailable" };
  }

  const verifyService = async (token: string, mode: "service" | "delegated"): Promise<ValidatedServiceClaims | AuthResult> => {
    try {
      const claims = await authContext.serviceVerifier!.verify(token, {
        tenantId: authContext.tenantId,
        appId: authContext.appId,
        viewId: route.viewId,
        method,
        mode,
        sourceServiceId,
        // The exact approved binding/view/method is the machine baseline.
        requiredPermissions: additionalPermissions.flatMap((requirement) => requirement.permissions)
      });
      if (!route.path.startsWith("/.well-known/") && claims.aud !== permissionServiceId) {
        return { status: 403, error: "Service access denied", code: "s2s.access_denied" };
      }
      return claims;
    } catch (err) {
      obs?.logger.warn("Service token verification failed: {msg}", { msg: (err as Error).message });
      const status = (err as { status?: number }).status === 403 ? 403 : 401;
      return {
        status,
        error: status === 403 ? "Service access denied" : "Invalid service token",
        code: status === 403 ? "s2s.access_denied" : "s2s.token_invalid"
      };
    }
  };

  if (callerMode === "service") {
    const serviceCaller = await verifyService(primary, "service");
    if ("status" in serviceCaller) return serviceCaller;
    return { status: 200, serviceCaller, callerMode };
  }

  if (!secondary || isServiceToken(primary)) {
    return {
      status: 401,
      error: "Delegated calls require a BP user token and a service token",
      code: "s2s.delegated_token_invalid"
    };
  }
  const userResult = await resolveUserRequestAuth(primary, apiAuth, authContext, obs);
  if (userResult.error || !userResult.user) return userResult.error
    ? userResult
    : { status: 401, error: "Valid BP user token required", code: "s2s.delegated_token_invalid" };
  const serviceCaller = await verifyService(secondary, "delegated");
  if ("status" in serviceCaller) return serviceCaller;
  return { status: 200, user: userResult.user, serviceCaller, callerMode };
}

async function resolveUserRequestAuth(
  bearer: string,
  apiAuth: ApiAuthRequirement,
  authContext: H3AuthContext,
  obs?: BetterPortalObservability
): Promise<AuthResult> {
  const required = apiAuth.required;
  const verifier = authContext.verifier;
  if (!verifier) {
    if (required) return { status: 503, error: "Auth context unavailable", code: "auth.context_unavailable" };
    return { status: 200 };
  }
  let claims: JwtClaims;
  try {
    claims = await withSpan(obs, "bp.auth.verify_token", {
      "bp.auth.required": required,
      "bp.auth.tenant_id": authContext.tenantId,
      "bp.auth.app_id": authContext.appId
    }, () => verifier.verify(bearer, {
      tenantId: authContext.tenantId,
      appId: authContext.appId
    }));
  } catch (err) {
    obs?.logger.warn("JWT verification failed: {msg}", { msg: (err as Error).message });
    if (required) return { status: 401, error: "Invalid token", code: "auth.token_invalid" };
    return { status: 200 };
  }

  if (claims.tenantId !== authContext.tenantId) {
    obs?.logger.warn("JWT tenantId mismatch: token={t1} request={t2}", {
      t1: claims.tenantId,
      t2: authContext.tenantId
    });
    if (required) return { status: 401, error: "Token bound to a different tenant", code: "auth.token_tenant_mismatch" };
    return { status: 200 };
  }

  if (claims.appId !== authContext.appId) {
    obs?.logger.warn("JWT appId mismatch: token={a1} request={a2}", {
      a1: claims.appId,
      a2: authContext.appId
    });
    if (required) return { status: 401, error: "Token bound to a different app", code: "auth.token_app_mismatch" };
    return { status: 200 };
  }

  if (!matchesAppAudience(claims, authContext.appAuthConfig)) {
    if (required) return { status: 401, error: "Invalid token", code: "auth.token_invalid" };
    return { status: 200 };
  }

  if (apiAuth.permissions.length > 0) {
    const hasPlatformRootRole = claims.roles.includes(PLATFORM_ROOT_PERMISSION_ROLE_ID);
    if (hasPlatformRootRole) {
      const rootMatches = authContext.platformRoot?.tenantId === authContext.tenantId
        && authContext.platformRoot?.appId === authContext.appId
        && claims.tenantId === authContext.platformRoot.tenantId
        && claims.appId === authContext.platformRoot.appId;
      if (rootMatches) {
        return { status: 200, user: claims, callerMode: "user" };
      }
      obs?.logger.error("Reserved platform-root permission role used outside management app: tenant={tenantId} app={appId} rootTenant={rootTenantId} rootApp={rootAppId}", {
        tenantId: claims.tenantId,
        appId: claims.appId,
        rootTenantId: authContext.platformRoot?.tenantId ?? "",
        rootAppId: authContext.platformRoot?.appId ?? ""
      });
    }

    const ok = hasRoutePermissions(claims, apiAuth, authContext.appAuthConfig,
      authContext.serviceIdAliases, authContext.platformRoot);
    if (!ok) {
      if (required) {
        return {
          status: 403,
          error: "Insufficient permissions",
          code: "auth.permissions_insufficient",
          requiredPermissions: apiAuth.permissions
        };
      }
      return { status: 200 };
    }
  }

  return { status: 200, user: claims, callerMode: "user" };
}
function presentationRouteAccess(requirement: ApiAuthRequirement, user: ValidatedUserClaims | undefined, auth: H3AuthContext | undefined): RouteAccess {
  if (!requirement.required && !requirement.elevation) return "ok";
  if (!auth) return "unknown";
  if (!user) return "noauth";
  // BPRoute controls issue browser user requests, including those rendered during delegated calls.
  if (requirement.required && !(requirement.callers ?? ["user"]).includes("user")) return "noperm";
  if (requirement.elevation) { try { requireElevation(user, requirement.elevation); } catch { return "noperm"; } }
  if (!requirement.required) return "ok";
  if (user.roles.includes(PLATFORM_ROOT_PERMISSION_ROLE_ID) && auth.platformRoot?.tenantId === user.tenantId && auth.platformRoot?.appId === user.appId) return "ok";
  if (requirement.permissions.length && !auth.appAuthConfig) return "unknown";
  const grants = expandRolesToPermissions(user.roles, auth.appAuthConfig);
  const aliases = auth.serviceIdAliases ?? {};
  if (!requirement.permissions.every(required => required.permissions.every(action => grants.some(grant =>
    (grant.serviceId === required.serviceId || aliases[grant.serviceId] === required.serviceId)
    && grant.viewId === required.viewId && grant.permissions.includes(action))))) return "noperm";
  return "ok";
}
function expandRolesToPermissions(
  roleIds: ReadonlyArray<string>,
  appAuthConfig?: AppAuthConfig
): ReadonlyArray<{ serviceId: string; viewId: string; permissions: ReadonlyArray<string> }> {
  if (!appAuthConfig) return [];
  const grants: { serviceId: string; viewId: string; permissions: string[] }[] = [];
  for (const role of appAuthConfig.roles) {
    if (!roleIds.includes(role.id)) continue;
    for (const grant of role.permissions) {
      grants.push({
        serviceId: grant.serviceId,
        viewId: grant.viewId,
        permissions: [...grant.permissions]
      });
    }
  }
  return grants;
}

function corsHeadersFromEvent(event: BetterPortalEvent): Record<string, string> {
  const out: Record<string, string> = {};
  const ev = event as unknown as { res?: { headers?: { get?: (n: string) => string | null; forEach?: (cb: (v: string, n: string) => void) => void } } };
  const headers = ev.res?.headers;
  if (!headers) return out;
  if (typeof headers.forEach === "function") {
    headers.forEach((value, name) => {
      if (name.toLowerCase().startsWith("access-control-") || name.toLowerCase() === "vary") {
        out[name] = value;
      }
    });
  }
  return out;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;"
  }[char]!));
}

function formatRequiredPermissions(requiredPermissions: ReadonlyArray<RequiredPermissionDescriptor> = []): string {
  if (requiredPermissions.length === 0) return "";
  return requiredPermissions
    .map((requirement) => `${requirement.serviceId} / ${requirement.viewId} / ${requirement.permissions.join("+")}`)
    .join("; ");
}

function renderAuthError(
  route: RegisteredRoute,
  event: BetterPortalEvent,
  method: HttpMethod,
  status: number,
  code: string,
  message: string,
  requiredPermissions: ReadonlyArray<RequiredPermissionDescriptor> = [],
  context?: ViewRenderContext
): Response {
  const renderer = rendererFromEvent(event);
  const acceptHeader = acceptHeaderFromEvent(event);
  const representation = resolveRequestedRepresentation(acceptHeader);
  const corsHeaders = corsHeadersFromEvent(event);
  const chrome = route.methodRoutes?.[method]?.chrome;

  // Auth errors NEVER emit navigation headers (HX-Location / HX-Redirect). A
  // service has no reliable knowledge of where the auth provider lives - it only
  // knows the JWKS for token *validation*, not a URL the browser should navigate
  // to - and letting it drive a whole-page redirect corrupts the host shell.
  // Login routing belongs to the theme, which resolves the auth service URL from
  // app.auth config and redirects on seeing this 401. Services just report status.

  // Prefer a route/theme status view so the body swaps cleanly into the htmx
  // target as a fragment rather than replacing the shell.
  if (renderer && (representation.kind === "html")) {
    const statusRenderer = resolveStatusRenderer(route, renderer, status, "page", undefined, method);
    if (statusRenderer && context) {
      try {
        const html = statusRenderer.render({ error: message, status, requiredPermissions }, context);
        return coreResponse(new Response(toHtmlString(html), {
          status,
          headers: { ...corsHeaders, "content-type": htmlContentType("status", chrome) }
        }), code, message);
      } catch {
        // fall through to JSON
      }
    }
  }

  if (representation.kind === "html" && status === 403) {
    const details = formatRequiredPermissions(requiredPermissions);
    const html = `
      <section class="container py-4">
        <div class="alert alert-warning border-0 shadow-sm" role="alert">
          <h2 class="h5 mb-2">Permission required</h2>
          <p class="mb-2">${escapeHtml(message)}</p>
          ${details ? `<p class="small mb-0"><strong>Required:</strong> <code>${escapeHtml(details)}</code></p>` : ""}
        </div>
      </section>
    `;
    return coreResponse(new Response(html, {
      status,
      headers: { ...corsHeaders, "content-type": renderer ? htmlContentType("status", chrome) : "text/html; charset=utf-8" }
    }), code, message);
  }

  return coreJsonResponse(
    { error: message, status, requiredPermissions } as unknown as JsonValue,
    status,
    code,
    message,
    undefined,
    corsHeaders
  );
}

async function withCoreFailure<T>(
  event: BetterPortalEvent,
  code: string,
  handler: () => Promise<T> | T
): Promise<T> {
  try {
    return await handler();
  } catch (error) {
    if (error instanceof ElevationRequired) throw error;
    annotateCoreHttpOutcome(event, {
      code,
      reason: (error instanceof Error ? error.message : String(error)).slice(0, 2048)
    });
    throw error;
  }
}

function readTenantAppFromEvent(event: BetterPortalEvent): { tenantId: string; appId: string } | undefined {
  const ctx = event as unknown as { __bpTenantId?: string; __bpAppId?: string };
  if (!ctx.__bpTenantId || !ctx.__bpAppId) return undefined;
  return { tenantId: ctx.__bpTenantId, appId: ctx.__bpAppId };
}

function renderUpgradeRequired(
  route: RegisteredRoute,
  event: BetterPortalEvent,
  method: HttpMethod,
  validation: import("../contracts/auth.js").TenantAppValidation,
  context?: ViewRenderContext
): Response {
  const renderer = rendererFromEvent(event);
  const acceptHeader = acceptHeaderFromEvent(event);
  const representation = resolveRequestedRepresentation(acceptHeader);
  const status = 426;
  const chrome = route.methodRoutes?.[method]?.chrome;

  // Honor Retry-After if requested
  const extraHeaders: Record<string, string> = {};
  if (validation.retryAfterSeconds) {
    extraHeaders["retry-after"] = String(validation.retryAfterSeconds);
  }

  if (renderer && representation.kind === "html") {
    const statusRenderer = resolveStatusRenderer(route, renderer, status, "page", undefined, method);
    if (statusRenderer && context) {
      try {
        const html = statusRenderer.render({
          status,
          reason: validation.reason,
          upgradeUrl: validation.upgradeUrl
        }, context);
        return coreResponse(
          htmlResponse(toHtmlString(html), status, htmlContentType("status", chrome)),
          "route.tenant_app_unavailable",
          validation.reason ?? "Tenant/app is not available for this service"
        );
      } catch {
        // fall through to JSON
      }
    }
  }

  return coreJsonResponse({
    status,
    error: "Upgrade Required",
    reason: validation.reason,
    upgradeUrl: validation.upgradeUrl
  } as unknown as JsonValue, status, "route.tenant_app_unavailable", validation.reason ?? "Upgrade required", undefined, extraHeaders);
}

function applyBpHeadersToEvent(
  event: BetterPortalEvent,
  collector: ReturnType<typeof createBpHeadersCollector>
): void {
  const { setHeaders, removeHeaders } = collector.emit();
  for (const directive of setHeaders) {
    event.res.headers.append("BP-SetHeader", directive);
  }
  for (const name of removeHeaders) {
    event.res.headers.append("BP-RemoveHeader", name);
  }
}

// -- Well-known routes ------------------------------------------------

/**
 * Register BetterPortal well-known discovery and health endpoints.
 */
export function registerBpWellKnownRoutes(
  app: BetterPortalH3App,
  manifest: PluginManifest,
  bpSchema: BpSchemaOutput,
  options: {
    health?: (event: BetterPortalEvent) => Response | JsonValue | Promise<Response | JsonValue>;
    llmsContext?: (event: BetterPortalEvent) => ThemeLlmsContext | null;
  } = {}
): void {
  const resolveLlmsContext = options.llmsContext;
  if (manifest.shell && resolveLlmsContext) {
    app.get(ThemeLlmsDocumentPaths.drop, (event) => {
      const context = resolveLlmsContext(event);
      return new Response(
        context ? renderThemeLlmsDrop(context, bpSchema) : "BetterPortal app context is not available yet.\n",
        {
          status: context ? 200 : 404,
          headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }
        }
      );
    });
  }
  app.get("/.well-known/bp/schema.json", () => {
    return jsonResponse(bpSchema as unknown as JsonValue);
  });

  app.get("/.well-known/bp/health", async (event) => {
    const health = await options.health?.(event);
    if (health instanceof Response) return health;
    if (health !== undefined) return jsonResponse(health);
    return jsonResponse({ ok: true }, 200, { "cache-control": "no-store" });
  });

  app.get("/.well-known/bp/manifest", () => {
    return jsonResponse(manifest as unknown as JsonValue);
  });

  app.get("/.well-known/bp/resources", () => {
    return jsonResponse({
      resources: manifest.developerResources.map(({ content: _content, ...resource }) => ({
        ...resource,
        url: `/.well-known/bp/resources/${encodeURIComponent(resource.id)}`
      }))
    } as unknown as JsonValue);
  });

  app.get("/.well-known/bp/resources/**", (event) => {
    const encodedId = event.url.pathname.slice("/.well-known/bp/resources/".length);
    let id: string;
    try { id = decodeURIComponent(encodedId); }
    catch {
      return coreJsonResponse(
        { error: "invalid_resource_id" },
        400,
        "discovery.resource_id_invalid",
        "Developer resource id is not valid URL encoding"
      );
    }
    const resource = manifest.developerResources.find((candidate) => candidate.id === id);
    if (!resource) {
      return coreJsonResponse(
        { error: "resource_not_found" },
        404,
        "discovery.resource_not_found",
        `Developer resource "${id}" was not found`
      );
    }
    return new Response(resource.content, {
      headers: {
        "content-type": resource.mediaType,
        "cache-control": `public, max-age=${manifest.cacheHints.metadataTtlSeconds}`,
        "content-security-policy": "sandbox; default-src 'none'",
        "x-content-type-options": "nosniff"
      }
    });
  });
}
