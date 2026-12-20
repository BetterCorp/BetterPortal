export const operationId = "admin.auth.view";
import * as av from "anyvali";
import type { Infer } from "anyvali";
import {
  createHandler,
  type ApiAuthRequirement,
  type CacheHints
} from "@betterportal/framework";

const PermissionActionSchema = av.enum_(["read", "create", "update", "delete"] as const);

const ViewWithPermsSchema = av.object({
  viewId: av.string().minLength(1),
  path: av.string().minLength(1),
  operations: av.array(av.object({
    operationId: av.string().minLength(1),
    method: av.string().minLength(1),
    role: av.optional(av.string()),
    requiredPermissions: av.array(av.object({
      serviceId: av.string().minLength(1),
      viewId: av.string().minLength(1),
      permissions: av.array(av.string())
    })).default([])
  })).default([])
});

const ServiceWithViewsSchema = av.object({
  serviceId: av.string().minLength(1),
  title: av.string().minLength(1),
  hostname: av.string(),
  manifestVersion: av.optional(av.string()),
  named: av.array(av.object({ id: av.string(), title: av.string() })).default([]),
  views: av.array(ViewWithPermsSchema).default([])
});

const RolePermissionGrantSchema = av.object({
  serviceId: av.string().minLength(1),
  viewId: av.string().minLength(1),
  permissions: av.array(PermissionActionSchema).minItems(1)
});

const AppRoleSchema = av.object({
  id: av.string().minLength(1),
  title: av.string().minLength(1),
  description: av.optional(av.string()),
  servicePermissions: av.optional(av.array(av.object({ serviceId: av.string(), permissions: av.array(av.string()) }))),
  permissions: av.array(RolePermissionGrantSchema).default([])
});

const DerivedPermissionGrantSchema = av.object({
  roleId: av.string().minLength(1),
  serviceId: av.string().minLength(1),
  viewId: av.string().minLength(1),
  permissions: av.array(PermissionActionSchema).minItems(1),
  requiredBy: av.array(av.object({
    serviceId: av.string().minLength(1),
    operationId: av.string().minLength(1),
    method: av.string().minLength(1)
  })).minItems(1)
});

const AppSummarySchema = av.object({
  id: av.string().minLength(1),
  tenantId: av.string().minLength(1),
  title: av.string().minLength(1)
});

const ExternalRoleSyncSchema = av.object({
  serviceTitle: av.string().minLength(1),
  fragmentUrl: av.string().minLength(1)
});

const ManagedRoleSyncSchema = av.object({
  serviceTitle: av.string().minLength(1),
  syncUrl: av.string().minLength(1)
});

export const QuerySchema = av.object({
  appId: av.optional(av.string().minLength(1))
});

export const HeadersSchema = av.object({});

export const RequestSchema = av.object({});

export const ResponseSchema = av.object({
  title: av.string().minLength(1),
  apps: av.array(AppSummarySchema).default([]),
  selectedAppId: av.optional(av.string()),
  selectedTenantId: av.optional(av.string()),
  authConfigured: av.bool().default(false),
  servicePermissions: av.array(ServiceWithViewsSchema).default([]),
  currentRoles: av.array(AppRoleSchema).default([]),
  defaultRoleEnabled: av.bool().default(false),
  legacyDefaultRole: av.bool().default(false),
  derivedPermissionGrants: av.array(DerivedPermissionGrantSchema).default([]),
  externalRoleSync: av.optional(ExternalRoleSyncSchema),
  managedRoleSync: av.optional(ManagedRoleSyncSchema),
  adminApiBase: av.string().default("/.well-known/bp/admin"),
  serviceBaseUrl: av.optional(av.string())
});
export type ResponseData = Infer<typeof ResponseSchema>;

export const title = "Permission Manager";
export const description = "Define role -> permission grants per app. Services advertise per-view permission requirements via their manifest.";

export const auth: ApiAuthRequirement = {
  required: true,
  permissions: [
    { serviceId: "org.betterportal.config-manager", viewId: "auth.index", permissions: ["read","create","update","delete"] }
  ]
};

export const cacheHints: CacheHints = {
  ttlSeconds: 0,
  varyBy: ["accept", "origin"]
};

export default createHandler(
  { response: ResponseSchema, query: QuerySchema },
  (ctx) => {
    if (ctx.responseModel) return ctx.responseModel as ResponseData;
    return {
      title: "Permission Manager",
      apps: [],
      authConfigured: false,
      servicePermissions: [],
      currentRoles: [],
      defaultRoleEnabled: false,
      legacyDefaultRole: false,
      derivedPermissionGrants: [],
      adminApiBase: "/.well-known/bp/admin"
    };
  }
);
