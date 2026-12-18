import { PublicFailure, standardFailure } from "./publicError.js";
import { parseAcceptHeader } from "./media.js";
import { H3, HTTPError, getRequestIP, getRequestURL, handleCors, toNodeHandler } from "h3";
import { STATUS_CODES } from "node:http";
import { JsonValue } from "../contracts/json.js";
import {
  type BetterPortalObservability,
  type BetterPortalRemoteTraceContext,
  type HttpOutcomeDiagnostic,
  type HttpOutcomeSource,
  type ObservabilityAttributes
} from "../contracts/observability.js";
import { toHtmlString, type HeaderMap } from "./http.js";
import { baggageWithSession, requestPropagation, type BetterPortalRequestPropagation } from "./traceContext.js";
import { uuidv7 } from "./uuid.js";
import { type NegotiatedViewResponse } from "./view.js";

export type BetterPortalEvent = import("h3").H3Event;
export type BetterPortalH3App = import("h3").H3;
type BetterPortalCorsOptions = import("h3").CorsOptions;
type H3HTTPResponse = import("h3").HTTPResponse;
type BetterPortalHandler = (event: BetterPortalEvent, ...args: unknown[]) => unknown;
type BetterPortalRouteRegistrar = (path: string, handler: BetterPortalHandler, ...options: unknown[]) => BetterPortalH3App;
type BetterPortalRouteRegistrarName = "get" | "post" | "put" | "patch" | "delete" | "options" | "use";

export interface BetterPortalAppOptions {
  createRequestObservability?: (
    name: string,
    attributes: ObservabilityAttributes,
    parent?: BetterPortalRemoteTraceContext
  ) => BetterPortalObservability;
}

type ObservedEventState = {
  rootObservability?: BetterPortalObservability;
  currentObservability?: BetterPortalObservability;
  propagation: BetterPortalRequestPropagation;
  startedAt: number;
  diagnostic?: ResolvedHttpOutcomeDiagnostic;
};

type ResolvedHttpOutcomeDiagnostic = HttpOutcomeDiagnostic & {
  readonly source: HttpOutcomeSource;
};

const RESPONSE_DIAGNOSTICS = new WeakMap<Response, ResolvedHttpOutcomeDiagnostic>();
const DIAGNOSTIC_BODY_LIMIT = 2 * 1024;

function observedEventState(event: BetterPortalEvent): ObservedEventState | undefined {
  return (event as unknown as { __bpObservedEvent?: ObservedEventState }).__bpObservedEvent;
}

