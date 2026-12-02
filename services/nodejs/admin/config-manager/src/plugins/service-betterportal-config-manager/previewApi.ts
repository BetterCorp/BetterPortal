import type { PostgresStorage } from "./storage/postgres.js";
import { setTimeout as delay } from "node:timers/promises";
import { ConfigRevisionConflictError } from "./storage/core.js";
import { configManagerInstance } from "./credentialDiagnostics.js";
import { buildPreviewProvisioningRoutes } from "./previewDiagnostics.js";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  canonicalJson,
  jsonResponse,
  eventObservability,
  readBoundedJsonBody,
  type BetterPortalConfig,
  type BetterPortalEvent,
  type BetterPortalH3App,
  type JsonValue,
  type PlatformConfigStore
} from "@betterportal/framework";
import {
  PREVIEW_DEPLOYMENT_API_BASE,
  PreviewEnvironmentError,
  authenticatePreviewGroup,
  deleteExpiredPreviewDeployments,
  deletePreviewDeployment,
  provisionPreviewDeployment,
  type IssuedPreviewCredential
} from "./previewEnvironments.js";

const NO_STORE = { "Cache-Control": "no-store" };

export function registerPreviewDeploymentApi(input: {
  app: BetterPortalH3App;
  storage: PlatformConfigStore;
  postgres?: PostgresStorage;
  controlPlaneUrl: string;
  replayEncryptionKey: string;
}): void {
  const route = `${PREVIEW_DEPLOYMENT_API_BASE}/:groupId/deployments/:key`;

  input.app.get(route, async (event) => withPreviewApiErrors(event, input.storage, async () => {
    if (input.postgres) {
      const db = input.postgres.database;
      const result = await db.pool.query(`with
        template as (select value from ${db.entities} where scope_id=$1 and kind='previewEnvironmentGroups' and entity_id=$2),
        target as (select d.value || jsonb_build_object('effectiveConfig',c.value - 'id') as value from ${db.entities} d
          join ${db.entities} c on c.scope_id=d.scope_id and c.kind='previewConfigs' and c.entity_id=d.entity_id
          where d.scope_id=$1 and d.kind='previewEnvironmentDeployments' and d.value->>'groupId'=$2 and d.value->>'key'=$3),
        registrations as (select value from ${db.entities} where scope_id=$1 and kind='tenantServices'
          and value->>'tenantId' in (select value->>'tenantId' from target union select value->>'sourceTenantId' from template)),
        apps as (select value from ${db.entities} where scope_id=$1 and kind='apps'
          and entity_id in (select value->>'appId' from target union select value->>'sourceAppId' from template))
      select (select value from template) as template, (select value from target) as deployment,
        coalesce((select json_agg(value) from apps),'[]'::json) as apps,
        coalesce((select json_agg(r) from ${db.appData.routes} r where scope_id=$1 and app_id in (select value->>'id' from apps)),'[]'::json) as routes,
        coalesce((select json_agg(value) from registrations),'[]'::json) as registrations,
        coalesce((select json_agg(value) from ${db.entities} where scope_id=$1 and kind='manifestCache'
          and entity_id in (select value->>'id' from registrations)),'[]'::json) as manifests,
        exists(select from ${db.entities} where scope_id=$1 and kind='previewEnvironmentDeployments'
          and (value->>'expiresAt')::timestamptz <= now()) as expired`,
        [db.scope, event.context.params?.groupId, event.context.params?.key]);
      const { template, deployment, expired } = result.rows[0];
      if (!template) throw new PreviewEnvironmentError("Preview group was not found", 404);
      await authenticatePreviewGroup(template, event.req.headers.get("authorization"));
      if (!expired) {
        if (!deployment) throw new PreviewEnvironmentError("Preview deployment was not found", 404);
        const { apps, routes, registrations, manifests } = result.rows[0];
        db.appData.hydrate(apps, { routes, roles: [], grants: [], menus: [] });
        const config = { apps, manifestCache: manifests, tenants: [deployment.tenantId, template.sourceTenantId].map(id => ({
          id, services: registrations.filter((service: { tenantId: string }) => service.tenantId === id)
        })) };
        const { credentialReplay: _replay, ...publicDeployment } = deployment;
        return jsonResponse({ ...publicDeployment, revision: deploymentRevision(deployment),
          provisioningRoutes: deploymentProvisioningRoutes(config, template, deployment) } as JsonValue, 200, NO_STORE);
      }
    }
    const config = await input.storage.loadConfig();
    const group = config.previewEnvironmentGroups.find((candidate) => candidate.id === event.context.params?.groupId);
    if (!group) throw new PreviewEnvironmentError("Preview group was not found", 404);
    await authenticatePreviewGroup(group, event.req.headers.get("authorization"));
    const expired = deleteExpiredPreviewDeployments(config);
    if (expired.length) await input.storage.saveConfig(config);
    const deployment = config.previewEnvironmentDeployments.find((candidate) =>
      candidate.groupId === group.id && candidate.key === event.context.params?.key
    );
    if (!deployment) throw new PreviewEnvironmentError("Preview deployment was not found", 404);
    const { credentialReplay: _replay, ...publicDeployment } = deployment;
    return jsonResponse({ ...publicDeployment, revision: deploymentRevision(deployment),
      provisioningRoutes: deploymentProvisioningRoutes(config, group, deployment) } as unknown as JsonValue, 200, NO_STORE);
  }));

  input.app.post(route, async (event) => {
    // Request bodies are streams: parse once, but reauthenticate and recompute on every attempt.
    let bodyPromise: Promise<Record<string, unknown>> | undefined;
    return withPreviewApiErrors(event, input.storage, async () => {
      const config = await input.storage.loadConfig();
      const groupId = event.context.params?.groupId ?? "";
      const key = event.context.params?.key ?? "";
      const group = config.previewEnvironmentGroups.find((candidate) => candidate.id === groupId);
      if (!group) throw new PreviewEnvironmentError("Preview group was not found", 404);
      await authenticatePreviewGroup(group, event.req.headers.get("authorization"));
      const body = await (bodyPromise ??= readObject(event));
      if (body.setupMode !== undefined && body.setupMode !== "pull") {
        throw new PreviewEnvironmentError("Only pull setup mode is supported for preview deployments");
      }
      const existing = config.previewEnvironmentDeployments.find((candidate) => candidate.groupId === groupId && candidate.key === key);
      const hostname = typeof body.hostname === "string" ? body.hostname : existing?.hostname;
      if (!hostname) throw new PreviewEnvironmentError("hostname is required when creating a preview");
      const request = {
        key,
        name: typeof body.name === "string" ? body.name : undefined,
        hostname,
        expiresInDays: parseExpiry(body.expiresInDays),
        services: parseServices(body.services).sort((a, b) => a.serviceId.localeCompare(b.serviceId))
      };
      const requestHash = createHash("sha256").update(JSON.stringify(request)).digest("hex");
      const aad = `${groupId}:${key}:${requestHash}`;
      const replay = existing?.credentialReplay;
      if (replay?.requestHash === requestHash && Date.parse(replay.expiresAt) > Date.now()) {
        const payload = openReplay(replay.ciphertext, input.replayEncryptionKey, aad);
        logPreviewCredentials(event, groupId, key, "replayed", (payload as unknown as { credentials: IssuedPreviewCredential[] }).credentials);
        return jsonResponse(payload, (payload as { created: boolean }).created ? 201 : 200, NO_STORE);
      }
      if (Object.hasOwn(body, "expectedRevision")) {
        const expectedRevision = body.expectedRevision;
        if (expectedRevision !== null && (typeof expectedRevision !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(expectedRevision))) {
          throw new PreviewEnvironmentError("expectedRevision must be a deployment revision or null");
        }
        if ((existing ? deploymentRevision(existing) : null) !== expectedRevision) {
          throw new PreviewEnvironmentError("Preview deployment changed after preflight; reload it before provisioning", 409);
        }
      }
      const result = provisionPreviewDeployment(config, groupId, request, input.controlPlaneUrl);
      const payload = {
        created: result.created,
        preview: {
          key: result.deployment.key,
          name: result.deployment.name,
          hostname: result.deployment.hostname,
          expiresAt: result.deployment.expiresAt ?? null
        },
        credentials: result.credentials
      } as unknown as JsonValue;
      result.deployment.credentialReplay = {
        requestHash,
        ciphertext: sealReplay(payload, input.replayEncryptionKey, aad),
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString()
      };
      await input.storage.saveConfig(config);
      logPreviewCredentials(event, groupId, key, result.created ? "created" : "updated", result.credentials);
      return jsonResponse(payload, result.created ? 201 : 200, NO_STORE);
    });
  });

  input.app.delete(route, async (event) => withPreviewApiErrors(event, input.storage, async () => {
    const config = await input.storage.loadConfig();
    const groupId = event.context.params?.groupId ?? "";
    const key = event.context.params?.key ?? "";
    const group = config.previewEnvironmentGroups.find((candidate) => candidate.id === groupId);
    if (!group) throw new PreviewEnvironmentError("Preview group was not found", 404);
    await authenticatePreviewGroup(group, event.req.headers.get("authorization"));
    const deployment = config.previewEnvironmentDeployments.find((candidate) => candidate.groupId === groupId && candidate.key === key);
    if (deployment) {
      deletePreviewDeployment(config, deployment.id);
      await input.storage.saveConfig(config);
      eventObservability(event)?.logger.info("BP PREVIEW: deleted group={groupId} preview={previewKey} tenant={tenantId}", {
        groupId, previewKey: key, tenantId: deployment.tenantId
      });
    }
    return new Response(null, { status: 204, headers: NO_STORE });
  }));
}

