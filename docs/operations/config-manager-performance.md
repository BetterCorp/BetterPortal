# Config Manager endpoint performance

The working budget is 500 ms on the server and one second total. Measurements below are local PostgreSQL measurements. Production latency requires verification after deployment with the deployed database and workload.

## Shared request work

Raw management authorization now reads app settings and registrations with only the selected app's roles and grants in a repeatable-read transaction. It resolves the current auth provider keys before token verification. Routes, menus, unrelated grants, manifests and preview configuration bodies are excluded from this read.

Read handlers use read-only storage snapshots when a complete export or compatibility model is required. Discovery, service lists, installation preflights, bootstrap detection and connection catalogs use collection or selected-app readers. Preview GET reads the group and selected deployment directly and retains authenticated expiry cleanup when required.

Fragment settings and theme self-mutations use app transactions. Dependency locks and reference inserts in compatibility writes are batched while retaining their lock order, revision checks, validation, atomic commit and outbox notification.

Sync POST loads operational app collections for the service's available apps and preview apps needed by the existing preview reconciliation callback. Unrelated ordinary app routes, roles, grants and menus are excluded. Manifest bodies are limited to these apps' available and mounted services, including concrete and legacy aliases. SQL writes still use the compatibility transaction for cross-entity validation. Per-service scheduling on the PostgreSQL path permits another tenant to bootstrap while a service submission waits on a lock. File storage retains the shared metadata queue.

## Local verification

A PostgreSQL fixture contains 32 tenants, 64 apps and 3,004 routes. Over five samples, the median full snapshot read was 77.5 ms, management authorization 7.7 ms and service metadata read 10.0 ms. The complete cold sync handler took 233.1 ms, including authentication, reconciliation, persistence and projection. The median unchanged submission took 26.0 ms.

These measurements exclude network transit and use a minimal submitted manifest. Large manifests, more previews, lock contention and remote webhook targets need separate production measurements. The sync timeout continues to bound recoverable failures and does not establish successful-request performance.

## Endpoint inventory

The table covers explicit registrations in the Config Manager modules. Framework-generated page and mutation routes are listed separately below. Helper-based editors share the same scoped readers and app transaction paths.

