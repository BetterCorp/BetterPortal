import * as av from "anyvali";
import type { AppAuthConfig } from "../contracts/auth.js";
import type { ApiContractDescriptor, M2MRequestDescriptor } from "../contracts/m2m.js";
import type { RouteHandlerContext } from "../contracts/route.js";
import { DEFAULT_USER_ROLE_ID } from "./auth/defaultRole.js";

export function servicePermissions(
  app: { auth?: AppAuthConfig }, roles: readonly string[], serviceIds: readonly string[]
): string[] {
  return [...new Set((app.auth?.roles ?? [])
    .filter(role => roles.includes(role.id))
    .flatMap(role => role.servicePermissions ?? [])
    .filter(grant => serviceIds.includes(grant.serviceId))
    .flatMap(grant => grant.permissions))];
}

export type UserOperation = "check" | "profile" | "metadata" | "search";

/** Each operation requires its own approved service binding. */
export function authUserRequest(operation: UserOperation = "check"): M2MRequestDescriptor {
  const id = "auth.users." + operation;
  return { id, title: "Auth users " + operation, contractId: id, version: "1.0.0",
    mode: "service", methods: ["POST"], permissions: ["create"], requiredCapabilities: [], optional: true };
}

export function authUserContract(operation: UserOperation): Omit<ApiContractDescriptor, "viewId" | "methods"> {
  const { id, title, permissions } = authUserRequest(operation);
  return { id, title, version: "1.0.0", capabilities: [], permissions, modes: ["service"] };
}

const UserId = av.string().minLength(1).maxLength(512);
const Ids = av.array(UserId).minItems(1).maxItems(50);
export const UserRequestSchema = av.object({ userId: UserId });
export const UserCheckRequestSchema = av.object({ userId: av.optional(UserId), userIds: av.optional(Ids) });
export const UserCheckSchema = av.object({
  active: av.bool(),
  permissions: av.array(av.string().minLength(1)),
  maxAge: av.optional(av.int().min(0))
});
export type UserCheck = av.Infer<typeof UserCheckSchema>;
export const UserCheckBatchSchema = av.object({ users: av.array(UserCheckSchema).maxItems(50) });
export const UserCheckResponseSchema = av.union([UserCheckSchema, UserCheckBatchSchema]);
export const UserProfileSchema = av.object({ active: av.bool(), name: av.optional(av.string()), picture: av.optional(av.string()) });
export const UserMetadataSchema = av.object({ metadata: av.record(av.string()) });
export const UserSearchSchema = av.object({ after: av.optional(UserId), query: av.string().minLength(1).maxLength(128) });
export const UserSearchResultSchema = av.object({
  users: av.array(av.object({ userId: UserId, name: av.string() })).maxItems(50),
  after: av.optional(UserId)
});

type UserContext = Pick<RouteHandlerContext, "serviceCaller" | "callerMode" | "app" | "tenant" | "responseHeaders" | "setStatus">;
export interface AuthUserLookup {
  roles: string[];
  name?: string;
  picture?: string;
  metadata?: Record<string, string>;
}
export type UserScope = { tenantId: string; appId: string; serviceId: string };
export interface AuthUserDirectory {
  lookupUsers(scope: UserScope, ids: string[]): Promise<(AuthUserLookup | null)[]>;
  searchUsers?(scope: UserScope, request: av.Infer<typeof UserSearchSchema>): Promise<av.Infer<typeof UserSearchResultSchema>>;
}

/** Only verified S2S claims select the caller. Never take scope from the body. */
function scopeFor(ctx: UserContext): UserScope | undefined {
  ctx.responseHeaders?.set("Cache-Control", "no-store");
  const caller = ctx.serviceCaller;
  if (!ctx.app.auth) {
    ctx.setStatus?.(404);
    return;
  }
  if (ctx.callerMode !== "service" || !caller || caller.aud !== ctx.app.auth.serviceId
    || caller.tenantId !== ctx.tenant.id || caller.appId !== ctx.app.id || !ctx.tenant.active
    || ctx.tenant.id !== ctx.app.tenantId) {
    ctx.setStatus?.(403);
    return;
  }
  return { tenantId: caller.tenantId, appId: caller.appId, serviceId: caller.sub };
}

export async function checkAuthUsers(
  ctx: UserContext & { request: av.Infer<typeof UserCheckRequestSchema>; plugin: AuthUserDirectory }
): Promise<av.Infer<typeof UserCheckResponseSchema>> {
  const inactive = { active: false, permissions: [], maxAge: 60 };
  const scope = scopeFor(ctx);
  if (!scope) return inactive;
  const { userId, userIds } = ctx.request;
  if (!!userId === !!userIds) {
    ctx.setStatus?.(400);
    return inactive;
  }
  const ids = userIds ?? [userId!];
  try {
    const users = await ctx.plugin.lookupUsers(scope, ids);
    if (users.length !== ids.length) throw new Error("Incomplete directory result");
    // Do not share grants between two installations of the same plugin.
    const serviceIds = [scope.serviceId];
    const results = users.map(user => {
      if (!user) return inactive;
      const roles = ctx.app.defaultRoleEnabled ? [...user.roles, DEFAULT_USER_ROLE_ID] : user.roles;
      return { active: true, permissions: servicePermissions(ctx.app, roles, serviceIds), maxAge: 1800 };
    });
    return userIds ? { users: results } : results[0]!;
  } catch {
    // Provider failures must never look like deleted users or expose upstream diagnostics.
    ctx.setStatus?.(503);
    return inactive;
  }
}

