# BetterPortal combined registry

The private image serves the BSB catalog on port 3210 and BetterPortal
contracts on 3211. Both use the same persistent `/mnt/temp` volume.
Keep the image outside the public service matrix and the workspace out of
npm publication. A working contract endpoint alone cannot establish that
BSB registration works.

## Build and verify in isolation

1. Build on a trusted GitHub runner from the approved, signed commit. Use
   `docker build --platform linux/amd64 -f services/nodejs/registry/Dockerfile .`
   from the repository root. The recipe uses the pinned plain Node parent,
   the workspace lock and `@bsb/registry` 10.0.0. It installs no packages at
   startup. Record the source, lock hash, parent digest and image ID.
2. Use an isolated network and a new test volume. Supply distinct synthetic
   `BP_REGISTRY_TOKEN` and `BP_COMMUNITY_REGISTRY_TOKEN` values of at least
   16 non-whitespace characters at runtime. The default BSB reader takes
   YAML literally. Startup resolves only those two bindings and writes
   private JSON in container-local `/dev/shm` as the service user. Keep
   that memory filesystem writable and ephemeral. Keep publisher credentials
   out of image layers, arguments, logs and receipts.
3. Require both `/health` responses to pass `node /home/bsb/health.mjs`.
   Register an actual generated plugin with its full license through the
   authenticated BSB endpoint. Read back its version, license and config
   schema. Publish the corresponding synthetic BP contract with the matching
   namespace credential and verify the versioned schema on 3211. Inspect
   existing records after a restart. Retain the 256-character BSB limit.
   Never truncate a license or alter a published artifact to fit an older server.
4. After separate approval, publish only the tested bytes to a confirmed
   **private** Forgejo package. Verify anonymous access is denied and the
   intended worker can pull the exact digest. Record the index, amd64
   manifest and config digests. Easy1 must use that Docker Image digest
   without source builds, startup plugin installs or deployment webhooks.

## Coordinated cutover and recovery

- Before any live change, verify the existing identities, mounts, ingress,
  release digests and trusted rollback images. Quiesce registry writes,
  catalog imports and Vault profile edits together. Keep a consistent
  snapshot of the entire registry volume, Vault PostgreSQL data and separate
  audit database if configured. Retain profile bindings, key versions and
  access to the matching protected master and audit keys separately.
- Restore copies on isolated storage with no public ingress or outbound
  callbacks. Check the catalog, immutable BP contracts, ownership and
  access records. Verify that encrypted deployments resolve, old lists
  confer no grants and a catalog change withdraws previous consent.
  Record counts and integrity checks without logging secrets.
- Upgrade the combined registry as a single writer, preserving both routes
  and data mounts. Check both endpoints, ordinary authenticated operations
  and prior records. Upgrade Vault and its loaders before importing marked
  consumers. Follow the [preview migration](../../../docs/operations/preview-environments.md#bsbvault-provisioning-and-migration)
  for isolated caches and fresh per-plugin review.
- If any check fails, stop new writes and isolate the new instances.
  Restore the previous matching images, config, registry volume, Vault
  databases and key versions together. Reconcile any newer writes before
  switching traffic back. Verify both ports and old bindings again.
- Before tagging BetterPortal, verify the registry used by the release
  accepts the complete generated licenses and config schemas. Registration
  runs after npm publication and must succeed before Forgejo builds images.
  Separate BSB catalog backfills need not delay a compatible BP release.
  Do not republish npm packages or move tags.

Published BP versions are immutable. Repeating an identical contract is
idempotent. Changing a version or its plugin identity returns a conflict.
