# Security review — 2026-12-15

Reviewed snapshot: `498dd8d` (11.0.24), on existing branch
`dot/BetterPortal-de0689439673`. This is a shallow checkout with no local master
reference. `gh api user --jq .login` reported no authentication, so remote master
freshness, GitHub review threads and live CI results could not be verified.
No GitHub app, publication, deployment or other account was used.

## Findings and changes

1. **High — generated Node clients could send credentials outside the configured service origin. Fixed in source; regenerate clients before rollout.**
   `framework/nodejs/src/contracts/view.ts:121` accepts a nonempty route path.
   Previously `framework/nodejs/src/cli/client.ts` resolved that contract-supplied
   path with `new URL` and attached both the bearer credential and runtime headers
   without checking the destination. Consequently contract shape validation did
   not establish credential destination trust. The generated request now checks
   the resolved origin, protocol and userinfo before resolving credentials
   (`client.ts:286`) and rejects redirects (`client.ts:297`), including redirects
   that might otherwise forward custom service authorization headers. This
   affects users executing generated clients from untrusted or compromised
   contracts; it is not evidence of a server-side authentication bypass.
   Defensive tests cover rejected destinations before credential callbacks and
   normal same-origin requests in `framework/nodejs/tests/clientCli.test.ts:111`.
   Existing generated clients need regeneration; a custom runtime fetch remains
   trusted application code and must honor the supplied request policy.

2. **Medium — Node dependency installation did not bind returned contracts to requested identity/version. Fixed in source.**
   The registry response was parsed as a `BpSchemaOutput`, then used to create
   configuration, cache and generated files without checking requested plugin
   identity or exact version. Short-name results were only TypeScript casts.
   Canonical AnyVali validation now covers package lists and package references;
   plugin IDs, exact versions and advertised package references must match
   (`framework/nodejs/src/cli/client.ts:145`, `client.ts:170`). Pinned short names
   resolve their exact version after catalog lookup. Local installation also
   checks version. Frozen legacy locks now check identity/version as well as
   digest (`client.ts:457`). Project/lock files use their canonical AnyVali schemas
   before lock fields become cache paths (`framework/nodejs/src/cli/project.ts:35`).
   This aligns Node with existing checks in
   `framework/python/betterportal/registry_client.py:45` and
   `framework/dotnet/BetterPortal.Tool/RegistryClient.cs`.
   Tests cover invalid project/lock input, rejected registry responses without
   generated files, successful matching responses and inconsistent frozen locks
   (`clientCli.test.ts:58`, `clientCli.test.ts:246`). A matching contract remains
   registry-supplied data, not proof of publisher authenticity; an existing frozen
   digest is the integrity anchor.

3. **Low — Node authoring downloads lack explicit response-size and total-time limits. Recommendation remains open.**
   `framework/nodejs/src/cli/client.ts:143` and
   `framework/nodejs/src/cli/publish.ts:8` consume remote JSON without application
   bounds; publish responses do likewise at `publish.ts:39`. This exposes the
   invoking developer/CI process to an oversized or stalled configured endpoint.
   Port the native registry client's bounded streaming/deadline policy and test
   cancellation, chunked responses and decompressed-byte limits. This is separate
   from the runtime's already bounded JWKS and raw request readers.

4. **Low — registry container builds are not reproducible from the root lock. Recommendation remains open.**
   `services/nodejs/registry/Dockerfile:1` defaults to a mutable image tag;
   lines 8–9 install dependencies without the workspace lock. Pin an approved
   image digest and build from locked workspace dependencies. `.dockerignore:1`
   excludes several state directories but not general credential filenames;
   add credential exclusions before copying developer-populated source trees.
   No actual embedded credential or base-image runtime user was verified.

## Prior material and current boundaries

- Compared focused Captain Memo references about PR118 installation trust and
  PR162 operation authorization with current code, security specifications,
  release notes and regression tests. No standalone prior security review was
  found in the checkout. Remote review bodies/history were unavailable.
- **First pairing is currently trust on first use.** Unlike the older PR118
  memory, `docs/operations/deployment.md:160` explicitly permits an unconfigured
  service to pair with a control plane. `plugins/nodejs/betterportal-bsb/src/service.ts:2565`
  checks an existing pin, but an unpaired instance can fetch a candidate's JWKS.
  `tests/setupBodyLimit.test.ts` in that plugin deliberately covers this behavior.
  A candidate's signature and service URL binding do not independently establish
  that the candidate is the owner's control plane. Restrict access during first
  pairing or configure `betterportal.controlPlaneUrl` beforehand. This is a
  significant deployment boundary, preserved as the explicit current policy.
