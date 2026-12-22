# Embedded website implementation and verification

This is the agreed design for the website integration based on BetterPortal 11.2.1. The [website guide](../building/embedded-website.md) is the installation reference. The original 11.2.1 release predates these changes.

## Decisions

1. Keep the existing Embedded installation and full-page entry points. The shell identity stays `embedded`. Its synced renderer is `bootstrap5` for both document and inline views. Upgrade services that only supply the legacy renderer before switching. Re-sync after installation.
2. Use a public deployment-specific script and one bare current-page container. Resolve app context from the exact registered caller origin. Only use the Referer origin when Origin is absent. Reject ambiguity and missing context. Never trust a hostname as proof of the visitor's identity.
3. Return permitted templates and bindings through the private [discovery endpoint](../../spec/protocol.md#embedded-website-discovery). Keep role metadata server-side. The service remains the authority for each operation. Limit BP headers to scoped service requests and the exact theme discovery URL. Reject network redirects and handle declared navigation in the website coordinator.
4. Let the first primary container follow the website pathname and entire search string. Support dynamic parameters, local anchors, query changes, bookmarks, reload, Back, Forward and host-router cooperation. Leave unrelated website navigation alone. Component and fragment names select independent secondary views. Keep explicit route overrides out of the installation wizard.
5. Give each container a shadow root, scoped Bootstrap CSS with both palettes, a private pinned HTMX engine, local targets, a status region and an abortable lifecycle. Preserve validation and avoid mutation replay. Show a setup error for an extra primary. Document the boundary around document scripts, plugins and provider-specific flows.
   Use the same configured mode as the standalone shell. Let the website explicitly select light, dark, system or host inheritance per container. Apply changes without remounting views or fetching content.
6. Gate the app setup wizard by the exact manifest capability `theme.setup.embedded.v1`. Its right sidebar shows the selected website, installation checks, content options, copyable HTML, deployment guidance and links for manual verification. Ignore unknown versions. The theme maintainer owns capability upgrades in coordination with Config Manager.
7. Prewarm bundles at service startup. Start discovery, routing code, controls and styles in parallel. The service request can begin as soon as the route and session are available. Share work across mounts and defer distant items. Keep performance measurements separate from functional results.

## Verification and release

- Build the workspaces and run the Embedded package tests, BSB and Config Manager suites, optional component schema test, contract export checks and native type checks. Exercise the generated wizard, authenticated and anonymous discovery, direct service reads, scoped HTMX and SSE, the real Bootstrap login and Hello View renderers, and teardown.
- Run `node --import tsx themes/nodejs/embedded/tests/benchmark.ts 30` from the repository root with Playwright Chromium installed. Use fresh contexts, then repeat the same page warm. The loopback fixture uses three HTTP origins, 100 route descriptors, gzip, 100 ms delays on dynamic endpoints, 4× CPU throttling, and both 60 ms / 10 Mbps and 150 ms / 1.6 Mbps profiles. It samples two animation frames after the ready event and checks an actual control navigates. Aim for under 1 second p75 cold on the public page. Record signed-in timing separately.
- Before a production rollout, use a registered staging site with the real services and auth provider. Verify HTTPS, CDN behavior, direct deep links, account changes, storage policy, phone layouts, assistive technology and non-Chromium browsers. A local fixture cannot prove production latency, provider compatibility or deployment success.
- Deploy matching runtime assets and manifests before relying on the wizard. Avoid reusing a published package version for changed immutable assets. On rollback restore the prior shell package and manifest together, preserve cached clients' asset URLs, and remove or disable the loader on participating website templates. Changes to the marketing site or other tenants are separate rollouts.

## Local measurements

The Chromium fixture produced these p75 values in milliseconds over 30 runs per configuration during development. Cold starts use a fresh browser context with the server running. The returning visitor starts with a stored session. Real service latency, TLS negotiation, CDN behavior and host page scripts will change the result.

| Network profile | Visitor | Cold first usable view | Warm first usable view |
| --- | --- | ---: | ---: |
| 60 ms, 10 Mbps | Public | 456 | 352 |
| 60 ms, 10 Mbps | Public with discovery preload | 424 | 333 |
| 60 ms, 10 Mbps | Returning signed-in | 546 | 454 |
| 150 ms, 1.6 Mbps | Public | 946 | 553 |
| 150 ms, 1.6 Mbps | Public with discovery preload | 945 | 539 |
| 150 ms, 1.6 Mbps | Returning signed-in | 1,037 | 728 |

On the slower profile the public cold result fell from 1,123 ms to 946 ms after splitting the routing and controls downloads and preloading styles. Signed-in discovery requires an additional access check. Measure that path separately on staging before promising a sub-second experience.
