# Easy1 service inventory

`services.json` identifies the seven existing runtime services. The adjacent inline Dockerfiles and pointer-based script are historical references. Do not trigger these builds, change shared version pointers or use the old rollback path.

GitHub builds and tests [service images](../service-images/README.md) independently of a deployment. The legacy workflow now offers only a manual, read-only access check. Neither package releases nor image publication call deployment webhooks.

A rollout requires separate approval. Use the verified Forgejo digest receipt, confirm worker pull access, preserve configuration and data, and verify a healthy recovery path. Verify every Config Manager task and public readiness before changing dependent services.