- Protected user operations retain their own service/view/action baseline plus
  authored requirements (`framework/nodejs/src/runtime/auth/routePolicy.ts:24`;
  native equivalents in `authorization.py` and `RequestAuthorization.cs`). Root
  grants remain scoped to the management tenant/app. S2S identity alone grants
  no route access; enabled bindings, grants, tenant/app, target and caller mode
  are checked. Delegated requests additionally require user authority.
- PR162's full-operation-auth correction is present in native sync builders:
  `framework/python/betterportal/sync.py:37` and
  `framework/dotnet/BetterPortal/ControlPlaneSync.cs:64`. Raw management endpoints
  have separate access control registered before their handlers
  (`services/nodejs/admin/config-manager/src/plugins/service-betterportal-config-manager/index.ts:464`).
- Canonical AnyVali documents describe and validate data; they are not permission
  grants, origin allowlists or a sandbox. `JsonObjectSchema` permits JSON data
  without proving it is a meaningful application schema. Publication rejects
  loose wire schemas in `framework/nodejs/src/runtime/jsonSchema.ts`; plugin and
  generated-registry imports execute local application code (`cli/contract.ts:92`,
  `runtime/generatedRegistry.ts:24`) and must remain trusted build inputs.
- Node's lock resolves AnyVali **1.2.0** (`package-lock.json:2283`), while native
  manifests pin **1.1.7**. Current cross-runtime conformance is therefore essential;
  older release notes describing 1.1.6 are not proof of current compatibility.
- Node config persistence/redaction uses top-level descriptor
  `visibility: "secret"` (`runtime/configStore.ts:173`,
  `runtime/serviceConfig.ts:90`). Do not assume a nested AnyVali sensitive marker
  alone activates this Node policy. Native settings additionally traverse native
  sensitive markers. Keep descriptors consistent and verify nested-secret parity
  before introducing new sensitive shapes. Preview configuration uses a separate
  authenticated encryption envelope and confers no management authority.
- Authentication code reviewed includes RS256 algorithm/purpose/scope checks,
  configured JWKS lookup, service bindings, first-admin registration, login rate
  limits and password hashing. No additional confirmed bypass was established
  through this static review. This is not a full provider or deployment audit.
- CI uses pinned action revisions, read-only default build permissions and
  job-scoped release OIDC. Production workflow-run deployment checks push/success
  conditions rather than accepting arbitrary PR completion. CodeQL currently
  covers JavaScript/TypeScript only (`.github/workflows/codeql.yml:25`); native
  dependency/security scanning should complement conformance tests.

## Verification and delivery limits

- **Passed:** 30 dependency-free preview-action, deployment, release-versioning
  and workspace-runner tests. Used a workspace `TMPDIR` because `/tmp` is absent.
- **Passed:** isolated execution of the actual production TypeScript client
  emitter, stripped with Node's built-in TypeScript support: three destination
  rejections before credentials and one successful same-origin request with
  redirects denied. No network request was made. This does not replace the full
  framework test suite.
- **Passed:** Node syntax checks on all three changed TypeScript files;
  `git diff --check`.
- **Unavailable:** new/full framework tests (`tsx` absent), TypeScript build
  (`tsc` absent), repository lint (only incompatible global ESLint 6.4.0 exists).
  Offline npm installation had no cached tarballs; online installation and live
  audit failed DNS resolution with `EAI_AGAIN`. The offline audit's zero result
  is not a current advisory assessment and is not counted as a pass.
- **Unavailable:** Python conformance (AnyVali and httpx absent), .NET checks
  (SDK absent), Go checks (trimmed binary has no GOROOT), PHP tests (Composer
  autoloader absent). PHP stopped before the second command. Containers,
  PostgreSQL integration, browser tests, native packaging and CodeQL were not run.
- Changed files: this report, `framework/nodejs/src/cli/client.ts`,
  `framework/nodejs/src/cli/project.ts`, and
  `framework/nodejs/tests/clientCli.test.ts` (six added tests).
- **Signed commit blocked:** Git has no configured author identity or signing
  key; `git var GIT_AUTHOR_IDENT` fails. No unsigned commit or replacement
  identity was created. Changes remain reviewable on the existing Dot branch.
  The pre-existing untracked `.claude` file was preserved. Nothing was published.
