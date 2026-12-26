# Deployment

BetterPortal deploys as multiple independently running services.

At minimum, a deployment needs a shell service and at least one business service. Admin and auth services can be added as needed.

## Release channels and registry recovery

Pull requests build and test without publishing. A successful master Build starts a numbered npm beta on the `next` dist-tag. It does not update the catalog, publish stable images or deploy services. Stable releases use a signed annotated `vX.Y.Z` tag at the tested master commit. Both npm and PyPI verify the tag. Forgejo publishes the tested images after the stable Release succeeds.

**BSB catalog sync** runs independently. The stable build validates schemas first and retains their fingerprints for 90 days. The sync checks those fingerprints and each public plugin's npm version, source commit, tarball integrity and packaged schema. The two npm-private plugin workspaces contribute their existing public schemas only.

1. For a failed sync, inspect the individual plugin results. Leave new preview grants disabled for unverified versions. Keep the original release run and its artifacts.
2. Once the publisher accepts the full license metadata, run **BSB catalog sync** from master with the original successful **Release** run ID. Automatic writes require the repository variable `BSB_REGISTRY_SYNC_ENABLED=true`. While paused, automatic sync reports a failure. Manual dispatch authorizes just that release.
3. The sync checks existing versions before writing and compares each readback. A different schema, package or license requires investigation. If a newer version is already current, the catalog detail API cannot verify historical package metadata. Stop for review in that case. Do not retry npm, PyPI or image publication to repair catalog state.
4. For first-party BSB preview provisioning, the action checks the registered plugin version and schema against the pinned action before requesting credentials. Import the verified schema and review each plugin's allowed paths in Vault before enabling overrides. A catalog entry alone does not grant access. When changing a first-party schema, review its generated fingerprint in `.github/actions/preview-environment/catalog.mjs` alongside the source.

Existing profiles without new overrides can use the installed service and resolved Vault configuration without a catalog lookup. Before deploying, confirm each target uses this path and has a verified rollback image. Preserve persistent data and settings. Pull the verified Config Manager digest first. Require every replica to be healthy and existing peers to sync before changing one peer at a time. Stop on any regression and restore the affected service's previous digest. Keep prior peer digests available for reverse-order recovery before reverting the manager. Never rebuild a release on the deployment host.

## Deployment units

| Unit | Example |
|---|---|
| Theme | `@betterportal/theme-bootstrap1`, `@betterportal/theme-embedded`, or source-run Bootstrap2 |
| Admin service | `@betterportal/config-manager` |
| Docs service | `@betterportal/docs-site` |
| Business service | `@betterportal/hello-view` |
| Auth service | `@betterportal/auth-default`, `@betterportal/auth-authress-io`, or `@betterportal/auth-workos` |

## Hostnames

The app hostnames in `bp-config.yaml` must match the public hostnames users visit.

Service hostnames must be reachable by the browser, because the theme does not proxy page content.

During first bootstrap, config-manager is registered as the direct control-plane tenant service. The default auth service and Bootstrap1 theme are registered as shared services and activated for the admin tenant/app. Existing tenant services can later be converted to shared services from the Services UI; the migration rewrites app references to the new shared activation id.

See [Embedded website setup](../building/embedded-website.md) for the loader, discovery endpoint, cache rules, hostname registration and Bootstrap renderer migration.

## Build

Build the workspace before deployment:

```bash
npm run build
```

For services with route changes, make sure codegen has run:

```bash
npm run bp-codegen
```

## Release publishing

Stable tags publish packages and trigger a separate BSB catalog sync. BetterPortal contract publication remains disabled. Prepare the version in a signed pull request.

```bash
node scripts/release/set-workspace-version.mjs 11.0.0
npm install --package-lock-only --ignore-scripts
git commit -S -am "chore(release): prepare v11.0.0"
```

