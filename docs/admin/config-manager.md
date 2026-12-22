# Config Manager

The config manager is the admin service for BetterPortal.

It edits the platform configuration and provides admin views for tenants, apps, services, routes, menus, fragments, and preview.

Config-manager has two surfaces:

- Platform admin views and `/.well-known/bp/admin/*` APIs for operators.
- User/app management discovery and `/.well-known/bp/manage/*` APIs for tenant/app tasks.

AI agents and automation tools must not use platform admin for user-owned tenant/app tasks. They should discover the management app and manage endpoints from the theme `/.well-known/bp/ai.json` or config-manager `/.well-known/bp/management`.

## What it manages

- tenant records
- tenant service registrations
- shared service catalog entries and tenant/app activations
- app hostnames
- app routes
- shell menu
- fragments
- theme config

## Local URL

The service runs on:

```text
http://localhost:3300
```

It is mounted into the default app under `/settings`.

## Route designer

The route designer maps app URLs to service views.

Use it when adding a service page to the portal without editing YAML by hand.

The user-facing settings route is `settings.index`. It exposes current tenant/app IDs, shared service activation, and links to management endpoints. Raw UUIDv7 IDs are intentionally visible for API, automation, and AI workflows.

## AI and automation discovery

Themes expose:

- `GET /.well-known/bp/ai.json`
- `GET /.well-known/bp/public`
- `GET /llms.txt`
- `GET /llms-api.txt`
- `GET /llms-dev.txt`
- `GET /llms-ui.txt`

Config-manager exposes:

- `GET /.well-known/bp/management`
- `GET /.well-known/bp/automation/catalog?tenantUrl=...`
- `GET /.well-known/bp/automation/llms-api.txt?tenantUrl=...`
- `GET /.well-known/bp/manage/current`
- `GET /.well-known/bp/manage/services`
- `POST /.well-known/bp/manage/services/activate`
- `GET|POST /.well-known/bp/manage/routes`
- `GET /.well-known/bp/manage/fragments`
- `GET|POST /.well-known/bp/manage/theme`
- `GET|POST /.well-known/bp/manage/webhooks/targets`
- `GET /.well-known/bp/manage/webhooks/events`

The automation catalog is built from cached service manifests pushed by services during sync/poll. Config-manager must not fetch service manifests server-side because it cannot assume network reachability to services.

The text API guide and JSON catalog are two representations of the same app-scoped cached metadata. The guide expands actions, permissions, schemas, and demo scenarios for an LLM or human; the catalog remains the stable input for automation clients. Both continue to require normal route authentication when a discovered action is called.

## Webhooks

Open the Webhooks panel in Services as a global administrator. Choose a tenant or app, select a declared event and supply an explicit list of permitted fields through the service grants. An empty grant list permits only unguarded data and cannot subscribe to an event with required grants. You can disable or delete user targets. Only the owner can change a user target's destination.

The administrator API under `/.well-known/bp/admin/webhooks` supports `GET /events`, `GET|POST /targets`, `PATCH|DELETE /targets/{id}` and `GET|PATCH /settings`. Supply `tenantId` and `enabled` for the tenant switch. Include `appId` to change the user switch in an app. Both default to enabled. Disabling a switch retains the affected targets and changes their revisions. Re-enabling a switch never resumes them automatically.

The admin browser asks for a short-lived target ticket and fetches status and history directly from the service. Test requests follow the same path with a separate action. The service sends a signed test payload. Config Manager stores registration details, including the signing secret. It receives no event bodies or delivery logs.

