# Configuration

**Version:** bp-protocol/2

Platform configuration, scoped runtime snapshots, and per-service settings are
different documents. Their portable AnyVali contracts are checked into
[framework/conformance/contracts](../framework/conformance/contracts/).

## 1. Platform and scoped configuration

The config manager owns bp-config.yaml or its configured storage backend.
Ordinary services never share or write this file. Local configuration providers
may read and validate a platform document without BSB. Storage backends preserve
the JSON-after-parse contract, BetterPortalConfigSchema.

Tenant, app, service-instance, activation, and route IDs are lowercase UUIDv7.
Slugs and reverse-DNS plugin IDs are distinct identifiers. Apps reference concrete
instances/activations, including shell.serviceId and auth.serviceId. A shared
catalog identity is not an activation identity.

The CP returns a **bare scoped snapshot**, not an envelope containing config:

| Field | Meaning |
|---|---|
| managementOrigins | Management request origins. |
| tenants | Relevant tenants with branding and redacted service registrations; no API-key hashes. |
| apps | Runtime apps; routes and fragments are scoped inbound mounts. |
| configApps (optional) | Apps whose settings may be managed, potentially broader than runtime apps. |
| serviceIdentity (optional) | Authenticated installed-service ID, public key and key ID. |
| m2m (optional) | Local service IDs, relevant peer public keys, bindings and grants. |
| configManagement (optional) | Management tenant/app IDs and minimal management context. |
| previewConfig (optional) | Revision and encrypted tenant/app settings. |

ScopedServiceConfigSchema derives fields from the platform schemas. Apps receive
resolved shell context containing serviceId, service, and renderer.
Optional appRoutes and appFragments contain the full app index for outgoing
URL resolution; they **must never become the inbound allowlist**.

Resolve browser context from trusted addressing and active tenant/app bindings.
Standalone tenant/app headers and HX-Current-URL do not establish scope.
Proxy headers require explicit trust. Ports must compare host and port correctly
and must not inherit Node's historical same-host port fallback when it makes
app selection ambiguous.

Route operations select stable manifest operation IDs. Schemas, methods, auth,
rendering, and dependencies remain operation-owned. Only renderable GET mounts
are shell navigation. Service requests use resolvedServicePath, then
servicePathVariant, then targetPath, not the shell navigation path.

## 2. Standalone control-plane synchronization

These are BP responsibilities even though Node currently implements them in
plugins/nodejs/betterportal-bsb/src/service.ts.

1. Validate the CP destination before attaching credentials. Require absolute
   HTTPS without userinfo, query, or fragment. HTTP exceptions are exactly
   localhost, 127.0.0.1, and [::1]. Reject credential-bearing redirects.
2. POST /.well-known/bp/sync/poll with the CP API key as bearer and JSON containing
   manifestVersion, title, capabilities, configSchemas, webhooks, apiContracts,
   m2mRequests, developerResources, optional shell/authProvider,
   publicKeyPem/keyId when provisioned, and viewIndex.
3. viewIndex is keyed by view ID. Entries include view metadata, path variants,
   params schema, method-specific operations, and fragment descriptors.
   Operations include IDs/methods, renderers/modes, authRequired, permissions,
   schemas (query, headers, request, response, metadataResponse), dependencies,
   API contracts, demos, and declared raw/SEO/chrome metadata.
   This submits the manifest, not just a heartbeat.
4. Validate the complete returned snapshot, scope references, and preview
   decryption before atomic replacement. Persist through a replaceable store;
   invalidate policy, URL, and verifier caches on a successful update. Invalid
   updates preserve the old snapshot. Failed preview decryption/persistence must
   not partially clear existing config.
5. GET /.well-known/bp/sync with Accept: text/event-stream. Apply complete
   event: config JSON messages through the same replacement path. Support LF,
   CRLF, CR, multiline data, bounded input, reconnects, and polling fallback.
   Re-submit the manifest on reconnect/bootstrap. Node retries after five seconds
   and uses a 30-second bootstrap request timeout.
6. Readiness requires successful manifest submission and a valid snapshot.
   Restored cache is last-known-good data, not proof of current manifest sync.
   Cancel fetches, retry timers, streams, and subscribers on shutdown.

The native transports retain accepted policy during transient outages. Explicit
CP denial (401/403/409/412) suspends managed readiness until a new manifest POST
succeeds. Closing synchronization also suspends readiness. Poll requests and idle
stream reads have 30-second deadlines; snapshots and individual SSE frames are
limited to 16 MiB. The .NET/Python `ControlPlaneSync` APIs implement this lifecycle
independently of their HTTP hosts and are tested against the existing Node CP.

