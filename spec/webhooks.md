# Webhooks

## Scope and ownership

A publisher declares each event once in `manifest.webhooks[]`. An event includes a stable `id`, a `title`, a portable AnyVali `payloadSchema`, optional `description` and optional required `permissions`. A service may prepare a payload asynchronously for an individual subscriber. The callback stays in the service. Only the public schema is published.

Each target binds one tenant, publisher installation or shared activation, event, public HTTPS destination and signing secret. An app target also names an app in that tenant. A tenant target can match any app served by that installation in the tenant. A user target additionally binds the verified access token subject and app auth service. Only a global administrator can register a target without an owner. A caller MUST NOT supply its identity or expand its scope through the request body.

Config Manager owns the registration and sends scoped targets to their publisher during configuration sync. The service MUST evaluate the tenant, app when present, event, target revision, owner status when applicable and grants before releasing data. Missing, stale or unverifiable authorization cannot authorize a send. Authenticated owners can list and delete their own disabled targets. A different owner receives a 404 for an individual target. An app without a selected auth service has no user webhook API.

## Permissions

The app's BP roles grant service-specific permissions, including `webhook`. A user needs this grant to subscribe. The requested target permissions MUST be a subset of the owner's grants for this installation. Omission at creation captures that upper bound. An empty array grants no optional data. Administrator-created targets require an explicit list. Every permission in an event's required list must be present. Delivery for a user target uses the intersection of its cap and the verified owner's grants. An unknown or inactive user receives no grants.

Object properties may carry AnyVali `metadata.bpPermission`. The service validates the producer against its internal schema before omitting unauthorized fields. The published schema makes those properties optional. The consumer must accept omission without restoring a default. Field filtering applies independently to each recipient. Application code remains responsible for record ownership and for data in raw or manually rendered responses.

## Registration and diagnostics

The publisher exposes `/.well-known/bp/webhooks`. User requests carry an app access bearer and `appId` and `serviceId` query parameters. The service and Config Manager verify the caller independently. Registry calls use the corresponding endpoints below `/.well-known/bp/manage/webhooks` or the global administrator endpoints below `/.well-known/bp/admin/webhooks`.

| Operation | Contract |
| --- | --- |
| `GET /events` | List permitted event declarations |
| `GET /targets` | List visible registrations without signing secrets |
| `POST /targets` | Supply `eventId`, `url` and optional `enabled` and `permissions`. Admin requests also supply scope and must include permissions. The 201 response includes the secret once. |
| `PATCH /targets/{id}` | Update destination, grants or enabled state within the same scope |
| `DELETE /targets/{id}` | Remove the registration |
| `GET /targets/{id}/status` | Publisher queue and last delivery status |
| `GET /targets/{id}/deliveries` | Publisher attempt history without payloads or receiver response bodies |
| `POST /targets/{id}/test` | Publisher sends a signed test with `{"test":true}` as the payload |

Diagnostics and test calls go directly to the publisher. A global administrator requests a 60-second signed ticket using `POST /.well-known/bp/admin/webhooks/targets/{id}/ticket` and an `action` of `webhook.read` or `webhook.test`. The administrator sends the ticket in `X-BP-Webhook-Ticket`. Check the issuer, audience, tenant, target binding, expiry and action. Never forward a global administrator's access token to the service.

## Delivery

The publisher sends an HTTP POST with a JSON envelope containing `id`, `tenantId`, optional `appId`, `serviceId`, `eventId` and `payload`. The delivery ID is stable across retries. The headers `Idempotency-Key` and `X-BP-Webhook-Id` identify that delivery. `X-BP-Webhook-Event` gives the event ID. `X-BP-Webhook-Timestamp` is a UTC timestamp for that attempt.

For `X-BP-Webhook-Envelope-Signature`, compute HMAC-SHA256 with the signing secret as UTF-8 text over the timestamp header, a literal period and the exact request body bytes. The header value is `sha256=` followed by lowercase hexadecimal. Verify before processing, enforce a timestamp tolerance and deduplicate by delivery ID. The legacy `X-BP-Webhook-Signature` is retained for compatibility.

A 2xx response completes delivery. A new target allows ten attempts. For existing registrations use the smaller of `maxAttempts` and ten, counting the initial POST. After the initial failure, successive delays are 1, 5, 10, 15, 30, 60, 360, 720 and 1440 minutes. Stop after the last failed attempt. Each target has independent backoff. Workers coordinate through a private durable service queue and must recover interrupted claims. An uncertain HTTP outcome can produce duplicate delivery. Configuration changes invalidate obsolete queued work. Rechecking authorization cannot add previously withheld fields.