See [user subscriptions and field grants](../automation-integrations.md#webhooks) and [upgrade guidance](../operations/deployment.md#webhook-storage-and-upgrades).

## Services

Tenant services are direct bindings under one tenant. Shared services are platform-managed providers activated into tenants/apps. App references point at the activation id, not the shared catalog id.

Adding tenant services and shared services is URL-first and browser-mediated. New services wait for pairing without a control-plane URL or API key. Optionally pin `betterportal.controlPlaneUrl` through BSB configuration before pairing. The browser loads `/.well-known/bp/manifest` and `/.well-known/bp/schema.json` from the service, posts metadata to config-manager, asks config-manager for a setup token with `begin-install`, then calls the service `/.well-known/bp/install` directly. The first successful pairing persists control-plane trust and credentials; later requests for a different control plane are rejected before fetching signing keys. Config-manager must not fetch manifests/schema server-side, and rendered UI must not use the control-plane issuer as a browser form/action URL.

Scoped sync includes shared service activations as entries in `tenant.services` with public metadata only: activation `id`, `serviceId`, `hostname`/`baseUrl`, title, description, capabilities/tags, logo/category, deployment mode, and `source: "shared"`. Secrets stay out of scoped sync.

The Services view can convert a tenant service to a shared service. Conversion creates or reuses the shared catalog entry, creates a shared activation, rewrites routes, fragments, shell, auth, slots, and role grants from the old tenant service id to the activation id, then removes the tenant service only when no references remain.

Service configuration is independent from service usage. A tenant service or shared activation can be configured for the tenant before any app routes, shell, fragments, or auth bindings use it. The config editor opens on tenant defaults first; app scope is an explicit override layer where unchecked fields fall back to the tenant value.

Config Manager itself remains a direct tenant service during bootstrap because it is the control plane. The default auth service and Bootstrap1 theme are bootstrapped as shared services.

## Service connections

The Services view includes an app selector and an app-scoped Service Connections panel. It derives pending requests from each available source service's cached `m2mRequests` and matches them to available providers' cached `apiContracts` by contract id, exact requested version, mode, methods, capabilities, and permissions.

- `pending` has one compatible provider and can be approved directly.
- `choice` has multiple compatible providers; the administrator must choose a concrete service instance and view.
- `unavailable` has no compatible provider.
- `connected` has one valid binding and active grant.
- `stale` preserves a stored binding whose request, provider contract, mode, or grant no longer matches current manifests.

Approval creates one UUIDv7 app-scoped binding and one least-privilege grant. It never groups providers by display title; duplicate titles are distinguished by plugin id and service-instance UUID. Revocation removes the binding and its grants. If the source requests the dependency again, it appears as pending and a later approval creates fresh IDs rather than restoring the revoked record.

The admin API is `GET|POST /.well-known/bp/admin/apps/{appId}/m2m/connections` and `DELETE /.well-known/bp/admin/apps/{appId}/m2m/connections/{bindingId}`. Manifest sync and service identity provisioning never auto-approve a connection.

Preview Environments exposes **Connections** on each deployment. The drawer reads
that deployment's concrete app and reuses Service Registry's approval model through
native PVE-scoped actions. Reading requires both preview and service read permissions;
approving or revoking also requires preview update and service create/delete permission.
The ordinary admin API continues to reject preview resources. Config Manager's owner
sync mounts these controls only in its configured management app while Preview
Environments is enabled, preserves explicit manual disables, and derives no role
grants from the drawer. Preview manifest sync no longer auto-approves M2M requests;
existing approved connections are retained. It does not add preview tenants to the
ordinary tenant/app selectors, edit the source app, or approve connections on read.
New or recreated previews need explicit approval for their own installed service
instances. Missing deployments show an unavailable panel rather than selecting a
different app.

## Set up an Embedded website

Open **Tenants & Apps** and save the Embedded shell on the app that owns the website hostname. Once the service has synced, click **Setup wizard** next to Edit. The sidebar loads the saved app settings on demand. You need permission to read Tenants & Apps.

1. Choose a registered website hostname. Follow the Route Designer, Services and Permissions links to resolve any setup warnings. Leave the website's DNS unchanged.
2. Select **Current page** for a website template. BetterPortal follows the browser path and full query string. For a smaller item, select **Component** or **Fragment** and enter its published name. Pick another mounted view only when the item belongs to that view. Fill in required parameters with public values.
3. Choose **Appearance**. The default uses the saved BetterPortal preference or configured mode. **Follow website** tracks the nearest `data-bs-theme` or `data-theme`. **System** tracks the device. **Light** and **Dark** fix the appearance on this site.
4. Use **Copy header** to install the script once. Enable **Preload website settings** to start cross-origin discovery earlier on pages with a primary view. Put the container where the page should appear. Use **Copy container** for additional items. The main view needs no app ID or path. Check the listed script, style and connection origins against the website's content security policy.
5. Open the registered website link from **Verify setup**. Test a direct visit and reload, a query change, Back and Forward, and sign-in for protected pages. The link opens your site in another tab. The wizard cannot confirm the website has installed the snippet.

The saved shell must use the `bootstrap5` renderer and advertise the exact capability `theme.setup.embedded.v1` in its synced manifest. Bootstrap1, Bootstrap2, unknown versions and inactive or missing bindings have no setup button. A shared activation must apply to the selected tenant and app. After changing the shell, save and wait for sync before checking the app card again.

## Roles and permissions

Role ids are explicit and should match the values emitted by the selected auth provider. For Authress, configure the Authress role claim so it contains BP role ids such as `admin`, `finance.viewer`, or `tenant-manager`; BP does not map Authress display names to BP role ids.

When the selected auth service advertises both role authorities, Tenants & Apps exposes a Role management selector. Provider management remains the default: Config Manager renders the provider's sync fragment, disables local role editing, and mirrors provider role ids into `app.auth.roles`. BetterPortal management enables the normal Permission Manager editor and reconciles its role definitions and BP grants up to the provider. Provider roles that do not yet exist in BP are imported with no BP grants before reconciliation.

Tenants & Apps also owns post-auth navigation. After selecting an auth provider, administrators may select an after-sign-in and after-sign-out target as a service + view pair. Config Manager stores these under `app.auth.redirects`; they are not provider addon fields. The selector includes only enabled GET page views with one unique app path. If a later manifest sync makes a selected view unavailable, Config Manager preserves and labels the stale target for repair; runtime navigation falls back to `app.defaultRoute`. Blank targets also use `app.defaultRoute`.

Tenants & Apps also owns app-wide robots and sitemap policy. Visibility defaults to `auto`; an inaccessible service is omitted and its mounted paths are disallowed by default; successful service data defaults to a 24-hour cache; canonical origin defaults to the configured hostname matched by the request. A private app emits a root disallow and an empty sitemap.

The Route Designer understands service `pathVariants` and `:param` segments. Every service parameter must either appear with the same name in the app mount path or have a validated fixed value. Unresolved parameters block saving in both the UI and admin API. Fixed mappings are stored in `route.fixedParams`; a non-primary optional path is stored in `route.servicePathVariant`. Config Manager migrates legacy `{param}` route paths to `:param` once and rejects brace syntax on new writes.

For WorkOS-backed apps, BP permissions sync to short WorkOS permission slugs as `bp_<shortId>_<permission>`; the WorkOS service stores the tenant/service/view mapping in its `workosStatePath` JSON file. WorkOS permission webhook events are intentionally ignored to avoid sync loops. Role webhook events follow the app's selected role authority: WorkOS -> BP in provider mode and BP -> WorkOS in BetterPortal mode.

The normal role API rejects reserved ids, including `root` and `*`. The reserved `*` role is maintained only on the configured management tenant/app as the platform-root wildcard. It grants every route permission only when the request is for `configManagement.adminTenantId` and `configManagement.managementAppId`; outside that exact scope, it is logged as misuse and does not grant access.

Default-auth first-admin setup writes `appRoles[managementAppId] = ["*"]` for the local user. Authress, WorkOS, and other external providers must assign a provider role whose emitted role claim is exactly `*`; config-manager does not manage external-provider user membership.

## Menu editor

The menu editor controls the BP shell navigation.

Prefer shell menu entries over building persistent inner menus inside services.

Menus should link only to app page routes backed by service page renderers. API, raw, dependency, and fragment-only routes can exist in app route allowlists, but they should not be generated or selected as menu entries.

Operation dependencies are explicit `(service, operationId, method)` references. Config Manager resolves a cross-service dependency through the dependency's canonical plugin id and requires exactly one available app service instance. Required API operations are mounted automatically; an administrator may explicitly pin one on or off, otherwise its effective enabled state follows all enabled parents. Fragment selection is tied to the exact enabled operation mount, not only its service path. Fragment-only operations remain visible to permissions even though they cannot be page or menu routes.

Role grants stored by an administrator remain explicit. At scoped-config delivery, Config Manager derives the least additional grants required by the exact transitive operation dependencies of those explicit grants. The permission editor lists these derived grants separately with the operation that requires them; they are read-only and are never written back as explicit grants. The Route Designer warns when a mounted operation dependency cannot resolve to exactly one active service operation.

## Theme fragment editor

The fragment editor is driven by the selected shell's cached manifest. With no shell there are no shell fragment controls. A `shell/_name.tsx` definition is one replaceable fragment; `shell/_name/index.tsx` is an ordered fragment block. Settings are stored under the shell service-instance UUID, so switching shells switches both the available definitions and their saved choices.

An unset value uses the theme default. `none` is the explicit empty value. Service fragments are selected from synced manifest metadata and the app route allowlist; the editor never fetches service or theme manifests from the browser.

Legacy `app.fragments` and `app.slots` values remain read-only fallbacks until an administrator saves an explicit setting for that theme fragment. New edits write only `app.shellFragments`.

## Preview deployment concurrency

Preview deployments share the platform configuration with other previews and service updates. If another writer changes its revision, the preview API discards the stale snapshot, reloads configuration, and reapplies the operation. It makes at most five attempts with a short randomized backoff, rechecking authorization and existing credential replay on each attempt.

POST request bodies are read once. Identical requests replay committed credentials for 15 minutes, including when another replica wins a concurrent request. The same conflict recovery covers DELETE and expired-preview cleanup during GET.

If all attempts conflict, the API returns `503` with `Retry-After: 1` and `Cache-Control: no-store`. Deployment automation should retry the same request after that delay. Validation and authorization failures retain their normal status codes; unrelated server errors still return `500`.
