# Automation Integrations

BetterPortal exposes a lightweight discovery path for automation tools:

1. Automation plugin receives a tenant/theme URL.
2. It reads `GET <tenantUrl>/.well-known/bp/ai.json` or `GET <tenantUrl>/.well-known/bp/public`.
3. If `configManagerUrl` was not supplied manually, it uses the discovered `configManagerUrl`.
4. For readable instructions, it reads `GET <configManagerUrl>/.well-known/bp/automation/llms-api.txt?tenantUrl=<tenantUrl>`.
5. For structured actions, it reads `GET <configManagerUrl>/.well-known/bp/automation/catalog?tenantUrl=<tenantUrl>`.

Themes also expose `GET <tenantUrl>/llms.txt` and HTML discovery tags:

- `<link rel="llms" href="/llms.txt">`
- `<link rel="alternate" type="application/json" title="BetterPortal AI manifest" href="/.well-known/bp/ai.json">`
- `<meta name="betterportal:ai-manifest" content="/.well-known/bp/ai.json">`

The app hostname provides task-specific documents without making `/llms.txt` large:

- `/llms-api.txt` - authentication, service origins, live schemas, and the expanded Config Manager API guide.
- `/llms-dev.txt` - protocol, registry, typed-client, and language guidance.
- `/llms-ui.txt` - active-theme guides, skills, examples, and templates.
- `/llms-drop.txt` - full local export for skill imports or tools that cannot fetch individual paths. Includes all four guides, theme resources, AI metadata and theme schemas, each with its full source URL. The header gives framework/theme/protocol versions, UTC export time and expiry. Linked service schemas retain their own URLs and must be refreshed on version or configuration changes. See [the export contract](../spec/ai.md#7-full-llm-drop).
- `/.well-known/bp/resources` - machine-readable index of the active shell's public developer resources.

The catalog is read-only and action-focused. It returns tenant/app ids, services, cached config schemas, and cached service view/action metadata from config-manager. Config-manager does not fetch services server-side; services must sync their manifests through control-plane sync/poll. Synced action metadata includes service path, methods, renderability, permissions, role hint, chrome, dependencies, JSON schemas, raw/API-only status, M2M API contracts/requests, and demo scenarios when the service declares them.

For app management tasks, automation clients should read `GET <configManagerUrl>/.well-known/bp/management`, then use the `/.well-known/bp/manage/*` endpoints or the discovered management app URL. Platform admin is operator-only and must not be used for user-owned tenant/app tasks.

BetterPortal response headers are part of the client contract:

- `BP-SetHeader` stores a named BP header until its expiry.
- `BP-RemoveHeader` removes a stored BP header.
- Later BP API/action calls should send the current live BP headers for the target service/app context.

`Referer` and `Origin` help config-manager resolve tenant/app context, but explicit discovered URLs, `tenantUrl`, `appId`, and BP headers are preferred when available.

Initial package scaffolds live under `automations/`:

- `automations/shared/` - shared zero-dependency discovery client.
- `automations/node-red/` - Node-RED node scaffold.
- `automations/n8n/` - n8n node scaffold.
- `automations/zapier/` - Zapier app scaffold.

## Webhooks

A webhook belongs to a publisher in one tenant. An app user can manage only their own targets in that app. A global administrator can register a tenant-wide target or an app target in Config Manager. Config Manager stores the registrations and distributes them to the publisher. The publisher validates, queues, signs and sends each delivery and keeps its own history.

### Manage your subscriptions

Use the publishing service's origin, an app **access token**, and the installed service or activation ID. Anonymous access is denied. A target ID does not grant access. A different owner, app or auth service cannot read your history or edit your subscription.

```sh
base="$PUBLISHER/.well-known/bp/webhooks"
scope="appId=$APP_ID&serviceId=$SERVICE_ID"
curl -fsS -H "Authorization: Bearer $ACCESS_TOKEN" "$base/events?$scope"
curl -fsS -H "Authorization: Bearer $ACCESS_TOKEN" -H "Content-Type: application/json" \
  -d '{"eventId":"client.changed","url":"https://receiver.example/events","permissions":[]}' \
  "$base/targets?$scope"
```

Save the returned signing secret securely at creation. Subsequent reads omit it. Use the same authorization header and query parameters for each operation. To request fewer history entries, append `&limit=20` to the query string.

| Method and path under `/.well-known/bp/webhooks` | Result |
| --- | --- |
| `GET /events` | Available events and public payload schemas |
| `GET /targets` | Your targets, including disabled ones |
| `POST /targets` | New subscription to one event at a public HTTPS URL |
| `PATCH /targets/{id}` | Change `url`, `permissions` or `enabled` |
| `DELETE /targets/{id}` | Remove the registration |
| `GET /targets/{id}/status` | Queue depth, last attempt and next attempt |
| `GET /targets/{id}/deliveries` | Recent attempts, newest first |
| `POST /targets/{id}/test` | Send a signed test from the publisher |

A new registration becomes available for delivery and diagnostics after the service syncs. Check the target list for registration state. A delivery attempt can fail independently of that state.

### Choose how much data to send

The app role needs the publisher's `webhook` grant. The publisher can require additional grants for an event. Omit `permissions` at creation to cap the target at your current grants. Pass a smaller list to exclude sensitive data. The example uses `[]` for an event with no required grants. You cannot include permissions you lack. The service intersects the cap with the owner's current permissions, so a later promotion does not expand the target automatically.

Both switches default to on. Turning off tenant webhooks disables every registration in the tenant. Turning off user webhooks in one app disables only its user registrations. You can list and delete disabled targets, but enabling one while its switch is off is denied. Restoring a switch leaves the affected targets disabled until individually enabled.

### Publish a typed event

In a Node service, put permission definitions and events on the service manifest. Use an internal AnyVali schema for the producer. Declare a permission on the object field that needs protection.

```ts
import * as av from "anyvali";
import { permission, toJsonSchemaDocument } from "@betterportal/framework";

const client = av.object({
  id: av.string(),
  balance: permission("client.finance", av.int()),
  note: permission("client.notes", av.optional(av.string()))
});

const eventConfig = {
  permissions: [
    { id: "client.finance", title: "Balances", description: "Read balances", defaultRoles: [] },
    { id: "client.notes", title: "Notes", description: "Read client notes", defaultRoles: [] }
  ],
  webhooks: [{
    id: "client.changed",
    title: "Client changed",
    payloadSchema: toJsonSchemaDocument(client)
  }]
};
```

Spread `eventConfig` into the manifest definition. Approve the publisher's `auth.users.check` M2M request to the app's selected auth service for user subscriptions. Emit from a handler with a stable domain event ID.

```ts
await ctx.webhook?.("client.changed", { id: "42", balance: 800 }, {
  idempotencyKey: changeId, strict: true
});
```

The producer must supply `balance`. The recipient can receive just `{"id":"42"}`. The public schema allows both protected fields to be absent. The producer may omit `note` because its inner schema is optional. The same field helper works on API response objects. Use `ctx.can?.("client.finance")` for local checks and `BP_Permission` with `ctx`, `permission`, `children` and an optional `fallback` for presentation. Check which records a user may access in your application code.

An event's optional async `prepare(subscriber, payload)` receives a copy for each recipient. Use `subscriber.can(key)` and return a valid payload, or return `undefined` to skip this recipient. Keep sensitive output on annotated fields. In BSB jobs use `this.emitWebhook(eventId, payload, { tenantId, appId, idempotencyKey })`. The default handler logs enqueue failures. Use `strict: true` to receive the error and retry with the same key. A successful enqueue does not confirm HTTP delivery.

### Receive and retry

Verify `X-BP-Webhook-Envelope-Signature` against the timestamp and exact body as described in the [wire contract](../spec/webhooks.md). Deduplicate by `X-BP-Webhook-Id` and return a 2xx response after accepting the event. Delivery is at least once. After a failed attempt the service waits 1, 5, 10, 15 and 30 minutes, then 1, 6, 12 and 24 hours. Existing targets with a smaller `maxAttempts` stop earlier. The last unsuccessful attempt marks that delivery failed. Each target has its own queue.

See [deployment](operations/deployment.md#webhook-storage-and-upgrades) for persistent storage and replicas. The Node-RED, n8n and Zapier trigger adapters remain scaffolds.