| Method | Registered path or expression | Module | Data path |
| --- | --- | --- | --- |
| GET | "/.well-known/bp/management" | adminApi.ts | Collection read |
| GET | "/.well-known/bp/automation/catalog" | adminApi.ts | Collection read |
| GET | "/.well-known/bp/automation/llms-api.txt" | adminApi.ts | Collection read |
| GET | "/.well-known/bp/manage/current" | adminApi.ts | Selected app read |
| GET | "/.well-known/bp/manage/services" | adminApi.ts | Selected app read |
| POST | "/.well-known/bp/manage/services/activate" | adminApi.ts | Compatibility snapshot, shared write batching applies |
| GET | "/.well-known/bp/manage/routes" | adminApi.ts | Selected app read |
| POST | "/.well-known/bp/manage/routes" | adminApi.ts | App transaction or file fallback |
| GET | "/.well-known/bp/manage/fragments" | adminApi.ts | Selected app read |
| GET | "/.well-known/bp/manage/theme" | adminApi.ts | Selected app read |
| POST | "/.well-known/bp/manage/theme" | adminApi.ts | App transaction or file fallback |
| GET | `${API_BASE}/platform-services` | adminApi.ts | Collection read |
| POST | `${API_BASE}/platform-services` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| POST | `${API_BASE}/shared-services` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| PUT | `${API_BASE}/shared-services/:sharedServiceId` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| DELETE | `${API_BASE}/shared-services/:sharedServiceId` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| POST | `${API_BASE}/shared-services/:sharedServiceId/activations` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| DELETE | `${API_BASE}/shared-services/:sharedServiceId/activations` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| POST | `${API_BASE}/shared-services/:sharedServiceId/activations/purge` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| GET | `${API_BASE}/tenants/:tenantId/services` | adminApi.ts | Collection read |
| POST | `${API_BASE}/tenants/:tenantId/services` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| DELETE | `${API_BASE}/tenants/:tenantId/services/:serviceId` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| POST | `${API_BASE}/tenants/:tenantId/services/:serviceId/purge` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| GET | `${API_BASE}/tenants/:tenantId/services/:serviceId/migrate-to-shared/preview` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| POST | `${API_BASE}/tenants/:tenantId/services/:serviceId/migrate-to-shared` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| POST | `${API_BASE}/tenants/:tenantId/activate/:platformServiceId` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| DELETE | `${API_BASE}/tenants/:tenantId/activate/:platformServiceId` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| POST | `${API_BASE}/apps/:id/theme-config/bootstrap1` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| GET | `${API_BASE}/apps/:appId/auth/roles` | adminApi.ts | Selected app read |
| PUT | `${API_BASE}/apps/:appId/auth/roles/sync` | adminApi.ts | App transaction or file fallback |
| PUT | `${API_BASE}/services/self-mutation` | adminApi.ts | App transaction or file fallback |
| POST | `${API_BASE}/apps/:appId/auth/roles` | adminApi.ts | App transaction or file fallback |
| PUT | `${API_BASE}/apps/:appId/auth/roles/:roleId` | adminApi.ts | App transaction or file fallback |
| DELETE | `${API_BASE}/apps/:appId/auth/roles/:roleId` | adminApi.ts | App transaction or file fallback |
| GET | `${API_BASE}/apps/:appId/m2m/connections` | adminApi.ts | Selected app connection read |
| POST | `${API_BASE}/apps/:appId/m2m/connections` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| DELETE | `${API_BASE}/apps/:appId/m2m/connections/:bindingId` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| GET | `${API_BASE}/apps/:appId/routes` | adminApi.ts | Selected app read |
| POST | `${API_BASE}/apps/:appId/routes` | adminApi.ts | App transaction or file fallback |
| PUT | `${API_BASE}/apps/:appId/routes/:routeId` | adminApi.ts | App transaction or file fallback |
| DELETE | `${API_BASE}/apps/:appId/routes/:routeId` | adminApi.ts | App transaction or file fallback |
| GET | `${API_BASE}/apps/:appId/menu` | adminApi.ts | Selected app read |
| PUT | `${API_BASE}/apps/:appId/menu` | adminApi.ts | App transaction or file fallback |
| GET | `${API_BASE}/config` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| POST | `${API_BASE}/wizard/verify` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| POST | `${API_BASE}/wizard/register` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| POST | `${API_BASE}/wizard/cleanup-provisional-service` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| GET | `${API_BASE}/wizard/step1` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| GET | `${API_BASE}/configure` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| POST | `${API_BASE}/config-ticket` | adminApi.ts | Compatibility snapshot, shared write batching applies |
| POST | `${API_BASE}/configure-save` | adminApi.ts | Delegated handler or no platform snapshot |
| GET | "/.well-known/bp/bootstrap" | bootstrapEndpoint.ts | Collection read |
| POST | "/.well-known/bp/bootstrap/commit" | bootstrapEndpoint.ts | Compatibility snapshot, shared write batching applies |
| GET | API_BASE | fragmentsEditor.ts | Delegated handler or no platform snapshot |
| POST | `${API_BASE}/set-mode` | fragmentsEditor.ts | Delegated handler or no platform snapshot |
| POST | `${API_BASE}/set-override` | fragmentsEditor.ts | Delegated handler or no platform snapshot |
| POST | `${API_BASE}/add` | fragmentsEditor.ts | Delegated handler or no platform snapshot |
| POST | `${API_BASE}/remove` | fragmentsEditor.ts | Delegated handler or no platform snapshot |
| POST | `${API_BASE}/move-up` | fragmentsEditor.ts | Delegated handler or no platform snapshot |
| POST | `${API_BASE}/move-down` | fragmentsEditor.ts | Delegated handler or no platform snapshot |
| POST | `${API_BASE}/menu-editor/${path}` | menuEditor.ts | App transaction or file fallback |
| GET | `${API_BASE}/menu-editor` | menuEditor.ts | Delegated handler or no platform snapshot |
| GET | `${API_BASE}/menu-editor/item` | menuEditor.ts | Delegated handler or no platform snapshot |
| GET | `${API_BASE}/menu-editor/views` | menuEditor.ts | Delegated handler or no platform snapshot |
| GET | `${API_BASE}/menu-editor/default-target` | menuEditor.ts | Delegated handler or no platform snapshot |
| GET | route | previewApi.ts | Indexed deployment preflight, authenticated expiry-cleanup fallback |
| POST | route | previewApi.ts | Compatibility snapshot, shared write batching applies |
| DELETE | route | previewApi.ts | Compatibility snapshot, shared write batching applies |
| POST | "/.well-known/bp/admin/services/begin-hostname-change" | setupTokens.ts | Delegated handler or no platform snapshot |
| POST | "/.well-known/bp/services/confirm-hostname-change" | setupTokens.ts | Compatibility snapshot, shared write batching applies |
| POST | "/.well-known/bp/admin/services/begin-install" | setupTokens.ts | Delegated handler or no platform snapshot |
| POST | "/.well-known/bp/services/redeem" | setupTokens.ts | Compatibility snapshot, shared write batching applies |
| GET | SYNC_PATH | syncApi.ts | Scoped projection / metadata transaction |
| GET | `${SYNC_PATH}/poll` | syncApi.ts | Scoped projection / metadata transaction |
| POST | `${SYNC_PATH}/poll` | syncApi.ts | Compatibility snapshot, shared write batching applies |
| GET | `${API_BASE}/admin/webhooks/events` | webhooks.ts | Read-only snapshot |
| GET | `${API_BASE}/admin/webhooks/targets` | webhooks.ts | Read-only snapshot |
| POST | `${API_BASE}/admin/webhooks/targets` | webhooks.ts | Compatibility snapshot, shared write batching applies |
| PATCH | `${API_BASE}/admin/webhooks/targets/:targetId` | webhooks.ts | Compatibility snapshot, shared write batching applies |
| DELETE | `${API_BASE}/admin/webhooks/targets/:targetId` | webhooks.ts | Compatibility snapshot, shared write batching applies |
| GET | `${API_BASE}/admin/webhooks/settings` | webhooks.ts | Read-only snapshot |
| PATCH | `${API_BASE}/admin/webhooks/settings` | webhooks.ts | Compatibility snapshot, shared write batching applies |
| POST | `${API_BASE}/admin/webhooks/targets/:targetId/ticket` | webhooks.ts | Read-only snapshot |
| GET | `${API_BASE}/manage/webhooks/events` | webhooks.ts | Read-only snapshot |
| GET | `${API_BASE}/manage/webhooks/targets` | webhooks.ts | Read-only snapshot |
| POST | `${API_BASE}/manage/webhooks/targets` | webhooks.ts | Compatibility snapshot, shared write batching applies |
| PATCH | `${API_BASE}/manage/webhooks/targets/:targetId` | webhooks.ts | Compatibility snapshot, shared write batching applies |
| DELETE | `${API_BASE}/manage/webhooks/targets/:targetId` | webhooks.ts | Compatibility snapshot, shared write batching applies |