Public health is only ok=true at 200 or ok=false at 503; authorized diagnostics
are a separate representation. See [protocol.md](protocol.md).

### 2.1 Protected bootstrap state and signing identity

`BootstrapStateSchema` exports the BSB bootstrap file's `version: 1`, optional
`apiKey`, `cpUrl`, `cpId`, `cpJwksUri`, `configEncryptionKey`, `tenantLock`, and
`installedAt`. Native runtimes add optional `installation` (signed setup binding)
and `identity`, using the existing Node
RSA key-pair fields `privateKeyPem`, `publicKeyPem`, and `kid`. This keeps private
signing material inside the authenticated file. Existing Node bootstrap stores
preserve that extension, but Node's S2S loader still uses its separate key file.

The envelope remains `{v:1, iv, tag, ct}` with standard canonical Base64 fields,
12-byte IV, 16-byte authentication tag, AES-256-GCM and no AAD. Derive the 32-byte
key with scrypt over the complete UTF-8 master-key string, salt
`bp-bootstrap-state-v1`, N=16384, r=8, p=1. Native master keys require `bp_bsk_`
followed by unpadded Base64url encoding of 32 random bytes. The host supplies and
protects this key separately from the encrypted state; native runtimes do not
silently create or replace a lost master key.

Native stores validate the complete state and matching RSA keys before use,
reject plaintext fallbacks, duplicate JSON keys and noncanonical encodings,
and bound plaintext/ciphertext to 1 MiB. Each operation reads the current file;
patches and identity creation serialize through one owner and commit atomically
through `StateStore`. Failed or cancelled saves preserve prior bytes. A successful
commit wins over later cancellation. `clear` explicitly removes credentials and
identity; ordinary startup must never clear invalid state or silently rotate keys.
Redacted reads use native AnyVali sensitive traversal. Public diagnostics must
never expose the unredacted state.

### 2.2 Standalone installation

The native `ServiceInstallation` owner exposes POST `/.well-known/bp/install` and
public GET/HEAD `/.well-known/jwks.json`. The host pins CP issuer/JWKS and the public
service origin. It validates the AnyVali `ServiceInstallRequestSchema` body, the
RS256 setup token's purpose/lifetime/issuer and signed CP/service URLs before
redeeming with that CP. Neither request headers nor token-directed URLs establish
trust. HTTPS and the exact loopback exceptions from section 2 apply; redirects are
rejected and redemption has a 1 MiB response limit and a total request deadline.

The existing CP redeem endpoint receives setupToken, pluginId, serviceUrl, public
JWKS and optional auth-provider metadata. Its response is validated before API
credentials, setup binding and config encryption key are committed atomically.
Private keys never leave protected state. Native install responses contain ok,
pluginId, cpUrl and manifestVersion, omitting the legacy Node response's API key.
No installer should log that credential.

Installation activates the normal ticket-protected settings API, then submits
the manifest and validates/persists the first scoped snapshot. Health stays 503
until both succeed. Failed first sync returns 503 with installed:true and retries
without another redemption. Same-JTI replay reuses committed credentials; a new
token can reconfigure the same instance. Snapshot serviceIdentity must match the
stored instance. Existing Node credentials without a stored binding require a
synchronized matching instance before reconfiguration; the new binding then pins
future snapshots. Credential, identity, settings and snapshot files survive restart.

Native tenant-scoped setup takes tenantLock from the signed tenant, before any
request. Other-tenant operations/preflights return 426 and config tickets are
denied. Existing locks are preserved; setup cannot change a lock to another
tenant. Platform setup without tenant scope permits the CP's allowed tenants.
This avoids Node's first-request tenant claim while retaining explicit locks.
Cancellation before credential commit leaves prior state intact; cancellation
after commit retains it for restart/retry. Shutdown drains work and clears readiness.
File storage has one owner; shared persistence needs its own transactional store.

### 2.3 Standalone hostname changes

POST `/.well-known/bp/hostname-change` accepts the portable AnyVali
`ServiceHostnameChangeRequestSchema`: `{changeToken}`. The existing CP creates a
single-use opaque `bp_hc_` token containing 32 random bytes, bound to an installed
instance and replacement origin, with a five-minute lifetime. It is not a JWT.

Set the host-configured public service origin to the replacement origin and
restart the native installation owner using its existing protected state. A
different stored address pauses activation: health and operation requests stay
503, while install/JWKS/hostname endpoints remain available. Request Host,
Forwarded and X-Forwarded-* headers cannot choose the replacement address. Setup
reconfiguration cannot bypass hostname confirmation or change the pinned CP.

