import type * as av from "anyvali";
import type { RouteHandlerContext } from "@betterportal/framework";
import { AuthError, type IdentityService, type IdentityPolicy, type Session, type User } from "./identity.js";
import type { Scope } from "./storage.js";

import type { ManagedRoleGrant } from "./managedRoleConfig.js";
type Grant = av.Infer<typeof ManagedRoleGrant>;
type Caller = Pick<RouteHandlerContext, "callerMode" | "serviceCaller"> & { tenant: { id: string }; app: { id: string } };
type Assignment = { id: string; roles: string[]; initialized: boolean };

export function managedScope(ctx: Caller, grants: readonly Grant[], management: boolean, expectedPrefix: string) {
  const caller = ctx.serviceCaller;
  const scope = { tenantId: ctx.tenant.id, appId: ctx.app.id };
  const matches = grants.filter(g => g.tenantId === scope.tenantId && g.appId === scope.appId
    && g.sourceServiceId === caller?.sub && g.bindingId === caller.bindingId);
  if (management || ctx.callerMode !== "service" || !caller || caller.tenantId !== scope.tenantId
    || caller.appId !== scope.appId || matches.length !== 1 || matches[0].prefix !== expectedPrefix) throw new AuthError("Role management unavailable.", 403);
  const { prefix } = matches[0];
  if (grants.some(g => g.tenantId === scope.tenantId && g.appId === scope.appId && g.sourceServiceId !== caller.sub
    && (prefix.startsWith(g.prefix) || g.prefix.startsWith(prefix)))) throw new AuthError("Overlapping role ownership.", 403);
  return { scope, prefix, caller };
}

type Access = ReturnType<typeof managedScope>;

/** Return direct memberships only. Never expose unrelated roles, users or directory attributes. */
export function listManaged(identity: IdentityService, { scope, prefix }: Access, after?: string) {
  return identity.storage.transaction(scope, async tx => {
    const rows: { subject: string; roles: string[] }[] = [];
    for (;;) {
      const page = await tx.page<Assignment>("roles", scope, { after, limit: 500 });
      for (const assignment of page) {
        const roles = assignment.roles.filter(role => role.startsWith(prefix));
        if (!roles.length || assignment.roles.includes("*")) continue;
        rows.push({ subject: assignment.id, roles });
        if (rows.length === 100) return { rows, next: assignment.id };
      }
      if (page.length < 500) return { rows, next: null };
      after = page[page.length - 1].id;
    }
  });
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
    if (!user || !current?.initialized) throw new AuthError("App membership unavailable.", 404);
    if (user.bootstrapAdmin || current.roles.includes("*") || (!user.enabled && desired.length)) {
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
