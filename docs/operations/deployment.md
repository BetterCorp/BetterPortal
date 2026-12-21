# Deployment

BetterPortal deploys as multiple independently running services.

At minimum, a deployment needs a shell service and at least one business service. Admin and auth services can be added as needed.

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

Tag releases publish npm packages and BSB registry schemas. The separate BetterPortal contract publish job is intentionally disabled until its registry setup is enabled. Set and commit the workspace version before tagging:

```bash
node scripts/release/set-workspace-version.mjs 11.0.0
npm install --package-lock-only --ignore-scripts
git commit -S -am "chore(release): prepare v11.0.0"
git tag -s v11.0.0 -m "BetterPortal v11.0.0"
```

Verify the commit/tag signatures with the configured signing identity before pushing. Push the release commit to master, then push the signed tag to start publication.

The tag and committed workspace versions must match; release CI checks this before build/publish. Master builds and tests only, and pushing a commit without the tag does not publish.

Workspaces marked `"private": true` are built and remain eligible for BSB schema and BetterPortal contract publication, but are excluded from the npm publish matrix. Bootstrap2 is intentionally private and is not published to npm.

Each publishable BetterPortal plugin package must set:

```json
{
  "bsb": {
    "orgId": "betterportal"
  }
}
```

The BSB registry uses that `orgId` as the namespace, so BetterPortal plugins publish under `betterportal/<plugin-id>`. This intentionally matches the npm package scope `@betterportal/...`. The GitHub release workflow publishes core packages first, then publishes each plugin package in a matrix and runs `npm run publish:client` for plugin workspaces after their npm publish step.

The separate BetterPortal registry is hosted at `https://io.betterportal.org`. Workspaces containing `betterportal.json` publish their canonical service contract with `bp publish --token-file FILE`; the release workflow supplies its registry secret through a temporary protected file. Its `betterportal/<name>` coordinate does not replace either the npm package name or runtime reverse-domain plugin ID.

BetterPortal BSB plugins should declare the registry logo in their `createConfigSchema()` metadata:

```ts
image: "./betterportal-logo.png"
```

Keep that PNG at the package root and include it in `package.json` `files`. The BSB registry image upload path accepts PNG assets. `bsb-plugin.json` is generated during build, so do not hand-edit it to add registry imagery.

## Easypanel

For inline Dockerfile deployments, pin BetterPortal and BSB packages to the release being deployed. Rebuild after npm publication has completed; a successful publish job can precede public registry availability by a few minutes.

```dockerfile
FROM code.bettercorp.dev/bettercorp/service-base:node-latest
WORKDIR /home/bsb
ENV BSB_PLUGIN_DIRS=""
RUN npm install --omit=dev --save-exact \
    @bsb/base@9.7.4 @bsb/config-vault@9.7.4 @bsb/observable-axiom@9.7.4 \
    anyvali@1.1.6 @betterportal/config-manager@11.0.0
```

Retain the deployment's existing entrypoint adjustments and health check. Keep `BSB_CONFIG_PLUGIN_PACKAGE=@bsb/config-vault` as an unversioned package name; the installed dependency carries the version. Preserve service-specific Vault credentials, volumes, ports and replica/update settings when replacing the Dockerfile. Rebuild matching auth, admin, theme and example services together for a breaking routing upgrade; APIs return domain data and views resolve their own destinations.

The private registry workspace must be built from an immutable release commit. Download its archive with `gh api repos/BetterCorp/BetterPortal/tarball/<commit>`, verify its version, calculate SHA-256 and use `ADD --checksum=sha256:<digest>` for the matching archive URL in the builder stage. Copy the built registry into the runtime image. Confirm public BP manifests report the expected release and health returns `ok: true`, and wait for the configured replica counts to converge before completing deployment.

## Coolify

Use `docker-compose.coolify.yaml` for repo-sync deployments. It runs the BSB runtime image directly and uses a dedicated BSB plugin watcher container to install/update BetterPortal plugin packages into a shared plugin volume. Runtime service containers mount that shared plugin volume read-only and do not run package installation on startup. The compose does not build the local workspace inside Coolify. The default BSB image is `code.bettercorp.dev/bettercorp/service-base:node-latest`; set `BSB_IMAGE` to override it.

The compose includes PostgreSQL 18 for config-manager production storage. Set `BP_POSTGRES_PASSWORD`; optional `BP_POSTGRES_DB` and `BP_POSTGRES_USER` default to `betterportal`.

It also builds the combined registry service from `services/nodejs/registry/Dockerfile`. In Coolify, route the BSB registry UI hostname to container port `3210` and `io.betterportal.org` to container port `3211`. Set `BP_REGISTRY_TOKEN` and `BP_COMMUNITY_REGISTRY_TOKEN` to separate random values of at least 16 characters. Keep the `BP_REGISTRY_TOKEN` value identical to the GitHub Actions repository secret used by the release workflow. Registry packages and contracts persist in the `bp-registry` volume mounted at `/mnt/temp`.