The owner sends the token and configured serviceUrl to its pinned CP's
`/.well-known/bp/services/confirm-hostname-change` endpoint, authenticated with the
stored service API key. It validates the response, then submits the manifest to
the authenticated poll endpoint and validates its current scoped projection.
The projection must identify the stored instance and publish exactly its new
origin. A cached confirmation for another instance is insufficient. Responses
are bounded to 1 MiB for confirmation and 16 MiB for projection, within one total
deadline; redirects and unsafe HTTP origins are rejected.

Only then does the owner atomically replace the protected installation address,
preserving instance, CP, tenant lock, RSA identity, API key and config key. Normal
sync resumes and readiness requires a valid persisted snapshot. Failed sync after
commit returns 503 with installed:true and retries; restart resumes the committed
binding. Cancellation/storage failure before local commit preserves the old
binding. CP and local files are not one transaction: if CP committed but local
save failed, request a new hostname token and retry. File-backed CP tokens are
consumed once; their replay rejection never undoes a committed local change.
Legacy Node state must first acquire its native binding through the existing
same-instance setup reconfiguration path.

## 3. Per-service settings API

GET /.well-known/bp/config/schema is public and returns serviceId, configSchemas,
mode (static, bp-managed, or hybrid), supportsCustomUi, optional customUiPath,
and supportsWrite. Modes describe ownership; actual read/write availability
follows supplied callbacks. Unsupported reads/writes return 501.

GET /.well-known/bp/config requires config.read. The ticket establishes the
tenant; optional X-BP-App-Id selects app overrides. Authorize that app against
configApps (or runtime apps when absent) and the active tenant. Return serviceId,
tenantId, optional appId, and values. An app read returns stored overrides, not
merged effective config. Secret values are replaced with __redacted__.

POST /.well-known/bp/config requires config.write. Its body is
ServiceConfigWriteRequestSchema: tenantId, optional appId, values, and clearKeys
(default empty array). appId is optional but not nullable. clearKeys explicitly
removes overrides; empty strings and null are values when the field schema
permits them, not alternate clear operations. tenantId must match the ticket.

Ports must validate declared field names/scopes and preserve existing secrets
when redaction placeholders are resubmitted. The current low-level Node store
does not implement all these field-policy checks; this is not permission to
discard validation in a new SDK.

Native settings descriptors contain an AnyVali object document in `jsonSchema`;
their fields must match its properties. That document owns defaults and value
validation. Stored partial overrides preserve omitted fields. Descriptor visibility
adds sensitive metadata; native sensitive APIs also traverse nested secrets. A
redaction placeholder preserves only an existing secret at that path and cannot
move it into a public union branch. A cleared secret cannot also be preserved by a
placeholder in the same write; real replacement values may follow a clear.

Success returns ok=true, serviceId, tenantId, optional appId, and redacted values.
HX-Trigger: bp:config-saved is optional. Runtime settings merge tenant defaults
followed by app overrides. Store operations and event delivery have small
replaceable interfaces. In-process publication does not supply cross-replica
delivery.

Native `ServiceSettings` uses the portable `PersistedServiceConfigStateSchema`:
`tenants` maps IDs to `{tenant, app}` override buckets. All buckets validate and
decrypt before the cache becomes readable. Saves atomically persist encrypted
values before publishing active state; clears and replacements share one commit.
The replaceable `StateStore`/`IStateStore` supplies byte persistence, while
`SettingsSchema` retains BP field and sensitive-value policy. The standalone file
implementation has one writer and supplies no cross-replica invalidation.

Legacy bare buckets and the optional `legacy` envelope need an explicitly supplied
tenant owner. Migration fails if that tenant already has a bucket, and publishes
only after persisting the assigned owner. Never assign legacy data to the first
requesting tenant. Unmarked plaintext secrets and invalid ciphertext fail loading;
there is no implicit plaintext fallback. Keep encryption keys separately protected.

Custom configuration UI uses the same authorized API. Public field visibility
is descriptor metadata, not a bypass for ticket-protected reads.

Native hosts expose these routes through `ConfigApi` attached to `Service`. Its
settings descriptors must match the manifest. Service initialization loads settings
before serving; shutdown cancels pending writes and closes key caches. Required
effective values may still be absent: operations return 503 while the config API
remains available to supply them. Public readiness requires an initialized cache,
valid snapshot and (when managed) an acknowledged manifest.

Config preflights authorize `managementOrigins`, without a bearer token or runtime
app mount. GET/HEAD/POST responses disable caching and redact sensitive values.
HEAD follows GET authorization. A tenant header, if present, must match the ticket;
an app header on POST must match the body. A snapshot replacement during ticket
verification rejects that request. Accepted writes serialize with snapshot commits
so scope cannot be revoked between its check and the settings commit. Invalid field
input returns 400; persistence failures return 500 without changing stored values.