Verify the commit signature before pushing the branch. After the protected merge, the successful master build publishes a numbered beta to npm under `next`. Verify the merged tree and CI, then sign the exact tested master commit with the corresponding stable tag. For example, use `git tag -s v11.0.0 <tested-commit> -m "BetterPortal v11.0.0"` for workspace version `11.0.0`. Verify the tag signature before pushing the tag.

Workspaces marked `"private": true` are built and remain eligible for BSB schema and BetterPortal contract publication, but are excluded from the npm publish matrix. Bootstrap2 is intentionally private and is not published to npm.

Each publishable BetterPortal plugin package must set:

```json
{
  "bsb": {
    "orgId": "betterportal"
  }
}
```

The BSB registry uses that `orgId` as the namespace, so BetterPortal plugins publish under `betterportal/<plugin-id>`. This intentionally matches the npm package scope `@betterportal/...`. The stable Release workflow publishes core packages before the plugin matrix. The independent [catalog sync](#release-channels-and-registry-recovery) uses the BSB client to publish missing plugin schemas after verifying their release fingerprints.

The separate BetterPortal registry is hosted at `https://io.betterportal.org`. Workspaces containing `betterportal.json` publish their canonical service contract with `bp publish --token-file FILE`; the release workflow supplies its registry secret through a temporary protected file. Its `betterportal/<name>` coordinate does not replace either the npm package name or runtime reverse-domain plugin ID.

BetterPortal BSB plugins should declare the registry logo in their `createConfigSchema()` metadata:

```ts
image: "./betterportal-logo.png"
```

Keep that PNG at the package root and include it in `package.json` `files`. The BSB registry image upload path accepts PNG assets. `bsb-plugin.json` is generated during build, so do not hand-edit it to add registry imagery.

## Easypanel

Select the Docker Image source and use the exact Forgejo digest from the
[verified service image receipt](../../deploy/service-images/README.md).
GitHub builds each image with a pinned BSB parent and matching plugins.
Keep existing Vault credentials, mounts, ports and replica settings. Upgrade
Config Manager first and verify readiness and sync before upgrading each peer.

Build the private registry in CI from a verified immutable checkout using the locked workspace recipe. Confirm public BP manifests report the expected release and health returns `ok: true`, and wait for the configured replica counts to converge before completing deployment.

## Coolify

Use `docker-compose.coolify.yaml` for repo-sync deployments. It runs the BSB runtime image directly and uses a dedicated BSB plugin watcher container to install/update BetterPortal plugin packages into a shared plugin volume. Runtime service containers mount that shared plugin volume read-only and do not run package installation on startup. The compose does not build the local workspace inside Coolify. The default BSB image is `code.bettercorp.dev/bettercorp/service-base:node-9.10.0@sha256:8706e0d22d2e12cea4d1fa2fca417b8e65d0fec9115ed7811ba235be0ead03ff`; set `BSB_IMAGE` to override it.

The compose includes PostgreSQL 18 for config-manager production storage. Set `BP_POSTGRES_PASSWORD`; optional `BP_POSTGRES_DB` and `BP_POSTGRES_USER` default to `betterportal`.

For the private combined registry, follow the [build and pull-only plan](../../services/nodejs/registry/README.md). In Coolify, route the BSB registry UI hostname to container port `3210` and `io.betterportal.org` to container port `3211`. Set `BP_REGISTRY_TOKEN` and `BP_COMMUNITY_REGISTRY_TOKEN` to separate random values of at least 16 characters. Keep the `BP_REGISTRY_TOKEN` value identical to the GitHub Actions repository secret used by the release workflow. Registry packages and contracts persist in the `bp-registry` volume mounted at `/mnt/temp`.

Set `BP_REGISTRY_PACKAGE` to the verified private package name under
`code.bettercorp.dev/bettercorp` and `BP_REGISTRY_SHA256` to the 64 hex
digits from the publication receipt. The Compose
registry service pulls that image and keeps the existing routes, credentials
and data volume. The private workspace is excluded from npm publication.

Coolify services use the BSB runtime-provided vault config plugin instead of writing `sec-config.yaml` or injecting full config JSON into the container. The compose file selects that plugin for each BP service and sets:

```text
vaultUrl=${BP_VAULT_URL:-https://vault.eu.core.betterportal.net}
BSB_WRITABLE_PATHS=/data
BSB_PLUGIN_DIRS=/mnt/plugins
BSB_SHOW_PACKAGES=${BSB_SHOW_PACKAGES:-false}
```

`BP_VAULT_URL` is optional and defaults to the BetterPortal EU core vault URL. Each service must have its own vault API credentials in Coolify; do not reuse one key across containers unless that is an intentional vault policy decision.

The `bsb-plugin-watcher` service runs with `BSB_PLUGIN_WATCHER=true` and
writes plugins to the shared `bp-plugins` volume at `/mnt/plugins`. See
[the Compose file](../../docker-compose.coolify.yaml) for the exact plugin
list and versions. Stable releases update the BetterPortal pins. Prerelease
builds leave them unchanged because the watcher requires numeric selectors.
Use explicit `major.minor` or `major.minor.patch` versions.

Only the watcher sets `BSB_PLUGINS` and `BSB_PLUGIN_UPDATE`. Updates default
to `false`. The watcher interval defaults to 3600 seconds. Service containers
mount the plugins read-only and depend on the watcher starting. They still
need their own readiness checks.

Required per-service secret envs:

```text
BP_CONFIG_MANAGER_VAULT_API_KEY_ID
BP_CONFIG_MANAGER_VAULT_API_SECRET
BP_BOOTSTRAP1_VAULT_API_KEY_ID
BP_BOOTSTRAP1_VAULT_API_SECRET
BP_EMBEDDED_VAULT_API_KEY_ID
BP_EMBEDDED_VAULT_API_SECRET
BP_AUTH_DEFAULT_VAULT_API_KEY_ID
BP_AUTH_DEFAULT_VAULT_API_SECRET
BP_AUTHRESS_VAULT_API_KEY_ID
BP_AUTHRESS_VAULT_API_SECRET
BP_WORKOS_VAULT_API_KEY_ID
BP_WORKOS_VAULT_API_SECRET
BP_HELLO_VIEW_VAULT_API_KEY_ID
BP_HELLO_VIEW_VAULT_API_SECRET
BP_REGISTRY_TOKEN
BP_COMMUNITY_REGISTRY_TOKEN
```

The compose file maps those envs into the names expected by the BSB vault config plugin: `apiKeyId` and `apiSecret`. The Coolify image exposes container port `80` and the compose file does not declare host port mappings; set each bundled service profile's plugin `config.port` to `80` for Coolify deployments.

Do not set Compose `working_dir` or an `APP_DIR` env for BSB containers. The BSB image owns its cwd/runtime layout. Set `betterportal.bootstrapStatePath` and `betterportal.scopedConfigCachePath` explicitly under `/data` in each vault-backed service profile. Config-manager accepts this same `betterportal` block even though its primary platform storage is configured separately under `storage`.

Each vault-backed service profile still sets `package: "@betterportal/..."`; BSB resolves that package from `/mnt/plugins` first, then runtime `node_modules`. The runtime containers do not set `BSB_PLUGINS`; package sync is owned by `bsb-plugin-watcher`. The BSB runtime image provides its built-in config plugins, including config-vault.

Set the config-manager issuer/public URL inside the config-manager vault profile. A new service needs neither a control-plane URL nor a service API key: it waits in setup mode for browser-driven pairing. Successful pairing persists the control-plane URL and credentials for subsequent starts and reconnects. Optionally set `betterportal.controlPlaneUrl` in BSB configuration to pin a Node service to a specific control plane before pairing; installed services reject a different control plane.

For the bundled database, config-manager storage should use the `postgres` compose hostname:

```json
{
  "storage": {
    "backend": "postgres",
    "connectionString": "postgres://betterportal:<BP_POSTGRES_PASSWORD>@postgres:5432/betterportal"
  }
}
```

Persistent data lives in named volumes:

- `bp-postgres`: PostgreSQL data.
- `bp-registry`: BSB registry packages and immutable BetterPortal contracts.
- `bp-plugins`: shared BSB plugin package cache.
- `bp-config-manager`: platform config, CP signing keys and webhook registrations.
- service data volumes: bootstrap/install state, last scoped config snapshot, and service-specific stores such as auth signing keys/users. Point BP state and service-specific stores at `/data/...` in the relevant service JSON.

## Operational checks

Every service should expose:

```text
/.well-known/bp/health
/.well-known/bp/manifest
/.well-known/bp/schema.json
```

Use these endpoints for health checks and manifest validation.

`/.well-known/bp/health` is a readiness check, not just a process-liveness check. A service running in control-plane sync mode should return `503` until it has applied its first scoped config snapshot. Configure load balancers and startup checks to wait for `200` before sending user traffic.

Setup mode is different: a not-yet-adopted service may report healthy for bootstrap/install endpoints while still returning `503` for normal view traffic until installation and sync complete.

Live anonymous health probes return only `{ "ok": true }` or `{ "ok": false }`. Additional diagnostics, including the service version, require a valid access token from the configured admin tenant's management app in the `Authorization: Bearer ...` header. Config manager also uses the normal management Origin/Referer to resolve that app. Setup-mode diagnostics remain public so config manager can discover services that need installation or reconnect. Responses are never cacheable; invalid credentials fall back to the minimal public result.

The Coolify example keeps the published BetterPortal 12.1.0 plugins on BSB 9.10.0.
The watcher installs the versioned config-vault selector. `BSB_CONFIG_PLUGIN_PACKAGE`
identifies its npm package as `@bsb/config-vault`.

The service image recipe in this checkout uses BSB 10.0.0 and AnyVali 2.0.1.
When upgrading Coolify, update the parent digest, config-vault, OpenTelemetry,
Axiom and all BetterPortal plugin selectors together. Use a BetterPortal release
built with BSB 10. Mixing the two generations can install incompatible copies
of AnyVali.

## Webhook storage and upgrades

Before upgrading from 11.0, stop producers and drain the old Config Manager delivery queue. Back up the configuration and old delivery state. Old jobs are not imported or replayed. Upgrade Config Manager, auth services and publishers together. Review existing ownerless targets as administrator-managed registrations. Verify the event schemas, destination and minimum grants before resuming production. Approve the service-mode user check binding for each participating app and send a test from the publisher.

For user subscriptions, configure the selected auth service for background checks. WorkOS requires an organization ID and the standard roles claim. Authress requires a directory API key, HTTPS, a configured `activeUserGroup` and the standard subject claim. Unavailable verification prevents delivery. The publisher may reuse a positive check for up to 30 minutes. Use the tenant or app switch to disable existing subscriptions through configuration sync.

Use a durable, private volume per publisher. Protect the volume and backups as sensitive data. Pending files contain filtered payloads. Treat the scoped configuration cache as sensitive too because it contains signing secrets. In BSB set `betterportal.webhookDirectory` explicitly. Its default is the `deliveries` directory beside the scoped configuration cache. No publisher database or BSB event bus is required.

For Swarm, mount the same queue directory on every replica of that publisher. Use the same SDK and compatible versions, synchronized clocks and a filesystem with coherent locking, atomic creation and rename across nodes. Test failover on the actual volume. Separate local volumes cannot coordinate claims. Use one worker replica if the volume cannot support coordination. A crash after an HTTP send can lead to redelivery. Receivers must deduplicate stable delivery IDs.

Keep each replica's BSB configuration cache separate. It stores a routing index and immutable tenant, app and event sections. The service checks sections on restart and loads decoded data on demand. The default eviction limits are five idle minutes and 16 MiB of serialized section data. Tune `betterportal.scopedConfigIdleMs` and `betterportal.scopedConfigMaxBytes`. Sync still transfers a full snapshot on changes. Persist the bootstrap identity separately.
