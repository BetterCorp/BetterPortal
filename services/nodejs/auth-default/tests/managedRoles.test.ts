import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uuidv7 } from "@betterportal/framework";
import { IdentityService, SecretCipher, type IdentityPolicy } from "../src/identity.js";
import { JsonAuthStorage } from "../src/storage.js";
import { listManaged, managedScope, replaceManaged } from "../src/managedRoles.js";
import { ManagedRoleGrant } from "../src/managedRoleConfig.js";
import * as read from "../src/plugins/service-betterportal-auth-default/bp-routes/managed-roles/GET.js";
import * as write from "../src/plugins/service-betterportal-auth-default/bp-routes/managed-roles/PUT.js";

const scope = { tenantId: uuidv7(), appId: uuidv7() };
const grant = { ...scope, bindingId: uuidv7(), sourceServiceId: uuidv7(), prefix: "regional-" };
const auth = { serviceId: uuidv7() };
const ctx = {
  tenant: { id: scope.tenantId, active: true }, app: { id: scope.appId, tenantId: scope.tenantId, auth }, callerMode: "service" as const,
  serviceCaller: { ...scope, iss: grant.sourceServiceId, sub: grant.sourceServiceId, aud: auth.serviceId, jti: uuidv7(),
    bindingId: grant.bindingId, tokenType: "service" as const, iat: 1, nbf: 1, exp: 60 }
};
const access = managedScope(ctx, [grant], false, grant.prefix);

test("only explicit non-overlapping service bindings can manage their own app namespace", () => {
  for (const route of [read, write]) assert.deepEqual(route.auth.callers, ["service"]);
  for (const prefix of ["", "*", "regional", "-"]) assert(!ManagedRoleGrant.safeParse({ ...grant, prefix }).success);
  for (const callerMode of ["user", "delegated"] as const) {
    assert.throws(() => managedScope({ ...ctx, callerMode }, [grant], false, grant.prefix));
  }
  for (const field of ["tenantId", "appId", "sourceServiceId", "bindingId"]) {
    assert.throws(() => managedScope(ctx, [{ ...grant, [field]: uuidv7() }], false, grant.prefix));
  }
  for (const field of ["tenantId", "appId", "iss", "aud", "bindingId"]) {
    const serviceCaller = { ...ctx.serviceCaller, [field]: uuidv7() };
    assert.throws(() => managedScope({ ...ctx, serviceCaller }, [grant], false, grant.prefix));
  }
  assert.throws(() => managedScope({ ...ctx, tenant: { ...ctx.tenant, active: false } }, [grant], false, grant.prefix));
  assert.throws(() => managedScope({ ...ctx, app: { ...ctx.app, auth: undefined } }, [grant], false, grant.prefix));
  assert.throws(() => managedScope({ ...ctx, app: { ...ctx.app, tenantId: uuidv7() } }, [grant], false, grant.prefix));
  assert.throws(() => managedScope(ctx, [grant, grant], false, grant.prefix));
  assert.throws(() => managedScope(ctx, [], false, grant.prefix));
  assert.throws(() => managedScope(ctx, [grant], true, grant.prefix));
  assert.throws(() => managedScope(ctx, [grant], false, "other-"));
  assert.throws(() => managedScope(ctx, [grant, { ...grant, sourceServiceId: uuidv7(), prefix: "regional-sub-" }], false, grant.prefix));
  assert(!write.RequestSchema.safeParse({ prefix: grant.prefix, subject: "id", roles: [], appId: uuidv7() }).success);
});

