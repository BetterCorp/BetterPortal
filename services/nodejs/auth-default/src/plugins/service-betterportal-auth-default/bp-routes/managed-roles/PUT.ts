import * as av from "anyvali";
import { createHandler } from "../../.bp-generated/route-runtime.js";
import { managedScope, replaceManaged } from "../../../../managedRoles.js";
import { AuthError } from "../../../../identity.js";
export { title, description } from "./index.js";
export const operationId = "auth.managedRoles.replace";
export const menu = false;
export const auth = { required: true, callers: ["service" as const], permissions: [{ serviceId: "org.betterportal.auth.default", viewId: "auth.managedRoles", permissions: ["update" as const] }] };
export const apiContracts = [{ id: "auth.managedRoles.replace", title: "Replace managed role assignments", version: "1", capabilities: ["auth.managedRoles"], permissions: ["update"], modes: ["service" as const] }];
export const RequestSchema = av.object({
  prefix: av.string().minLength(2).maxLength(100),
  subject: av.string().minLength(1).maxLength(500),
  roles: av.array(av.string().minLength(1).maxLength(200)).maxItems(200)
}).unknownKeys("reject");
export const ResponseSchema = av.object({ changed: av.bool() });
export default createHandler({ request: RequestSchema, response: ResponseSchema }, async ctx => {
  ctx.responseHeaders?.set("Cache-Control", "no-store");
  const runtime = ctx.plugin.runtime;
  try {
    const { prefix, subject, roles } = RequestSchema.parse(ctx.request);
    const scope = { tenantId: ctx.tenant.id, appId: ctx.app.id };
    const access = managedScope(ctx, ctx.plugin.managedRoleGrants, runtime.isManagement(scope), prefix);
    return await replaceManaged(runtime.identity, await runtime.policy(access.scope), access, subject, roles);
  } catch (error) {
    if (!(error instanceof AuthError)) throw error;
    ctx.setStatus?.(error.status);
    return { changed: false };
  }
});