/** Same allowlisted metadata projection for file and scoped PostgreSQL snapshots. */
function deploymentProvisioningRoutes(
  config: Pick<BetterPortalConfig, "apps" | "manifestCache"> & {
    tenants: Array<Pick<BetterPortalConfig["tenants"][number], "id" | "services">>
  },
  group: BetterPortalConfig["previewEnvironmentGroups"][number],
  deployment: BetterPortalConfig["previewEnvironmentDeployments"][number]
) {
  const app = config.apps.find(candidate => candidate.id === deployment.appId && candidate.tenantId === deployment.tenantId);
  const sourceApp = config.apps.find(candidate => candidate.id === group.sourceAppId && candidate.tenantId === group.sourceTenantId);
  const sourceTenant = config.tenants.find(candidate => candidate.id === group.sourceTenantId);
  return buildPreviewProvisioningRoutes(deployment, app, config.manifestCache,
    config.tenants.find(candidate => candidate.id === deployment.tenantId)?.services ?? [],
    sourceApp && sourceTenant ? { app: sourceApp, registrations: sourceTenant.services } : undefined);
}

function deploymentRevision(deployment: BetterPortalConfig["previewEnvironmentDeployments"][number]): string {
  const { credentialReplay: _replay, ...publicDeployment } = deployment;
  return createHash("sha256").update(canonicalJson(JSON.parse(JSON.stringify(publicDeployment)))).digest("base64url");
}