for (const isolation of ["app", "tenant"] as const) test("scoped direct roles, session revocation and retries in " + isolation + " directories", async t => {
  const dir = mkdtempSync(join(tmpdir(), "bp-role-test-"));
  const storage = new JsonAuthStorage(join(dir, "users.json"));
  t.after(async () => { await storage.close(); rmSync(dir, { recursive: true }); });
  const identity = new IdentityService(storage, new SecretCipher(Buffer.alloc(32, 7)));
  const policy: IdentityPolicy = { isolation, registration: "closed", requireMfa: false, defaultRoleIds: [], allowedRoleIds: ["regional-clerk", "reader"] };
  const user = await identity.createUser(scope, policy, { username: "test" }, ["reader", "retired-manual"]);
  const root = await identity.createUser(scope, policy, { username: "root" }, ["*"], true);
  const other = { ...scope, appId: uuidv7() };
  const directory = isolation === "app" ? scope : { ...scope, appId: "" };
  const group = { id: uuidv7(), members: [user.id], appRoles: { [scope.appId]: ["regional-group"] } };
  const session = { id: uuidv7(), userId: user.id, revoked: false, expiresAt: Date.now() + 60000 };
  await storage.transaction(scope, async tx => {
    await tx.put("group", directory, group);
    for (const app of [scope, other]) await tx.put("session", app, session);
    await tx.put("roles", other, { id: user.id, roles: ["regional-clerk"], initialized: true });
  });
  const apply = (roles: string[]) => replaceManaged(identity, policy, access, user.id, roles);
  for (const id of ["*", "regional-missing", "reader", "regional"]) await assert.rejects(apply([id]));
  await assert.rejects(replaceManaged(identity, policy, access, root.id, []));
  assert.deepEqual(await apply(["regional-clerk", "regional-clerk"]), { changed: true });
  assert.deepEqual(await apply(["regional-clerk"]), { changed: false });
  assert.deepEqual(await listManaged(identity, access), { rows: [{ subject: user.id, roles: ["regional-clerk"] }], next: null });
  await identity.updateUser(scope, policy, user.id, async u => { u.enabled = false; });
  await assert.rejects(apply(["regional-clerk"]));
  assert.deepEqual(await apply([]), { changed: true });
  await storage.transaction(scope, async tx => {
    assert.deepEqual(await tx.get("group", group.id, directory), group);
    assert.deepEqual((await tx.get("roles", user.id, scope))?.roles, ["reader", "retired-manual"]);
    assert.deepEqual((await tx.get("roles", user.id, other))?.roles, ["regional-clerk"]);
    assert.equal((await tx.get("session", session.id, scope))?.revoked, true);
    assert.equal((await tx.get("session", session.id, other))?.revoked, false);
    assert.equal((await tx.list("audit", scope)).filter(e => e.event === "service.roles.replace").length, 2);
  });
});

test("sparse scans advance privately and only across committed assignments in the granted app", async t => {
  const dir = mkdtempSync(join(tmpdir(), "bp-role-page-"));
  const storage = new JsonAuthStorage(join(dir, "users.json"));
  t.after(async () => { await storage.close(); rmSync(dir, { recursive: true }); });
  const identity = new IdentityService(storage, new SecretCipher(Buffer.alloc(32, 7)));
  const other = { ...scope, appId: uuidv7() };
  const match = { id: "z", roles: ["regional-clerk", "reader"], initialized: true };
  await storage.transaction(scope, async tx => {
    await tx.put("roles", other, { ...match, id: "a" });
    await tx.put("roles", scope, match);
    for (let i = 99; i >= 0; i--) {
      await tx.put("roles", scope, { id: String(i).padStart(3, "0"), initialized: i !== 0,
        roles: i === 0 ? match.roles : i === 1 ? ["*", ...match.roles] : ["reader"] });
    }
  });
  await assert.rejects(storage.transaction(scope, async tx => {
    await tx.remove("roles", match.id, scope);
    throw new Error("rollback");
  }), /rollback/);
  const first = await listManaged(identity, access);
  assert.deepEqual(first.rows, []);
  assert(first.next && first.next !== "099");
  const otherGrant = { ...grant, ...other };
  const otherAccess = managedScope({ ...ctx, app: { ...ctx.app, id: other.appId }, serviceCaller: { ...ctx.serviceCaller, ...other } },
    [otherGrant], false, grant.prefix);
  await assert.rejects(listManaged(identity, otherAccess, first.next), /Invalid assignment cursor/);
  assert.deepEqual(await listManaged(identity, access, first.next), {
    rows: [{ subject: "z", roles: ["regional-clerk"] }], next: null
  });
  await storage.transaction(scope, tx => tx.remove("roles", match.id, scope));
  assert.deepEqual(await listManaged(identity, access), { rows: [], next: null });
});
