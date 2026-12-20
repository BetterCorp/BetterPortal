# Config Manager 11.0.25 image

This repair builds one linux/amd64 image from the published npm packages for signed tag `v11.0.25`. The tag, commit, successful master CI, publication run and inventory are checked together. The lockfile pins the npm archives. The parent digest matches the tested Node 9.7.5 service-base image. The installed BSB library is 9.7.9.

PRs and manual runs with **Publish** off test the shipped entrypoint on an isolated network with disposable PostgreSQL. They also validate the six public 11.0.24 peer manifests. The workflow never calls Easy1 or changes the shared release pointers.

## Publication

1. Have the registry owner confirm a private, retained Forgejo package at `code.bettercorp.dev/bettercorp/betterportal-config-manager` and grant its publisher write access. Set the production variable `CONFIG_MANAGER_PRIVATE_PROBE` to an existing non-sensitive probe image in that package by full `@sha256` reference. This bootstrapping step must be completed separately. A probe does not establish rollback availability.
2. Run **Config Manager 11.0.25 image** on master with **Publish** enabled through production review. The workflow checks anonymous denial and authenticated visibility, then pushes the tested image under a unique retention tag and verifies the registry manifest and pull by digest.
3. Retain the tag in Forgejo. Download `receipt.json` from the run within 90 days. The artifact records the digest and test evidence. Registry retention and worker access must be verified separately.

## Handoff

Before changing Easy1, verify the intended worker can pull the receipt's exact digest with read-only permissions. Record the current config, four healthy tasks, the six peer inventories and the database recovery plan. Confirm an approved way to keep the healthy service available if cutover fails. A previously built image with the same version is insufficient to claim rollback.

Use only the Config Manager Docker Image source and the receipt's digest. Check all four replacement slots against that digest, verify three consecutive healthy 11.0.25 responses and confirm unchanged peer task IDs and images. Stop on any failure. Do not run the seven-service deployment workflow for this repair.