function byteCountFromHeader(value: string | null): number {
  if (!value) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function responseByteCount(response: Response): number {
  const contentLength = byteCountFromHeader(response.headers.get("content-length"));
  if (contentLength > 0) return contentLength;
  return 0;
}

export function eventObservability(event: BetterPortalEvent): BetterPortalObservability | undefined {
  return observedEventState(event)?.currentObservability;
}

export function eventSessionId(event: BetterPortalEvent): string | undefined {
  return observedEventState(event)?.propagation.sessionId;
}

export function eventTracePropagation(event: BetterPortalEvent): BetterPortalRequestPropagation {
  const state = observedEventState(event);
  const obs = state?.currentObservability;
  return {
    ...(state?.propagation ?? {}),
    ...(obs ? {
      parent: {
        traceId: obs.traceId,
        spanId: obs.spanId,
        traceFlags: state?.propagation.parent?.traceFlags ?? 1,
        ...(state?.propagation.parent?.traceState ? { traceState: state.propagation.parent.traceState } : {})
      }
    } : {})
  };
}

function setEventDiagnostic(
  event: BetterPortalEvent,
  diagnostic: HttpOutcomeDiagnostic,
  source: HttpOutcomeSource
): void {
  const state = observedEventState(event);
  if (!state) return;
  state.diagnostic = resolveDiagnostic(diagnostic, source);
}

export function annotateHttpOutcome(event: BetterPortalEvent, diagnostic: HttpOutcomeDiagnostic): void {
  setEventDiagnostic(event, diagnostic, "explicit");
}

export function annotateCoreHttpOutcome(event: BetterPortalEvent, diagnostic: HttpOutcomeDiagnostic): void {
  setEventDiagnostic(event, diagnostic, "core");
}

export function ensureCoreHttpOutcome(event: BetterPortalEvent, diagnostic: HttpOutcomeDiagnostic): void {
  if (observedEventState(event)?.diagnostic) return;
  setEventDiagnostic(event, diagnostic, "core");
}

export function withHttpOutcome(response: Response, diagnostic: HttpOutcomeDiagnostic): Response {
  RESPONSE_DIAGNOSTICS.set(response, resolveDiagnostic(diagnostic, "explicit"));
  return response;
}

export function withCoreHttpOutcome(response: Response, diagnostic: HttpOutcomeDiagnostic): Response {
  RESPONSE_DIAGNOSTICS.set(response, resolveDiagnostic(diagnostic, "core"));
  return response;
}

export function redactTelemetryUrl(input: string | URL | null | undefined): string {
  if (!input) return "";
  try {
    const safe = new URL(input);
    safe.username = "";
    safe.password = "";
    safe.hash = "";
    const query = new URLSearchParams();
    for (const name of safe.searchParams.keys()) query.append(name, "[REDACTED]");
    safe.search = query.toString();
    return safe.toString();
  } catch {
    return "[REDACTED]";
  }
}

/**
 * The direct socket peer IP of the request - i.e. NOT derived from
 * X-Forwarded-For. Use this to decide whether a request actually arrived from a
 * trusted upstream proxy before honouring any proxy-supplied headers.
 */
export function getEventPeerIp(event: BetterPortalEvent): string | undefined {
  return getRequestIP(event, { xForwardedFor: false }) ?? undefined;
}

export function createBetterPortalApp(options: BetterPortalAppOptions = {}): BetterPortalH3App {
  const app = new H3({
    // H3 also produces errors outside route dispatch, including route misses.
    onError: (error, event) => handlerFailureResponse(event, error),
    onRequest: (event) => {
      const incomingTraceParent = event.req.headers.get("traceparent");
      const incoming = requestPropagation(event.req.headers);
      const isDocumentNavigation = event.req.method === "GET" && (
        event.req.headers.get("sec-fetch-dest") === "document"
        || (!event.req.headers.get("hx-request") && (event.req.headers.get("accept") ?? "").includes("text/html"))
      );
      const sessionId = incoming.sessionId ?? (isDocumentNavigation ? uuidv7() : undefined);
      const propagation: BetterPortalRequestPropagation = {
        ...incoming,
        ...(sessionId ? {
          sessionId,
          baggage: baggageWithSession(incoming.baggage, sessionId)
        } : {})
      };
      const attributes = {
        ...requestAttributes(event),
        ...(sessionId ? { "bp.session.id": sessionId } : {}),
        ...(incomingTraceParent ? { "bp.trace.remote_parent_valid": Boolean(incoming.parent) } : {})
      };
      const obs = options.createRequestObservability?.(
        "bp.http.request",
        attributes,
        incoming.parent
      );
      (event as unknown as { __bpObservedEvent?: ObservedEventState }).__bpObservedEvent = {
        ...(obs ? { rootObservability: obs, currentObservability: obs } : {}),
        propagation,
        startedAt: performance.now()
      };
    },
    onResponse: async (response, event) => {
      event.res.headers.forEach((value, name) => {
        if (!response.headers.has(name)) response.headers.set(name, value);
      });

      const state = observedEventState(event);
      const rootObservability = state?.rootObservability;
      if (!state || !rootObservability) return;

      const durationMs = roundedDuration(performance.now() - state.startedAt);
      const requestUrl = getRequestURL(event);
      const requestIp = getRequestIP(event, { xForwardedFor: true }) ?? "";
      const bpContext = (event as unknown as { __bpTenantId?: string; __bpAppId?: string });
      const diagnostic = await resolveHttpOutcome(event, response);
      const attrs = {
        method: event.req.method,
        path: requestUrl.pathname,
        status: response.status,
        durationMs,
        callerIp: requestIp,
        host: event.req.headers.get("host") ?? "",
        referer: redactTelemetryUrl(event.req.headers.get("referer")),
        tenantId: bpContext.__bpTenantId ?? "",
        appId: bpContext.__bpAppId ?? "",
        requestBytes: byteCountFromHeader(event.req.headers.get("content-length")),
        responseBytes: responseByteCount(response),
        outcomeCode: diagnostic?.code ?? "",
        outcomeReason: diagnostic?.reason ?? "",
        ...httpOutcomeAttributes(event, response, diagnostic)
      };
      const message = "BP REQUEST: {method} {path} -> {status} in {durationMs}ms callerIp={callerIp} host={host} referer={referer} tenant={tenantId} app={appId} requestBytes={requestBytes} responseBytes={responseBytes} outcome={outcomeCode} reason={outcomeReason}";

      if (response.status >= 500) {
        rootObservability.logger.error(message, attrs);
      } else if (response.status >= 400) {
        rootObservability.logger.warn(message, attrs);
      } else {
        rootObservability.logger.info(message, attrs);
      }

      rootObservability.end({
        "http.response.status_code": response.status,
        "duration.ms": durationMs,
        ...httpOutcomeAttributes(event, response, diagnostic)
      });
    }
  });
  // Catch before H3 normalizes thrown values. This covers middleware, route
  // policies and registrations such as app.on and app.all as well as verbs.
  app.use((event, next) => withHttpFailureHandling(event, next));
  return observeRegisteredHandlers(app);
}

export function createBetterPortalNodeHandler(app: BetterPortalH3App) {
  return toNodeHandler(app);
}

export function eventHeaders(event: BetterPortalEvent): HeaderMap {
  return event.req.headers;
}

export function acceptHeaderFromEvent(event: BetterPortalEvent): string | undefined {
  return event.req.headers.get("accept") ?? undefined;
}

function contentTypeWithCharset(contentType: string): string {
  return contentType.toLowerCase().includes("charset=")
    ? contentType
    : `${contentType}; charset=utf-8`;
}

export function jsonResponse(body: JsonValue, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...headers
    }
  });
}

