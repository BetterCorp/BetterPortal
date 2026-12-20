import test from "node:test";
import assert from "node:assert/strict";
import { Plugin } from "../src/plugins/service-betterportal-auth-default/index.js";
import check, { apiContracts, auth } from "../src/plugins/service-betterportal-auth-default/bp-routes/.well-known/bp/auth/users/check/POST.js";
import { IdentityService } from "../src/identity.js";

test("account checks use app group and direct roles without initializing users or exposing profiles", async () => {
  const members = new Map([
    ["one", { id: "one", enabled: true, tenantId: "t", appId: "a", name: "private" }],
    ["two", { id: "two", enabled: false, tenantId: "t", appId: "a", name: "disabled" }]
  ]);
  const tx = {
    async get(kind: string, id: string) {
      if (kind === "user") return members.get(id);
      if (kind === "roles" && id === "one") return { roles: ["direct"] };
    },
    async list() { return [{ members: ["one"], appRoles: { a: ["group"] } }]; }
  };
  const plugin = Object.assign(Object.create(Plugin.prototype), {
    identity: { storage: { transaction: (_scope: unknown, run: (t: unknown) => unknown) => run(tx) }, roles: IdentityService.prototype.roles },
    policy: async () => ({ allowedRoleIds: ["group", "direct"] })
  });
  const roles = ["direct", "group", "default"].map(id => ({
    id, servicePermissions: [{ serviceId: "service", permissions: [id] }]
  }));
  assert.deepEqual(auth.callers, ["service"]);
  assert.equal(apiContracts[0].id, "auth.users.check");
  assert.deepEqual(await check({
    plugin, callerMode: "service", serviceCaller: { sub: "service", aud: "auth", tenantId: "t", appId: "a" },
    tenant: { id: "t", active: true }, app: { tenantId: "t", id: "a", defaultRoleEnabled: true, auth: { serviceId: "auth", roles } },
    request: { userIds: ["one", "two", "missing"] }
  } as never), { users: [
    { active: true, permissions: ["direct", "group", "default"], maxAge: 1800 },
    { active: false, permissions: [], maxAge: 60 },
    { active: false, permissions: [], maxAge: 60 }
  ] });
});
