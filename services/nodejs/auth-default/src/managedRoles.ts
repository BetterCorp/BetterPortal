import type * as av from "anyvali";
import type { RouteHandlerContext } from "@betterportal/framework";
import { AuthError, type IdentityService, type IdentityPolicy, type Session, type User } from "./identity.js";
import { assignmentPageSize, type Scope, type RecordValue } from "./storage.js";

import type { ManagedRoleGrant } from "./managedRoleConfig.js";
type Grant = av.Infer<typeof ManagedRoleGrant>;
type Caller = Pick<RouteHandlerContext, "callerMode" | "serviceCaller"> & {
  tenant: { id: string; active: boolean };
  app: { id: string; tenantId: string; auth?: { serviceId: string } };
};
type Assignment = { id: string; roles: string[]; initialized: boolean };

export function managedScope(ctx: Caller, grants: readonly Grant[], management: boolean, expectedPrefix: string) {
  const caller = ctx.serviceCaller;
  const scope = { tenantId: ctx.tenant.id, appId: ctx.app.id };
  if (management !== false || ctx.callerMode !== "service" || !caller || caller.tokenType !== "service"
    || !ctx.tenant.active || ctx.app.tenantId !== scope.tenantId || !ctx.app.auth?.serviceId
    || caller.aud !== ctx.app.auth.serviceId || caller.iss !== caller.sub || caller.tenantId !== scope.tenantId || caller.appId !== scope.appId || !expectedPrefix) {
    throw new AuthError("Role management unavailable.", 403);
  }
  const matches = grants.filter(g => g.tenantId === scope.tenantId && g.appId === scope.appId
    && g.sourceServiceId === caller.sub && g.bindingId === caller.bindingId);
  if (matches.length !== 1 || matches[0].prefix !== expectedPrefix) throw new AuthError("Role management unavailable.", 403);
  const { prefix } = matches[0];
  if (grants.some(g => g.tenantId === scope.tenantId && g.appId === scope.appId && g.sourceServiceId !== caller.sub
    && (prefix.startsWith(g.prefix) || g.prefix.startsWith(prefix)))) throw new AuthError("Overlapping role ownership.", 403);
  return { scope, prefix, caller };
}

type Access = ReturnType<typeof managedScope>;

function initialized(value: RecordValue | undefined): value is Assignment {
  return value?.initialized === true && Array.isArray(value.roles) && value.roles.every(role => typeof role === "string");
}

/** Scan one page even when no subjects match. Never expose an unrelated subject as the cursor. */
export async function listManaged(identity: IdentityService, { scope, prefix, caller }: Access, after?: string) {
  const context = JSON.stringify(["managed-roles-v1", scope.tenantId, scope.appId, caller.aud, caller.sub, caller.bindingId, prefix]);
  let cursor: string | undefined;
  if (after !== undefined) {
    try {
      const payload = identity.cipher.decrypt(after);
      if (!payload.startsWith(context)) throw new Error();
      cursor = payload.slice(context.length);
    } catch { throw new AuthError("Invalid assignment cursor.", 400); }
  }
  const page = await identity.storage.assignmentPage(scope, cursor);
  const rows = [];
  for (const assignment of page.slice(0, assignmentPageSize)) {
    if (!initialized(assignment) || assignment.roles.includes("*")) continue;
    const roles = assignment.roles.filter(role => role.startsWith(prefix));
    if (roles.length) rows.push({ subject: assignment.id, roles });
  }
  const next = page.length > assignmentPageSize
    ? identity.cipher.encrypt(context + page[assignmentPageSize - 1].id) : null;
  return { rows, next };
}

export async function replaceManaged(identity: IdentityService, policy: IdentityPolicy, access: Access, subject: string, roles: string[]) {
  const { scope, prefix, caller } = access;
  const desired = [...new Set(roles)].sort();
  if (desired.some(role => !role.startsWith(prefix) || !policy.allowedRoleIds.includes(role))) {
    throw new AuthError("Role outside the approved catalogue.", 403);
  }
  const dir: Scope = { ...scope, appId: policy.isolation === "app" ? scope.appId : "" };
  return identity.storage.transaction(scope, async tx => {
    const user = await tx.get<User>("user", subject, dir);
    const current = await tx.get<Assignment>("roles", subject, scope);
    if (!user || user.tenantId !== dir.tenantId || user.appId !== dir.appId || !initialized(current)) throw new AuthError("App membership unavailable.", 404);
    if (user.bootstrapAdmin || current.roles.includes("*") || (user.enabled !== true && desired.length)) {
      throw new AuthError("Protected or disabled account.", 403);
    }
    const before = current.roles.filter(role => role.startsWith(prefix)).sort();
    if (before.length === desired.length && before.every((id, i) => id === desired[i])) return { changed: false };
    const remaining = current.roles.filter(role => !role.startsWith(prefix));
    await tx.put("roles", scope, { ...current, roles: [...remaining, ...desired] });
    // Refresh sessions are scoped to this app, even with a tenant-wide directory.
    if (before.some(role => !desired.includes(role))) {
      const now = Date.now();
      for (;;) {
        const sessions = await tx.activeSessions<Session>(scope, subject, now);
        if (!sessions.length) break;
        for (const session of sessions) await tx.put("session", scope, { ...session, revoked: true });
      }
    }
    await identity.audit(tx, scope, caller.sub, "service.roles.replace", {
      bindingId: caller.bindingId, subject, prefix, before, after: desired
    });
    return { changed: true };
  });
}
