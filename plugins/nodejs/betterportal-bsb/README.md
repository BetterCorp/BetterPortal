# BetterPortal BSB Integration

Thin Node.js integration package that connects BetterPortal core contracts to BSB observability and runtime primitives.

Control-plane URLs must use HTTPS. HTTP is allowed only for `localhost`, `127.0.0.1`, or `[::1]`; userinfo, query strings, and fragments are rejected. Credential-bearing control-plane requests do not follow redirects, so configure the final URL directly.

## BSB source extraction

The package build and `npm pack` generate `@betterportal/plugin-bsb/bsb/config-schemas.json`
from the public schemas using `export("portable")`. Each format 1 entry
contains only `name` and `document`. The consumer schema marks three
optional scalar credentials with `pveOverridable` from `@bsb/base`.
The Config Manager selects `BetterPortalManagerConfigSchema` without any
markers. BSB derives final paths after composition. Migrate old path lists
and [review Vault deployment consent](../../../docs/operations/preview-environments.md#bsbvault-provisioning-and-migration).

For a paired check from the repository root, install the workspace dependencies
with `npm ci` and set `BSB_BASE_TGZ` to the local candidate `@bsb/base` tarball.

```sh
npm run build -w @betterportal/framework
node --test plugins/nodejs/betterportal-bsb/tests/configSchemas.test.ts
node plugins/nodejs/betterportal-bsb/tests/helloView.mjs "$BSB_BASE_TGZ"
```

The first test compares two clean packs against both portable exports and all consumer pins.
The paired check packs the framework and plugin, installs all three tarballs
directly into a fresh hello-view copy under `.tmp-run`, and checks npm's
recorded tarball integrity. It checks the committed `bsb.schemaPackages` pin,
runs `npm run build` with the original hooks and verifies the generated BSB
metadata and BetterPortal contract in the printed directory.
Check the nested `betterportal` defaults, sensitive/write-only field metadata
and exact preview paths against the packed document.

Pin the direct dependency's exact version and the lowercase SHA-256 of the
installed JSON bytes, including the final LF. BSB 9.9.0 accepts stable versions
and numbered alpha, beta, rc and dev prereleases such as 11.3.0-beta.1.
Changing the version never updates the reviewed digest automatically.
Use `@betterportal/plugin-bsb` as `package` and `["BetterPortalConfigSchema"]`
as `schemas`. Refresh the pin explicitly when adopting a new artifact.

## Non-multipart request capacity

`betterportal.maxJsonBodyBytes` sets the host's encoded-byte bound for registered
non-multipart POST, PUT and PATCH bodies, including JSON and URL-encoded forms.
It defaults to 1 MiB. Configure it through the normal authorized BSB host
configuration, then restart the service:

```json
{ "betterportal": { "maxJsonBodyBytes": 67108864 } }
```

Only positive safe integers are accepted. The adapter validates and captures the
bound when routes register; request data and later configuration-object mutation
cannot select it. Nested `betterportal` configuration retains precedence over the
legacy flat configuration. This is a host setting, not tenant/app scoped service
configuration or a preview credential override.

The bound counts actual UTF-8 bytes, including base64 and JSON envelopes. It does
not change multipart, management/protocol endpoint, response or downstream client
limits. Owner validation and ingress limits still apply. For example, Cloud Run's
HTTP/1 request cap can reject a request that this host would accept. Verify the
complete production route before advertising larger owner capacity.
