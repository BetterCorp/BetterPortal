# BetterPortal service images

**Forgejo service images** builds linux/amd64 containers. It does not deploy. The registry prefix is `code.bettercorp.dev/bettercorp/betterportal-`. Every tag is the exact stable npm version, except the already published Config Manager backfill.

| Image suffix | Public package |
| --- | --- |
| config-manager | @betterportal/config-manager |
| auth-default | @betterportal/auth-default |
| auth-authress-io | @betterportal/auth-authress-io |
| auth-workos | @betterportal/auth-workos |
| bootstrap1 | @betterportal/theme-bootstrap1 |
| embedded | @betterportal/theme-embedded |
| hello-view | @betterportal/hello-view |
| docs-site | @betterportal/docs-site |

Docs Site includes signed Markdown from the user documentation sections. Plans and root-level audit files are excluded. The private registry application and Bootstrap 2 workspace are excluded even though they have service entrypoints. The Node framework and CLI, BSB plugin adapter, shared theme runtime, native SDKs and automation extensions ship as packages or source. The Python scaffold Dockerfile is for generated applications. None of these define an independent BetterPortal server image.

## Backfill and future releases

1. PRs test all eight images with local npm packs from the checked-out candidate, including Config Manager with isolated PostgreSQL. This allows BSB and its consumers to change together. The PR job has no registry credentials or publication step. The build compares the pinned Node parent with the requested BSB version before installation. The resolver rejects nested BSB packages and versions that differ from the runtime. The smoke test checks the entrypoint, installed packages, BSB plugin descriptors and schemas, and shared AnyVali resolution. From master, run **Forgejo service images** manually with **Publish** off for a rehearsal. Enable **Publish** only for the approved release. The 11.0.25 backfill excludes Config Manager and its linked retention tag `11.0.25-50677480280-1` is checked against its original digest before publication.
2. Only the historical 11.0.25 and 11.1.0 workflows use the frozen BSB 9.8.0 recipe in `backfill/`. Those immutable consumers still use authored override lists that 9.9 rejects. Select 11.1.0 only after 11.0.25 is complete. Publication requires all prior packages to be linked and readable. The manager must succeed before the other seven jobs start.
3. For subsequent stable signed tags, successful **Release** runs trigger the matrix on master. The default is build and test. Setting repository variable `FORGEJO_SIGNED_IMAGES=true` opts into future automatic publication through the production environment. An unrelated package build or branch push cannot deploy anything.

For publication, the source gate verifies the annotated tag, tested master commit, npm release and trigger SHA. Each image resolves a service-specific lock from the tested baseline in an empty context. Every BetterPortal tarball must match the signed release's version, gitHead and public npm integrity. The final image uses strict npm ci. An isolated smoke test starts the shipped entrypoint, checks the package, plugin, image labels and manifest, and requires three healthy probes. Services start in setup mode without tenant credentials. The manager uses disposable PostgreSQL.

## Receipts

The publisher refuses existing version tags. It downloads the manifest and all layers anonymously by digest and verifies the config against the tested bytes. Keep each version in Forgejo. The workflow requests 90 days of artifact retention on GitHub.

- The image job saves `resolved-lock.json` and `receipt.json` after a successful publication. The receipt records the release and workflow commits, full digest reference, platform and config digests, and lock hash. In this workflow `receipt.json` always contains `repositoryLinked: false` because verification is pending. This value says nothing about the actual Forgejo link.
- Only the association job’s `verified-receipt.json` with `repositoryLinked: true` confirms the link to BetterCorp/BetterPortal at verification time. Keep that file alongside the original receipt and lock.

### Recovery after a push

Never replace a published tag. Check the original run before taking action.

- **Image job failed or the receipt or lock is missing.** Stop and inspect the existing version, digest and run logs. For example, anonymous readback can fail after upload but before `receipt.json` is written. Without a retained receipt, the association job cannot verify the image. Escalate for independent verification. Do not retry publication or deploy this version.
- **Image job succeeded, its receipt and lock are retained, and only the association job failed.** [GitHub allows reruns for 30 days after the initial run](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs). If that window has closed or a rerun is unavailable, the retained receipt and lock alone cannot complete this procedure. Preserve the tag and send the run ID, digest and retained artifacts to the release owner for independent verification. Do not republish or deploy.

  Within the window, check the association error. [Forgejo 15](https://forgejo.org/docs/v15.0/user/packages/container/) tries repository linking only on first creation. For a missed link, use package **Settings → Link Repository → BetterCorp/BetterPortal** and confirm the same version under the mirror’s Packages tab. Choose **Re-run failed jobs** on the original run only if every failed job is an association check. If another image job also failed, stop and escalate to the release owner. The read-only job verifies the original run, receipt, lock, tag, digests and association before writing `verified-receipt.json`. If any digest or provenance differs, stop for investigation.

Verify worker pull access and continuity separately before any approved rollout.
