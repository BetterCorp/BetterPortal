import test from "node:test";
import assert from "node:assert/strict";
import { Plugin } from "../src/plugins/service-betterportal-auth-workos/index.js";

test("background role resolution requires active membership in this app's organization", async () => {
  const scope = { tenantId: "t", appId: "a", serviceId: "service" };
  const plugin = Object.assign(Object.create(Plugin.prototype), {
    getWorkOSAppConfig: () => ({ organizationId: "org" }),
    client: () => ({ userManagement: { listOrganizationMemberships: async () => ({ data: [
      { userId: "one", organizationId: "org", status: "active", role: { slug: "member" } },
      { userId: "two", organizationId: "other", status: "active" },
      { userId: "three", organizationId: "org", status: "pending" }
    ] }) } })
  });
  const users = await plugin.lookupUsers(scope, ["one", "two", "three"]);
  assert.deepEqual(users[0].roles, ["member"]);
  assert.deepEqual(users.slice(1), [null, null]);
  plugin.getWorkOSAppConfig = () => ({});
  await assert.rejects(plugin.lookupUsers(scope, ["one"]), /organization/);
});
