import type { BetterPortalApp, BetterPortalTenant } from "../../contracts/platformConfig.js";

export const DEFAULT_USER_ROLE_ID = "default";

export function hasLegacyDefaultRole(app: Pick<BetterPortalApp, "auth">): boolean {
  return app.auth?.roles.some(role => role.id === DEFAULT_USER_ROLE_ID) ?? false;
}

export function resolveDefaultUserRoleEnabled(
  app: Pick<BetterPortalApp, "auth" | "defaultRoleEnabled">,
  tenant?: Pick<BetterPortalTenant, "defaultRoleEnabled">
): boolean {
  return !!app.auth && !hasLegacyDefaultRole(app) && (app.defaultRoleEnabled ?? tenant?.defaultRoleEnabled ?? true);
}
