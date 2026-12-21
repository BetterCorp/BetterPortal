import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uuidv7 } from "@betterportal/framework";
import { IdentityService, SecretCipher, type IdentityPolicy } from "../src/identity.js";
import { Pool } from "pg";
import { JsonAuthStorage, PostgresAuthStorage, type AuthStorage } from "../src/storage.js";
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

test("managed role prefixes keep lowercase segments, a final hyphen and the 100-character limit", () => {
  for (const prefix of ["a-", "a1-", "west-2-zone3-", "a".repeat(99) + "-"]) {
    assert(ManagedRoleGrant.safeParse({ ...grant, prefix }).success, prefix);
  }
  for (const prefix of ["1a-", "West-", "west--2-", "a--", "west_2-", "a".repeat(100) + "-"]) {
    assert(!ManagedRoleGrant.safeParse({ ...grant, prefix }).success, prefix);
  }
});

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

async function checkSparsePages(storage: AuthStorage) {
  const identity = new IdentityService(storage, new SecretCipher(Buffer.alloc(32, 7)));
  const other = { ...scope, appId: uuidv7() };
  const ids = Array.from({ length: 105 }, (_, index) => String(index).padStart(3, "0"));
  const managed = ["regional-clerk", "reader"];
  await storage.transaction(scope, async tx => {
    await tx.put("roles", other, { id: "000-other", roles: managed, initialized: true });
    for (let i = ids.length - 1; i >= 0; i--) {
      const roles = i === 0 || i >= 100 ? managed : i === 1 ? ["*", ...managed] : ["reader"];
      await tx.put("roles", scope, { id: ids[i], initialized: i !== 0, roles });
    }
  });
  await assert.rejects(storage.transaction(scope, async tx => {
    await tx.remove("roles", ids[100], scope);
    throw new Error("rollback");
  }), /rollback/);
  // Both stores return 100 candidates plus one lookahead, in keyset order.
  assert.deepEqual((await storage.assignmentPage(scope)).map(row => row.id), ids.slice(0, 101));
  assert.deepEqual((await storage.assignmentPage(scope, ids[99])).map(row => row.id), ids.slice(100));
  const first = await listManaged(identity, access);
  assert.deepEqual(first.rows, []);
  assert(first.next && first.next !== ids[99]);
  for (const target of [other, { ...scope, tenantId: uuidv7() }]) {
    const otherAccess = managedScope({ ...ctx, tenant: { ...ctx.tenant, id: target.tenantId },
      app: { ...ctx.app, id: target.appId, tenantId: target.tenantId }, serviceCaller: { ...ctx.serviceCaller, ...target } },
      [{ ...grant, ...target }], false, grant.prefix);
    await assert.rejects(listManaged(identity, otherAccess, first.next), /Invalid assignment cursor/);
  }
  assert.deepEqual(await listManaged(identity, access, first.next), {
    rows: ids.slice(100).map(subject => ({ subject, roles: ["regional-clerk"] })), next: null
  });
  await storage.transaction(scope, async tx => {
    for (const id of ids.slice(100)) await tx.remove("roles", id, scope);
  });
  assert.deepEqual(await listManaged(identity, access), { rows: [], next: null });
}

test("JSON sparse scans advance privately and only across committed assignments in the granted app", async t => {
  const dir = mkdtempSync(join(tmpdir(), "bp-role-page-"));
  const storage = new JsonAuthStorage(join(dir, "users.json"));
  t.after(async () => { await storage.close(); rmSync(dir, { recursive: true }); });
  await checkSparsePages(storage);
});

const connectionString = process.env.BP_AUTH_TEST_POSTGRES;
test("PostgreSQL sparse scans preserve order and isolate app, tenant and installation", { skip: !connectionString }, async t => {
  const storage = new PostgresAuthStorage(connectionString!, uuidv7());
  const other = new PostgresAuthStorage(connectionString!, uuidv7());
  t.after(async () => {
    await Promise.all([storage.close(), other.close()]);
    const pool = new Pool({ connectionString });
    try {
      await pool.query("DELETE FROM bp_auth_records WHERE installation IN ($1, $2)", [storage.installationId, other.installationId]);
    } finally { await pool.end(); }
  });
  await storage.initialize();
  await other.initialize();
  const anotherTenant = { ...scope, tenantId: uuidv7() };
  const unrelated = { id: "000-unrelated", roles: ["regional-clerk"], initialized: true };
  await storage.transaction(anotherTenant, tx => tx.put("roles", anotherTenant, unrelated));
  await other.transaction(scope, tx => tx.put("roles", scope, unrelated));
  await checkSparsePages(storage);
});