function logPreviewCredentials(
  event: BetterPortalEvent,
  groupId: string,
  previewKey: string,
  action: string,
  credentials: IssuedPreviewCredential[]
): void {
  const logger = eventObservability(event)?.logger;
  logger?.info("BP PREVIEW: {action} group={groupId} preview={previewKey} credentialCount={credentialCount}", {
    action, groupId, previewKey, credentialCount: credentials.length
  });
  for (const credential of credentials) {
    logger?.info("BP PREVIEW: credential {action} group={groupId} preview={previewKey} service={serviceId} serviceInstance={serviceInstanceId} instance={configManagerInstance} controlPlane={controlPlaneUrl}", {
      action, groupId, previewKey,
      serviceId: credential.serviceId,
      serviceInstanceId: credential.instanceId,
      controlPlaneUrl: credential.environment.BP_CONTROL_PLANE_URL,
      configManagerInstance
    });
  }
}

function sealReplay(value: JsonValue, secret: string, aad: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(secret).digest(), iv);
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

function openReplay(value: string, secret: string, aad: string): JsonValue {
  const bytes = Buffer.from(value, "base64");
  const decipher = createDecipheriv("aes-256-gcm", createHash("sha256").update(secret).digest(), bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8")) as JsonValue;
}

async function withPreviewApiErrors(
  event: BetterPortalEvent,
  storage: PlatformConfigStore,
  action: () => Promise<Response>
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ConfigRevisionConflictError) {
        // Never resave the rejected snapshot: discard cached state and rerun the
        // full operation, including authorization and credential replay lookup.
        storage.invalidate();
        if (attempt < 4) {
          await delay(25 * 2 ** attempt * (1 + Math.random()));
          continue;
        }
        return jsonResponse({ error: "Preview configuration is busy; retry submission" }, 503, {
          ...NO_STORE,
          "Retry-After": "1"
        });
      }
      if (error instanceof PreviewEnvironmentError) {
        return jsonResponse({ error: error.message }, error.status, NO_STORE);
      }
      eventObservability(event)?.logger.error("Preview deployment API failed: {msg}", {
        msg: error instanceof Error ? error.message : String(error)
      });
      return jsonResponse({ error: "Preview operation failed" }, 500, NO_STORE);
    }
  }
}

async function readObject(event: BetterPortalEvent): Promise<Record<string, unknown>> {
  const body = await readBoundedJsonBody(event.req, 1024 * 1024);
  if (body instanceof Response) throw new PreviewEnvironmentError(
    body.status === 413 ? "Preview request body too large" : "Invalid preview request body",
    body.status === 413 ? 413 : 400
  );
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new PreviewEnvironmentError("A JSON object request body is required");
  }
  return body as Record<string, unknown>;
}

function parseServices(value: unknown): Array<{ serviceId: string; url: string }> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new PreviewEnvironmentError("services must be an object keyed by service plugin ID");
  }
  return Object.entries(value as Record<string, unknown>).map(([serviceId, url]) => {
    if (typeof url !== "string") throw new PreviewEnvironmentError(`Service URL for ${serviceId} must be a string`);
    return { serviceId, url };
  });
}

function parseExpiry(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "never") return null;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new PreviewEnvironmentError("expiresInDays must be an integer or null");
  }
  return value;
}
