import {
  DEFAULT_USER_ROLE_ID,
  type AppAuthConfig,
  type AppAuthRole,
  type BetterPortalApp,
  type BetterPortalTenant
} from "@betterportal/framework";

// Keep automatic grants distinct from any existing provider or app role named "default".
export const STORED_DEFAULT_ROLE_ID = "@betterportal/default";

export function hasLegacyDefaultRole(app: BetterPortalApp): boolean {
  return app.auth?.roles.some(role => role.id === DEFAULT_USER_ROLE_ID) ?? false;
}

export function isDefaultRoleEnabled(app: BetterPortalApp, tenant?: BetterPortalTenant): boolean {
  return !!app.auth && !hasLegacyDefaultRole(app) && (app.defaultRoleEnabled ?? tenant?.defaultRoleEnabled ?? true);
}

export function defaultUserRole(permissions: AppAuthRole["permissions"] = []): AppAuthRole {
  return { id: DEFAULT_USER_ROLE_ID, title: "Default", permissions };
}

export function effectiveUserAuth(app: BetterPortalApp, tenant?: BetterPortalTenant): AppAuthConfig | undefined {
  if (!app.auth) return undefined;
  const roles = app.auth.roles.filter(role => role.id !== STORED_DEFAULT_ROLE_ID);
  if (isDefaultRoleEnabled(app, tenant)) {
    const stored = app.auth.roles.find(role => role.id === STORED_DEFAULT_ROLE_ID);
    roles.unshift(defaultUserRole(stored?.permissions));
  }
  return { ...app.auth, roles };
}
