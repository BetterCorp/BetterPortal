# Config Manager 11.0.25 image

This repair builds one linux/amd64 image from the published npm packages for signed tag `v11.0.25`. The tag, commit, successful master CI, publication run and inventory are checked together. The lockfile pins the npm archives. The parent digest matches the tested Node 9.7.5 service-base image. The installed BSB library is 9.7.9.

PRs and manual runs with **Publish** off test the shipped entrypoint on an isolated network with disposable PostgreSQL. They also validate the six public 11.0.24 peer manifests. The workflow never calls Easy1 or changes the shared release pointers.

## Publication

1. After approval, run **Config Manager 11.0.25 image** on master with **Publish** enabled. This publishes publicly to `code.bettercorp.dev/bettercorp/betterportal-config-manager` using the existing Forgejo publisher. No deployment credentials are required. The workflow retains a unique tag, verifies the digest and downloads all image layers anonymously into an empty directory.
2. On first creation, [Forgejo 15](https://forgejo.org/docs/v15.0/user/packages/container/) uses the OCI source label to link [BetterCorp/BetterPortal](https://code.bettercorp.dev/BetterCorp/BetterPortal). CI checks the published package version’s repository association. If the check fails after upload, inspect the existing package and use **Settings → Link Repository → BetterCorp/BetterPortal** if needed. Confirm the same tag appears under the mirror’s Packages tab and verify the version API’s repository field before handoff. Publishing another tag does not retry automatic linking.
3. Keep the tag in Forgejo and confirm retention with the package owner. Download `receipt.json` within 90 days. A receipt with `repositoryLinked: false` records the verified image while the link still needs confirmation. Registry retention and worker access must be verified separately.

## Handoff

Before changing Easy1, verify the intended worker can pull the receipt's exact digest with read-only permissions. Record the current config, four healthy tasks, the six peer inventories and the database recovery plan. Confirm an approved way to keep the healthy service available if cutover fails. A previously built image with the same version is insufficient to claim rollback.

Use only the Config Manager Docker Image source and the receipt's digest. Check all four replacement slots against that digest, verify three consecutive healthy 11.0.25 responses and confirm unchanged peer task IDs and images. Stop on any failure. Do not run the seven-service deployment workflow for this repair.
