import type { PoolClient } from "pg";
import type { BetterPortalConfig } from "@betterportal/framework";
import type { PostgresStorage } from "./postgres.js";
import { assembleConfig, type ConfigEntity } from "./entities.js";

type SyncDatabase = Pick<PostgresStorage["database"], "scope" | "entities" | "appData" | "activity">;

// A caller can be the shell or auth provider of any app in the platform.
export async function readSyncAudience(client: PoolClient, db: SyncDatabase, serviceId: string, tenantId?: string) {
  const { rows: [audience] } = await client.query<{
    isShellCaller: boolean;
    isAuthCaller: boolean;
    managementShell: boolean;
    tenantIds: string[];
  }>(`
    with caller_ids as (
      select $2::text as id
      union all
      select entity_id from ${db.entities} where scope_id=$1 and kind='sharedServiceActivations'
        and value->>'enabled'='true' and value->>'sharedServiceId'=$2
    ), shell_apps as (
      select entity_id, value->>'tenantId' as tenant_id from ${db.entities} where scope_id=$1 and kind='apps'
        and value#>>'{shell,serviceId}' in (select id from caller_ids)
    ), platform_service as (
      select entity_id, value->>'serviceId' as plugin_id from ${db.entities}
        where scope_id=$1 and kind='platformServices' and value->>'enabled'='true'
        and (entity_id=$2 or value->>'serviceId'=$2) order by ordinal limit 1
    )
    select exists(select from shell_apps) as "isShellCaller",
      exists(select from ${db.entities} where scope_id=$1 and kind='apps'
        and value#>>'{auth,serviceId}' in (select id from caller_ids)) as "isAuthCaller",
      exists(select from ${db.entities} settings join shell_apps app
        on app.entity_id=settings.value->>'managementAppId' and app.tenant_id=settings.value->>'adminTenantId'
        where settings.scope_id=$1 and settings.kind='settings' and settings.entity_id='platform'
          and ($3::text is null or app.tenant_id=$3)) as "managementShell",
      array(${tenantId === undefined ? `
        select entity_id from ${db.entities} tenant where scope_id=$1 and kind='tenants'
          and value->>'active'='true' and (
            entity_id in (select tenant_id from shell_apps)
            or entity_id in (select value->>'tenantId' from ${db.entities}
              where scope_id=$1 and kind='sharedServiceActivations' and value->>'enabled'='true'
                and value->>'sharedServiceId'=$2)
            or exists(select from platform_service service where
              tenant.value->'activatedPlatformServices' ?| array[service.entity_id, service.plugin_id])
          )
      ` : "select $3::text"}) as "tenantIds"`, [db.scope, serviceId, tenantId ?? null]);
  return audience;
}

type SyncAudience = Awaited<ReturnType<typeof readSyncAudience>>;

/**
 * Read the candidate audience and its dependencies. The shared projection
 * applies visibility rules after hydration. Management origins and M2M
 * membership also use app settings from outside that audience.
 */
