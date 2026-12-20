import test from "node:test";
import assert from "node:assert/strict";
import { authUserRequest, checkAuthUsers, servicePermissions, UserChecks } from "../src/runtime/userChecks.js";

const tenant = { id: "tenant", active: true };
const app = {
  tenantId: "tenant", id: "app", defaultRoleEnabled: true,
  auth: { serviceId: "auth", roles: [
    { id: "default", servicePermissions: [{ serviceId: "source", permissions: ["public"] }] },
    { id: "reader", servicePermissions: [
      { serviceId: "source", permissions: ["webhook", "public"] },
      { serviceId: "other", permissions: ["other.secret"] }
    ] }
  ] }
};
const serviceCaller = { tenantId: "tenant", appId: "app", sub: "source", aud: "auth" };

test("service-only checks project current permission groups for the calling installation", async () => {
  let status = 200;
  let calls = 0;
  const ctx = {
    tenant, app, serviceCaller, callerMode: "service", request: { userIds: ["one", "missing"] },
    plugin: { lookupUsers: async () => {
      calls++;
      return [{ roles: ["reader"], name: "private" }, null];
    } },
    setStatus: (value: number) => { status = value; }
  };
  assert.deepEqual(await checkAuthUsers(ctx as never), { users: [
    { active: true, permissions: ["public", "webhook"], maxAge: 1800 },
    { active: false, permissions: [], maxAge: 60 }
  ] });
  assert.deepEqual(servicePermissions(app as never, [], ["source"]), []);
  for (const patch of [
    { callerMode: "user" }, { callerMode: "delegated" }, { serviceCaller: undefined },
    { serviceCaller: { ...serviceCaller, appId: "other" } },
    { serviceCaller: { ...serviceCaller, tenantId: "other" } },
    { serviceCaller: { ...serviceCaller, aud: "other" } }
  ]) {
    status = 200;
    await checkAuthUsers({ ...ctx, ...patch } as never);
    assert.equal(status, 403);
  }
  await checkAuthUsers({ ...ctx, app: { ...app, auth: undefined } } as never);
  assert.equal(status, 404);
  assert.equal(calls, 1);
  await checkAuthUsers({ ...ctx, plugin: { lookupUsers() { throw new Error("offline"); } } } as never);
  assert.equal(status, 503);
});

test("requester measures age, coalesces checks and rejects stale or invalidated results", async () => {
  let now = 0;
  let calls = 0;
  let offline = false;
  const checks = new UserChecks((id, _tenantId, _appId) => ({
    baseUrl: "https://auth.example",
    headers: {}, token: () => "machine",
    async fetch(input, init) {
      calls++;
      assert.equal(id, authUserRequest().id);
      assert.equal(input, "https://auth.example/.well-known/bp/auth/users/check");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer machine");
      if (offline) return new Response(null, { status: 503 });
      return Response.json({ active: true, permissions: ["webhook"], maxAge: 5000 });
    }
  }), () => now);
  const check = () => checks.check("tenant", "app", "member");
  const [a, b] = await Promise.all([check(), check()]);
  a.permissions.length = 0;
  assert.deepEqual(b.permissions, ["webhook"]);
  assert.equal(calls, 1);
  await checks.check("tenant", "different", "member");
  assert.equal(calls, 2);
  now = 1_500_000;
  offline = true;
  assert.deepEqual((await check()).permissions, ["webhook"]);
  assert.equal(calls, 3);
  now = 1_800_000;
  await assert.rejects(check(), /503/);
  offline = false;
  const old = check();
  checks.clear();
  await assert.rejects(old, /changed/);
  await check();
});