## 4. Config tickets

Tickets are CP-signed RS256 JWTs. Verify configured issuer/key, typ=JWT, safe kid,
expiry/issuance time, audience betterportal-service-config, realm=control-plane,
target serviceId, and requested action. Reject untrusted jku/x5u URLs.

ServiceConfigTicketClaimsSchema includes tenantId and optional bindingId, but no
appId. Authorize app scope from the snapshot. Actions are schema.read,
config.read, and config.write. Invalid tickets return 401; an authorized
credential with denied tenant/app scope returns 403.

The development static-token path requires an explicit opt-in and a configured
token: BSB uses `betterportal.allowDevConfigToken: true`; native constructors use
`allowDevConfigToken: true` (.NET) or `allow_dev_config_token=True` (Python).
Environment variables do not enable this fallback. Native runtimes capture the
constructor opt-in and
require an explicit tenant header. No known default token grants access. Production
services fail closed before provisioning. Config tickets reject future issuance and
nonpositive lifetimes, including through Node's shared verifier.

## 5. Encryption and redaction

Use AnyVali sensitive metadata and native sensitive traversal APIs. An imported
schema must retain that metadata: supplying an encryption callback is insufficient
when the importer discarded sensitive=true.

Persist a service-generated CSPRNG key of at least 256 bits with bootstrap state;
do not substitute an operator password. State writes must be atomic.

| Envelope | Encoding and key derivation |
|---|---|
| enc:aes256gcm2: | String UTF-8; Base64 of 12-byte IV, 16-byte tag, ciphertext. scrypt salt bp-config-store, N=32768, r=8, p=1, 32-byte output. |
| enc:aes256gcm3: | Same as v2, but plaintext is JSON, retaining non-string secret types. |
| enc:aes256gcm: | Legacy read compatibility: 16-byte IV and N=16384. Upgrade on a subsequent write. |

The native AnyVali encrypted-value marker is encrypted:. A storage adapter must
explicitly bridge that marker to legacy BP envelopes when using native sensitive
APIs; unrecognized envelopes are not authenticated ciphertext. Do not log
plaintext or keys. Config API reads always redact secrets.

The native settings compiler uses legacy BP envelopes for top-level sensitive
fields. Nested sensitive values retain `encrypted:` around a BP envelope; ordinary
strings resembling an envelope are unchanged. Nullable nulls follow native AnyVali
storage semantics, while present top-level secret fields are always redacted in
the config API. AnyVali 1.1.2 supports sensitive annotations directly on ref nodes;
native transforms, redaction and encrypted-storage validation run at the ref's
value path.

### 5.1 Preview config

Preview keys are bp_pck_ followed by base64url of exactly 32 bytes.
Preview values use encrypted:bp-aes256gcm-v1: followed by IV-base64url,
a colon, and ciphertext-with-appended-tag-base64url. AES-GCM uses a 12-byte IV
and 16-byte tag. Associated data is the UTF-8 concatenation of
betterportal.preview-config.v1, newline, tenant or app, newline, and the
dot-joined field path.

Scope/path/key tampering must fail authentication. Decrypt and validate both
scopes before applying a revision. Keep the prior revision on failure.
Empty strings are valid encrypted values where the schema permits them. A
tag-only AES-GCM payload still requires successful authentication.
Preview settings confer no management permissions.
Because the preview payload has no explicit target IDs, the native runtimes
require exactly one active tenant and one app belonging to that tenant before
applying it. An ambiguous target is rejected instead of selecting by array order.
Preview values are an in-memory overlay derived from the persisted encrypted
snapshot; removal clears the overlay without rewriting ordinary settings.

## 6. Acceptance

The [capability ledger](../framework/conformance/CAPABILITIES.md) tracks schema,
crypto, sync, persistence, readiness, and isolation gates. Compilation alone
does not establish interoperability.

## Scoped webhook configuration

`tenant.webhooksEnabled` controls all targets in the tenant. `app.userWebhooksEnabled` controls user targets in the app. Omission means enabled for both. Turning either setting off disables existing targets in its scope and rotates their revisions in the same mutation. A later policy change MUST NOT implicitly enable a target. Disabling an app's user switch leaves administrator-managed targets alone.

The scoped service snapshot may include `webhookTargets` for installations represented by that service. It must not include destinations or signing keys for other publishers. User registrations carry both `ownerId` and `ownerAuthServiceId`. A change of auth service cannot transfer ownership. The service stores pending deliveries and attempt history locally. See [webhooks](webhooks.md).