export async function readSyncConfig(
  client: PoolClient,
  db: SyncDatabase,
  serviceId: string,
  { tenantIds, isShellCaller, managementShell }: SyncAudience,
  tenantId: string | undefined,
  parse: (value: unknown) => BetterPortalConfig
): Promise<BetterPortalConfig> {
  const { rows: records } = await client.query<ConfigEntity>(`
    with settings as (
      select value from ${db.entities} where scope_id=$1 and kind='settings' and entity_id='platform'
    ), caller_activations as (
      select entity_id, value from ${db.entities} where scope_id=$1 and kind='sharedServiceActivations'
        and value->>'sharedServiceId'=$2 and value->>'enabled'='true'
    ), bindings as (
      select entity_id, value from ${db.entities} where scope_id=$1 and kind='bindings' and value->>'enabled'='true'
        and (value->>'sourceServiceId'=$2 or value->>'targetServiceId'=$2 or
          (exists(select from ${db.entities} where scope_id=$1 and kind='sharedServiceCatalog' and entity_id=$2)
            and (value->>'sourceServiceId' in (select entity_id from caller_activations)
              or value->>'targetServiceId' in (select entity_id from caller_activations))))
    ), apps as (
      select entity_id, value from ${db.entities} where scope_id=$1 and kind='apps'
        and (value->>'tenantId'=any($3::text[]) or value->>'tenantId'=(select value->>'adminTenantId' from settings)
          or entity_id in (select value->>'appId' from bindings)
          or ($4::boolean and value#>>'{auth,serviceId}' is not null))
    ), service_ids as (
      select $2::text as id
      union select value->>'sourceServiceId' from bindings
      union select value->>'targetServiceId' from bindings
      union select value#>>'{shell,serviceId}' from apps
      union select value#>>'{auth,serviceId}' from apps
    ), activations as (
      select entity_id, value from ${db.entities} where scope_id=$1 and kind='sharedServiceActivations'
        and (value->>'tenantId'=any($3::text[]) or value->>'tenantId'=(select value->>'adminTenantId' from settings)
          or entity_id in (select id from service_ids) or entity_id in (select entity_id from caller_activations))
    ), tenant_services as (
      select service.entity_id, service.value from ${db.entities} service where service.scope_id=$1 and service.kind='tenantServices'
        and (service.value->>'tenantId'=any($3::text[]) or service.value->>'tenantId'=(select value->>'adminTenantId' from settings)
          or service.entity_id in (select id from service_ids)
          or ($4::boolean and exists(select from apps where apps.value->>'tenantId'=service.value->>'tenantId'
            and apps.value#>>'{auth,serviceId}'=service.value->>'serviceId')))
    ), tenants as (
      select entity_id, value from ${db.entities} where scope_id=$1 and kind='tenants'
        and (entity_id=any($3::text[]) or entity_id=(select value->>'adminTenantId' from settings)
          or entity_id in (select value->>'tenantId' from tenant_services)
          or entity_id in (select value->>'tenantId' from bindings)
          or entity_id in (select value->>'tenantId' from caller_activations)
          or ($4::boolean and entity_id in (select value->>'tenantId' from apps)))
    ), previews as (
      select entity_id, value from ${db.entities} where scope_id=$1 and kind='previewEnvironmentDeployments'
        and (value->>'appId' in (select entity_id from apps where value->>'tenantId'=any($3::text[]))
          or (value->>'tenantId'=any($3::text[])
            and value->'services' @> jsonb_build_array(jsonb_build_object('instanceId',$2::text))))
    )
    select kind, entity_id as id, value from ${db.entities} where scope_id=$1 and (
      (kind='settings' and entity_id='platform')
      or (kind='apps' and entity_id in (select entity_id from apps))
      or (kind='webhookTargets' and value->>'tenantId'=any($3::text[]) and
          (value->>'serviceId'=$2 or value->>'serviceId' in (select entity_id from caller_activations)))
      or (kind='tenants' and entity_id in (select entity_id from tenants))
      or (kind='tenantServices' and entity_id in (select entity_id from tenant_services))
      or (kind='platformServices' and (entity_id in (select id from service_ids) or value->>'serviceId'=$2
        or entity_id in (select jsonb_array_elements_text(value->'activatedPlatformServices') from tenants)))
      or (kind='sharedServiceActivations' and entity_id in (select entity_id from activations))
      or (kind='sharedServiceCatalog' and (entity_id in (select id from service_ids)
        or entity_id in (select value->>'sharedServiceId' from activations)))
      or (kind in ('previewEnvironmentDeployments','previewConfigs') and entity_id in (select entity_id from previews))
      or (kind='previewEnvironmentGroups' and entity_id in (select value->>'groupId' from previews))
      or (kind='bindings' and entity_id in (select entity_id from bindings))
      or (kind='grants' and value->>'enabled'='true' and value->>'bindingId' in (select entity_id from bindings))
    ) order by ordinal`, [db.scope, serviceId, tenantIds, managementShell]);

  const settings = records.find(row => row.kind === "settings");
  if (!settings) throw new Error(`Config scope ${db.scope} was not initialized`);
  const projectedTenants = new Set(tenantIds);
  const apps = records.filter(row => row.kind === "apps").map(row => row.value);
  const callerShellIds = new Set([serviceId]);
  if (isShellCaller && !tenantId) {
    for (const row of records) {
      if (row.kind === "sharedServiceActivations" && row.value.enabled && row.value.sharedServiceId === serviceId) {
        callerShellIds.add(row.id);
      }
    }
  }
  const projectedApps = apps.filter(app => app.id === settings.value.managementAppId
    || (projectedTenants.has(app.tenantId) && (!isShellCaller || callerShellIds.has(app.shell?.serviceId))));
  const data = await db.appData.readChildren(client, projectedApps.map(app => app.id));
  db.appData.hydrate(projectedApps, data);

  const previewIds = new Set(records.filter(row => row.kind === "previewConfigs").map(row => row.id));
  const previews = records.filter(row => row.kind === "previewEnvironmentDeployments");
  for (const preview of previews) {
    if (!previewIds.has(preview.id)) throw new Error(`Persisted preview ${preview.id} is missing its effective configuration`);
  }
  const previewAppIds = new Set(previews.map(row => row.value.appId));
  const routeManifestIds = new Set(data.routes.filter(route => previewAppIds.has(route.app_id)).map(route => route.service_id));
  const shellIds = new Set(projectedApps.flatMap(app => app.shell ? [app.shell.serviceId as string] : []));
  const shellManifestIds = new Set(shellIds);
  const sharedById = new Map(records.filter(row => row.kind === "sharedServiceCatalog").map(row => [row.id, row.value]));
  for (const row of records) {
    if (shellIds.has(row.id) && (row.kind === "tenantServices" || row.kind === "platformServices") && row.value.serviceId) {
      shellManifestIds.add(row.value.serviceId);
    }
    if (shellIds.has(row.id) && row.kind === "sharedServiceActivations" && row.value.enabled) {
      const shared = sharedById.get(row.value.sharedServiceId);
      if (!shared?.enabled) continue;
      shellManifestIds.add(row.value.sharedServiceId);
      if (shared.serviceId) shellManifestIds.add(shared.serviceId);
    }
  }
  if (shellManifestIds.size || routeManifestIds.size) {
    // Shell resolution uses the first matching alias in persisted order.
    // Preview role expansion additionally needs operation permissions.
    const { rows } = await client.query<ConfigEntity>(`select kind, entity_id as id,
      case when entity_id=any($3::text[]) then value else jsonb_strip_nulls(jsonb_build_object(
        'serviceId',entity_id,'manifestVersion',value->'manifestVersion','fetchedAt',value->'fetchedAt','shell',value->'shell')) end as value
      from ${db.entities} where scope_id=$1 and kind='manifestCache' and entity_id=any($2::text[]) order by ordinal`,
    [db.scope, [...shellManifestIds, ...routeManifestIds], [...routeManifestIds]]);
    records.push(...rows);
  }

  const config = parse(assembleConfig(records));
  await addSyncActivity(client, db, config, [...projectedTenants, settings.value.adminTenantId]);
  return config;
}

async function addSyncActivity(client: PoolClient, db: SyncDatabase, config: BetterPortalConfig, tenantIds: string[]) {
  const selected = new Set(tenantIds);
  const services = config.tenants.filter(tenant => selected.has(tenant.id)).flatMap(tenant => tenant.services);
  if (!services.length) return;
  const { rows } = await client.query<{ service_id: string; last_seen_at: Date | null; last_sync_at: Date | null }>(
    `select service_id, last_seen_at, last_sync_at from ${db.activity}
      where scope_id=$1 and service_id=any($2::text[])`, [db.scope, services.map(service => service.id)]
  );
  const activity = new Map(rows.map(row => [row.service_id, row]));
  for (const service of services) {
    const row = activity.get(service.id);
    if (row?.last_seen_at) service.lastSeenAt = row.last_seen_at.toISOString();
    if (row?.last_sync_at) service.lastSyncAt = row.last_sync_at.toISOString();
  }
}