## Framework and delegated handlers

- The tenant/app page uses the existing directory and route-summary readers. Tenant creation, deletion and app topology changes use validated compatibility writes.
- Route, menu and permission pages use selected-app readers. Route, menu and permission CRUD use app transactions.
- Fragment reads and mutations use selected-app reads and the app settings transaction.
- The preview page and its schema/debug controls hydrate source and preview app collections, excluding unrelated ordinary app collections. Preview provisioning, refresh, expiry and deletion retain the cross-entity write transaction and credential replay behavior.
- Setup redemption, hostname confirmation and bootstrap commit retain the durable action lease and compatibility transaction. Token-mint preflights use registration collections.
- Config tickets and service configuration proxy requests retain their credential checks and existing service access behavior.
- Webhook delivery, diagnostics and tests run on the publisher. Config Manager stores registrations and issues short-lived diagnostic tickets.
- Health, manifest, schemas, resources, JWKS and framework authentication discovery retain their direct handlers. SSE connection lifetime is measured separately from the time needed to deliver the first configuration.

## Remaining scale-sensitive operations

The compatibility transaction still reads the full platform during cross-entity saves. Preview provisioning and topology changes can exceed the server budget as the platform grows. Metadata snapshots still read entity records and all preview app collections for the existing cross-preview callback. Large exports and inventory responses scale with their output size. These paths benefit from the shared batching and copy reduction in this change, and require production measurements before claiming the latency budget across the entire service.

## Production rollout observation

During the 11.0.20 rollout on 2026-11-30, sampled startup sync summaries took about 1.3–1.7 seconds. Metadata loading accounted for about 0.9–1.1 seconds in these samples. The 11.0.21 follow-up excludes unrelated manifest bodies from metadata snapshots and retries app row conflicts. Successful deployment alone does not establish the latency target; post-upgrade production measurements remain necessary.
