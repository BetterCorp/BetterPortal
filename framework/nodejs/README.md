# BetterPortal Framework for Node.js

See [route authoring](../../docs/building/route-authoring.md#nodejs) for Node.js setup
and [Routes and views](../../docs/building/routes-and-views.md) for the full reference.

This package is the BetterPortal v10 core library for Node.js.

It provides:

- strict platform contracts
- observability contracts
- media type negotiation helpers
- view and manifest builders
- tenant/app resolution helpers

The framework package does not implement auth, theme, BSB integration, or business logic directly. Those live in separate packages.

## Public HTTP errors

Use `publicError` when a caller can act on a known failure. It throws immediately,
so typed handlers keep their success schema. Both direct routes and handlers
registered through generated route metadata use the package-root export.

```ts
import { createBetterPortalApp, publicError } from "@betterportal/framework";

const app = createBetterPortalApp();
app.get("/registration", () =>
  publicError(409, "registration.closed", "Registration has closed."));
```

After running `bp-codegen`, a route method can import the same helper alongside
its context-aware factory. Adjust the relative path for your route directory.

```ts
// POST.ts
import * as av from "anyvali";
import { createHandler, publicError } from "../.bp-generated/route-runtime.js";

export const operationId = "profile.validate";
export const title = "Validate profile";
export const description = "Checks the display name.";
export const auth = { required: false, permissions: [] };
export const RequestSchema = av.object({ name: av.string() });
export const ResponseSchema = av.object({ accepted: av.bool() });

export default createHandler({ request: RequestSchema, response: ResponseSchema }, ctx => {
  if (!ctx.request.name.trim()) {
    publicError(422, "profile.name_required", "Enter a display name.");
  }
  return { accepted: true };
});
```

Choose a stable dotted code of at most 96 ASCII characters. Each segment starts
with a letter and may contain letters, digits, underscores and hyphens. Use a
400–599 status and nonblank, single-line plain text up to 256 UTF-16 code units.
Keep diagnostics, exception text and upstream bodies out of the message.
Invalid arguments follow the generic failure path.

The second example returns HTTP 422 with this JSON body.

```json
{"error":"Enter a display name.","publicError":{"code":"profile.name_required","message":"Enter a display name."}}
```

The HTTP status is authoritative. Existing validation responses retain their
`error` and `issues` fields. Returning a raw `Response` or calling `ctx.setStatus`
continues to use the existing response path. Buffered stream handlers use the same
HTTP error responses. Once SSE or NDJSON starts, failures use a terminal error
frame with the existing stream error code and no change of HTTP status.

HTML requests get the escaped public message and code. To customize this markup,
export `renderPublicError` on the matching status view. Keep the method's existing
`render` function and its response-schema input. Add this export beside it, for example
in `POST.422.tsx`, then rerun `bp-codegen`.

```tsx
import type { PublicErrorView, ViewRenderContext } from "@betterportal/framework";

export function renderPublicError(data: PublicErrorView, _ctx: ViewRenderContext) {
  return <p role="alert">{data.message} ({data.code})</p>;
}
```

The optional callback receives only `status`, `code` and `message` plus the usual
view context. Use escaped JSX children. Ordinary `ctx.setStatus` responses still
call `render`. H3 `HTTPError` exceptions retain intentional 4xx/5xx statuses and
protocol headers such as `Allow`, `Retry-After` and `WWW-Authenticate`. Clients
receive standard text for those exceptions. Only `publicError` opts into
caller-facing text.

Regenerate TypeScript clients to catch `BPClientError` from the generated module.
It extends `Error` and carries `status`, optional `code` and `publicMessage`.
Python exposes `ClientError.status`, `.code` and `.public_message`. .NET exposes
`ClientException.Status`, `.Code` and `.PublicMessage`. Only ordinary JSON failures
of at most 4096 bytes with a valid explicit pair and matching legacy string
supply public fields. Clients allow up to one second for these optional details,
subject to any earlier request deadline. A timeout preserves the received HTTP
status. Handle missing fields with standard text. To relay a
known failure across a service boundary, explicitly approve it in the handler.

```ts
// BPClientError and saveProfile come from the same generated client module.
try {
  return await saveProfile(runtime, input);
} catch (error) {
  if (error instanceof BPClientError && error.status === 409 &&
      error.code === "profile.name_taken" && error.publicMessage) {
    publicError(error.status, error.code, error.publicMessage);
  }
  throw error;
}
```