export function htmlResponse(body: string, status = 200, contentType = "text/html", headers?: HeadersInit): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": contentTypeWithCharset(contentType),
      ...headers
    }
  });
}

export function negotiatedResponseToWebResponse(negotiated: NegotiatedViewResponse): Response {
  if (negotiated.contentType.startsWith("text/html")) {
    return htmlResponse(toHtmlString(negotiated.body ?? ""), negotiated.status, negotiated.contentType);
  }

  return jsonResponse(negotiated.body as JsonValue, negotiated.status, {
    "content-type": contentTypeWithCharset(negotiated.contentType)
  });
}

function normalizeHttpResponse(response: H3HTTPResponse): Response {
  return new Response(response.body ?? null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

export function handleCorsRequest(event: BetterPortalEvent, options: BetterPortalCorsOptions): Response | false {
  const corsResponse = handleCors(event, options);
  if (corsResponse === false) {
    return false;
  }

  return corsResponse instanceof Response ? corsResponse : normalizeHttpResponse(corsResponse);
}

function statusCodeFromResult(event: BetterPortalEvent, result: unknown): number {
  if (result instanceof Response) {
    return result.status;
  }

  return event.res.status || 200;
}

function requestAttributes(event: BetterPortalEvent): ObservabilityAttributes {
  const requestUrl = getRequestURL(event);
  const requestIp = getRequestIP(event, { xForwardedFor: true });
  const origin = event.req.headers.get("origin");
  const requestedMethod = event.req.headers.get("access-control-request-method");
  const requestedHeaders = event.req.headers.get("access-control-request-headers");

  return {
    "http.request.method": event.req.method,
    "url.full": redactTelemetryUrl(requestUrl),
    "url.path": requestUrl.pathname,
    "server.address": event.req.headers.get("host") ?? "",
    "http.request.header.referer": redactTelemetryUrl(event.req.headers.get("referer")),
    ...(origin ? { "http.request.header.origin": origin } : {}),
    ...(requestedMethod ? { "http.request.header.access_control_request_method": requestedMethod } : {}),
    ...(requestedHeaders ? { "http.request.header.access_control_request_headers": requestedHeaders.slice(0, 1024) } : {}),
    "network.protocol.name": requestUrl.protocol.replace(":", ""),
    ...(requestIp ? { "client.address": requestIp } : {})
  };
}

function responseKind(event: BetterPortalEvent, response: Response): string {
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (response.status === 204 || response.status === 205 || response.status === 304 || response.body === null) return "empty";
  if (response.status >= 300 && response.status < 400 && response.headers.has("location")) return "redirect";
  if (response.headers.has("content-disposition")) return "file";
  if (contentType.includes("application/vnd.betterportal.metadata+json")) return "metadata";
  if (contentType.includes("application/x-ndjson")) return "ndjson";
  if (contentType.includes("text/event-stream")) return "sse";
  if (contentType.includes("application/json") || contentType.includes("+json")) return "json";
  if (contentType.includes("text/html")) {
    if (/(?:^|;)\s*mode=status(?:;|$)/i.test(contentType)) return "html.status";
    if (/(?:^|;)\s*mode=fragment(?:;|$)/i.test(contentType)) {
      return event.url.searchParams.has("_c") ? "html.component" : "html.fragment";
    }
    return "html.page";
  }
  return contentType ? "raw" : "unknown";
}

function normalizeDiagnosticReason(value: string): string {
  // eslint-disable-next-line no-control-regex -- Strip control characters from diagnostic output.
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, DIAGNOSTIC_BODY_LIMIT);
}

function resolveDiagnostic(
  diagnostic: HttpOutcomeDiagnostic,
  source: HttpOutcomeSource
): ResolvedHttpOutcomeDiagnostic {
  return {
    code: diagnostic.code.trim().slice(0, 128) || "http.unclassified",
    reason: normalizeDiagnosticReason(diagnostic.reason) || "HTTP request failed",
    source,
    ...(diagnostic.attributes ? { attributes: diagnostic.attributes } : {})
  };
}

function inferHttpOutcome(status: number): ResolvedHttpOutcomeDiagnostic {
  return {
    code: "http.unclassified",
    reason: STATUS_CODES[status] || `HTTP ${status}`,
    source: "http-status"
  };
}

async function resolveHttpOutcome(
  event: BetterPortalEvent,
  response: Response
): Promise<ResolvedHttpOutcomeDiagnostic | undefined> {
  const state = observedEventState(event);
  const attached = RESPONSE_DIAGNOSTICS.get(response);
  if (attached && state) state.diagnostic = attached;
  if (attached) return attached;
  if (state?.diagnostic) return state.diagnostic;
  if (response.status >= 200 && response.status < 400) return undefined;
  const inferred = inferHttpOutcome(response.status);
  if (state) state.diagnostic = inferred;
  return inferred;
}

function httpOutcomeAttributes(
  event: BetterPortalEvent,
  response: Response,
  diagnostic?: ResolvedHttpOutcomeDiagnostic
): ObservabilityAttributes {
  return {
    ...(diagnostic?.attributes ?? {}),
    "bp.http.response_kind": responseKind(event, response),
    ...(diagnostic ? {
      "bp.http.outcome_code": diagnostic.code,
      "bp.http.outcome_reason": diagnostic.reason,
      "bp.http.outcome_source": diagnostic.source
    } : {})
  };
}

function roundedDuration(durationMs: number): number {
  return Math.round(durationMs * 100) / 100;
}

const HTTP_FAILURE_HEADERS = [
  "allow", "retry-after", "www-authenticate", "proxy-authenticate", "content-range",
  "accept-patch", "accept-post", "upgrade", "vary", "cache-control"
];

/** @internal Shared by the application and routers mounted on an existing H3 host. */
export async function withHttpFailureHandling<T>(
  event: BetterPortalEvent,
  invoke: () => T | Promise<T>,
  obs = eventObservability(event)
): Promise<T | Response> {
  try {
    return await invoke();
  } catch (error) {
    return handlerFailureResponse(event, error, obs);
  }
}

function handlerFailureResponse(event: BetterPortalEvent, error: unknown, obs = eventObservability(event)): Response {
  if (error instanceof Response) return error;
  const html = parseAcceptHeader(acceptHeaderFromEvent(event))
    .find(entry => ["application/json", "*/*", "text/html"].includes(entry.mediaType))?.mediaType === "text/html";
  if (error instanceof PublicFailure) {
    ensureCoreHttpOutcome(event, { code: error.code, reason: error.message });
    return html ? htmlResponse(error.html, error.status) : jsonResponse(error.body, error.status);
  }

  // Only trust an actual intentional HTTPError, never status-like properties
  // on arbitrary exceptions. The status phrase comes from the platform.
  const http = error instanceof HTTPError && !error.unhandled && Number.isInteger(error.status)
    && error.status >= 400 && error.status <= 599 ? error : undefined;
  const status = http?.status ?? 500;
  const response = html ? standardFailure(status) : jsonResponse({ error: STATUS_CODES[status] ?? "Request failed" }, status);
  if (http) {
    for (const name of HTTP_FAILURE_HEADERS) {
      const value = http.headers?.get(name);
      if (value) response.headers.set(name, value);
    }
  } else {
    const failure = error instanceof Error ? error : new Error("Handler failed");
    ensureCoreHttpOutcome(event, { code: "framework.exception", reason: failure.message });
    if (obs) obs.error(failure);
    else console.error("BetterPortal handler failed", error);
  }
  return response;
}

function observeRegisteredHandlers(app: BetterPortalH3App): BetterPortalH3App {
  const registrars = app as unknown as Record<BetterPortalRouteRegistrarName, BetterPortalRouteRegistrar>;
  const names: BetterPortalRouteRegistrarName[] = ["get", "post", "put", "patch", "delete", "options", "use"];

  for (const name of names) {
    const original = registrars[name].bind(app);
    registrars[name] = (path, handler, ...options) => {
      // Preserve pathless middleware, mounted apps and H3 handler objects.
      if (typeof path !== "string" || typeof handler !== "function") return original(path, handler, ...options);
      return original(path, async (event, ...args) => {
        const obs = eventObservability(event);
        const invoke = () => withHttpFailureHandling(event, () => handler(event, ...args));
        const response = obs
          ? await withObservedEvent(event, obs, "bp.h3.handler", invoke, {
              "http.route": path,
              "http.route.method": name.toUpperCase()
            })
          : await invoke();
        // h3 does not merge middleware-set headers into error Responses.
        if (response instanceof Response && !response.ok) {
          event.res.headers.forEach((value, header) => {
            if (!response.headers.has(header)) response.headers.set(header, value);
          });
        }
        return response;
      }, ...options);
    };
  }

  return app;
}

export async function withObservedEvent<T>(
  event: BetterPortalEvent,
  observability: BetterPortalObservability,
  name: string,
  handler: (event: BetterPortalEvent, span: BetterPortalObservability) => Promise<T> | T,
  attributes: ObservabilityAttributes = {}
): Promise<T> {
  const span = (eventObservability(event) ?? observability).startSpan(name, {
    ...requestAttributes(event),
    ...attributes
  });
  const state = observedEventState(event);
  const previousObservability = state?.currentObservability;
  if (state) state.currentObservability = span;

  try {
    const result = await handler(event, span);
    const outcomeAttributes = result instanceof Response
      ? httpOutcomeAttributes(event, result, await resolveHttpOutcome(event, result))
      : {};
    span.end({
      "http.response.status_code": statusCodeFromResult(event, result),
      ...outcomeAttributes
    });
    return result;
  } catch (error) {
    const normalizedError = error instanceof Error ? error : new Error(String(error));
    span.error(normalizedError, {
      "error.name": normalizedError.name
    });
    if (!observedEventState(event)?.diagnostic) {
      setEventDiagnostic(event, {
        code: "framework.exception",
        reason: normalizeDiagnosticReason(normalizedError.message || normalizedError.name)
      }, "exception");
    }
    span.end({
      "http.response.status_code": event.res.status || 500
    });
    throw error;
  } finally {
    if (state?.currentObservability === span) state.currentObservability = previousObservability;
  }
}
