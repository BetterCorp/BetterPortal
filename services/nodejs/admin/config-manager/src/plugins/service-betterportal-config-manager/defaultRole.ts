import {
  DEFAULT_USER_ROLE_ID,
  resolveDefaultUserRoleEnabled,
  type AppAuthConfig,
  type AppAuthRole,
  type BetterPortalApp,
  type BetterPortalTenant
} from "@betterportal/framework";

// Keep automatic grants distinct from any existing provider or app role named "default".
export const STORED_DEFAULT_ROLE_ID = "@betterportal/default";

export function defaultUserRole(permissions: AppAuthRole["permissions"] = []): AppAuthRole {
  return { id: DEFAULT_USER_ROLE_ID, title: "Default", permissions };
}

export function effectiveUserAuth(app: BetterPortalApp, tenant?: BetterPortalTenant): AppAuthConfig | undefined {
  if (!app.auth) return undefined;
  const roles = app.auth.roles.filter(role => role.id !== STORED_DEFAULT_ROLE_ID);
  if (resolveDefaultUserRoleEnabled(app, tenant)) {
    const stored = app.auth.roles.find(role => role.id === STORED_DEFAULT_ROLE_ID);
    roles.unshift({ ...defaultUserRole(stored?.permissions), ...(stored?.servicePermissions ? { servicePermissions: stored.servicePermissions } : {}) });
  }
  return { ...app.auth, roles };
}