export async function readAuthUser(
  ctx: UserContext & { request: unknown; plugin: AuthUserDirectory }
): Promise<AuthUserLookup | null> {
  const scope = scopeFor(ctx);
  if (!scope) return null;
  try {
    return (await ctx.plugin.lookupUsers(scope, [UserRequestSchema.parse(ctx.request).userId]))[0] ?? null;
  } catch {
    ctx.setStatus?.(503);
    return null;
  }
}

export async function searchAuthUsers(
  ctx: UserContext & { request: unknown; plugin: AuthUserDirectory }
): Promise<av.Infer<typeof UserSearchResultSchema>> {
  const scope = scopeFor(ctx);
  if (!scope) return { users: [] };
  try {
    return await ctx.plugin.searchUsers!(scope, UserSearchSchema.parse(ctx.request));
  } catch {
    ctx.setStatus?.(503);
    return { users: [] };
  }
}

interface ServiceClient {
  readonly baseUrl: string;
  readonly headers: Record<string, string> | (() => Record<string, string>);
  readonly token: () => string;
  readonly fetch: typeof globalThis.fetch;
}

type Cached = { value: UserCheck; expires: number; refresh: number };

/** Instance-local authorization cache. All ages are measured by the requester. */
export class UserChecks {
  private cache = new Map<string, Cached>();
  private pending = new Map<string, Promise<UserCheck>>();

  constructor(
    private readonly resolve: (requestId: string, tenantId: string, appId: string) => ServiceClient,
    private readonly now = () => performance.now()
  ) {}

  /** Call after applying a new app, binding or permission snapshot. */
  clear(): void {
    this.cache.clear();
    this.pending.clear();
  }

  async check(tenantId: string, appId: string, userId: string): Promise<UserCheck> {
    const key = JSON.stringify([tenantId, appId, userId]);
    const cached = this.cache.get(key);
    const now = this.now();
    const refresh = () => {
      const current = this.pending.get(key);
      if (current) return current;
      const request = this.request("check", tenantId, appId, UserRequestSchema.parse({ userId }))
        .then(raw => {
          if (this.pending.get(key) !== request) throw new Error("Auth configuration changed");
          const result = UserCheckSchema.parse(raw);
          if (!result.active) result.permissions = [];
          const age = Math.min(result.maxAge ?? 1800, result.active ? 1800 : 60) * 1000;
          if (this.cache.size >= 4096) this.cache.delete(this.cache.keys().next().value!);
          this.cache.set(key, { value: result, expires: now + age, refresh: now + age * 5 / 6 });
          return result;
        })
        .finally(() => { if (this.pending.get(key) === request) this.pending.delete(key); });
      this.pending.set(key, request);
      return request;
    };
    if (cached && cached.expires > now) {
      if (cached.refresh <= now) {
        cached.refresh = Math.min(cached.expires, now + 30_000);
        void refresh().catch(() => undefined);
      }
      return structuredClone(cached.value);
    }
    return structuredClone(await refresh());
  }

  async checkMany(tenantId: string, appId: string, userIds: string[]): Promise<UserCheck[]> {
    const raw = await this.request("check", tenantId, appId, { userIds: Ids.parse(userIds) });
    const { users } = UserCheckBatchSchema.parse(raw);
    if (users.length !== userIds.length) throw new Error("Incomplete auth check");
    return users.map(user => user.active ? user : { ...user, permissions: [] });
  }

  async profile(tenantId: string, appId: string, userId: string) {
    return UserProfileSchema.parse(await this.request("profile", tenantId, appId, UserRequestSchema.parse({ userId })));
  }

  async metadata(tenantId: string, appId: string, userId: string) {
    return UserMetadataSchema.parse(await this.request("metadata", tenantId, appId, UserRequestSchema.parse({ userId })));
  }

  async search(tenantId: string, appId: string, query: string, after?: string) {
    return UserSearchResultSchema.parse(await this.request("search", tenantId, appId, UserSearchSchema.parse({ query, after })));
  }

  private async request(operation: UserOperation, tenantId: string, appId: string, body: unknown): Promise<unknown> {
    const client = this.resolve(authUserRequest(operation).id, tenantId, appId);
    const headers = new Headers(typeof client.headers === "function" ? client.headers() : client.headers);
    headers.set("Authorization", "Bearer " + client.token());
    headers.set("Accept", "application/json");
    headers.set("Content-Type", "application/json");
    const result = await client.fetch(client.baseUrl + "/.well-known/bp/auth/users/" + operation, {
      method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(10_000)
    });
    if (!result.ok) {
      await result.body?.cancel();
      throw new Error("Auth " + operation + " failed (" + result.status + ")");
    }
    return result.json();
  }
}
