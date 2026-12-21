import * as av from "anyvali";
import { createHandler } from "../../.bp-generated/route-runtime.js";
import { managedScope, listManaged } from "../../../../managedRoles.js";
import { AuthError } from "../../../../identity.js";
export { title, description } from "./index.js";
export const operationId = "auth.managedRoles.list";
export const menu = false;
export const auth = { required: true, callers: ["service" as const], permissions: [{ serviceId: "org.betterportal.auth.default", viewId: "auth.managedRoles", permissions: ["read" as const] }] };
export const apiContracts = [{ id: "auth.managedRoles.list", title: "List managed role assignments", version: "1", capabilities: ["auth.managedRoles"], permissions: ["read"], modes: ["service" as const] }];
export const cacheHints = { ttlSeconds: 0, varyBy: [] };
export const QuerySchema = av.object({ prefix: av.string().minLength(2).maxLength(100), after: av.optional(av.string().minLength(1).maxLength(8192)) }).unknownKeys("reject");
export const ResponseSchema = av.object({
  rows: av.array(av.object({ subject: av.string(), roles: av.array(av.string()) })), next: av.nullable(av.string())
});
export default createHandler({ query: QuerySchema, response: ResponseSchema }, async ctx => {
  ctx.responseHeaders?.set("Cache-Control", "no-store");
  const runtime = ctx.plugin.runtime;
  try {
    const { prefix, after } = QuerySchema.parse(ctx.query);
    const scope = { tenantId: ctx.tenant.id, appId: ctx.app.id };
    const access = managedScope(ctx, ctx.plugin.managedRoleGrants, runtime.isManagement(scope), prefix);
    return await listManaged(runtime.identity, access, after);
  } catch (error) {
    if (!(error instanceof AuthError)) throw error;
    ctx.setStatus?.(error.status);
    return { rows: [], next: null };
  }
});