The combined `@betterportal/registry` workspace is deployed only as that container image. It is private and excluded from the npm publish matrix.

Coolify services use the BSB runtime-provided vault config plugin instead of writing `sec-config.yaml` or injecting full config JSON into the container. The compose file selects that plugin for each BP service and sets:

```text
vaultUrl=${BP_VAULT_URL:-https://vault.eu.core.betterportal.net}
BSB_WRITABLE_PATHS=/data
BSB_PLUGIN_DIRS=/mnt/plugins
BSB_SHOW_PACKAGES=${BSB_SHOW_PACKAGES:-false}
```

`BP_VAULT_URL` is optional and defaults to the BetterPortal EU core vault URL. Each service must have its own vault API credentials in Coolify; do not reuse one key across containers unless that is an intentional vault policy decision.

The `bsb-plugin-watcher` service is the only container that sets `BSB_PLUGINS` and `BSB_PLUGIN_UPDATE`. It mounts `bp-plugins` read/write, runs with `BSB_PLUGIN_WATCHER=true`, and syncs these packages into `/mnt/plugins`:

```text
@betterportal/config-manager@10.7
@betterportal/theme-bootstrap1@10.7
@betterportal/theme-embedded@10.7
@betterportal/auth-default@10.7
@betterportal/auth-authress-io@10.7
@betterportal/auth-workos@10.7
@betterportal/hello-view@10.7
@bsb/config-vault@9.7.4
@bsb/observable-opentelemetry@9.7.4
@bsb/observable-axiom@9.7.4
```

The plugin selectors are hardcoded in compose because releases update this file alongside package publishing. Do not use bare/latest selectors in Coolify; the BSB watcher expects explicit `major.minor` or `major.minor.patch` selectors. `BSB_PLUGIN_UPDATE` is defined only on the watcher and defaults to `true` there. Runtime service containers must not set `BSB_PLUGIN_UPDATE`. The watcher intentionally has no compose healthcheck; runtime services depend only on `service_started` for the watcher because package installation is owned by BSB itself. `BSB_PLUGIN_WATCH_INTERVAL_SECONDS` defaults to `3600`. `BSB_SHOW_PACKAGES` defaults to `false`; set it to `true` only when debugging package resolution/startup in Coolify logs.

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

The example pins the config-vault, OpenTelemetry and Axiom BSB plugins to `9.7.4`, matching the Node service/framework BSB baseline. The watcher installs the versioned config-vault selector; `BSB_CONFIG_PLUGIN_PACKAGE` identifies its npm package as `@bsb/config-vault`. AnyVali is `1.1.6` across npm, Python and .NET. Update these selectors along with dependency manifests when upgrading BSB.

## Webhook storage and upgrades

Before upgrading from 11.0, stop producers and drain the old Config Manager delivery queue. Back up the configuration and old delivery state. Old jobs are not imported or replayed. Upgrade Config Manager, auth services and publishers together. Review existing ownerless targets as administrator-managed registrations. Verify the event schemas, destination and minimum grants before resuming production. Approve the service-mode user check binding for each participating app and send a test from the publisher.

For user subscriptions, configure the selected auth service for background checks. WorkOS requires an organization ID and the standard roles claim. Authress requires a directory API key, HTTPS, a configured `activeUserGroup` and the standard subject claim. Unavailable verification prevents delivery. The publisher may reuse a positive check for up to 30 minutes. Use the tenant or app switch to disable existing subscriptions through configuration sync.

Use a durable, private volume per publisher. Protect the volume and backups as sensitive data. Pending files contain filtered payloads. Treat the scoped configuration cache as sensitive too because it contains signing secrets. In BSB set `betterportal.webhookDirectory` explicitly. Its default is the `deliveries` directory beside the scoped configuration cache. No publisher database or BSB event bus is required.

For Swarm, mount the same queue directory on every replica of that publisher. Use the same SDK and compatible versions, synchronized clocks and a filesystem with coherent locking, atomic creation and rename across nodes. Test failover on the actual volume. Separate local volumes cannot coordinate claims. Use one worker replica if the volume cannot support coordination. A crash after an HTTP send can lead to redelivery. Receivers must deduplicate stable delivery IDs.

Keep each replica's BSB configuration cache separate. It stores a routing index and immutable tenant, app and event sections. The service checks sections on restart and loads decoded data on demand. The default eviction limits are five idle minutes and 16 MiB of serialized section data. Tune `betterportal.scopedConfigIdleMs` and `betterportal.scopedConfigMaxBytes`. Sync still transfers a full snapshot on changes. Persist the bootstrap identity separately.
