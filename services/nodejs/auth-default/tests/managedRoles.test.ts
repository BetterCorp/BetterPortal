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
const ctx = {
  tenant: { id: scope.tenantId }, app: { id: scope.appId }, callerMode: "service" as const,
  serviceCaller: { ...scope, iss: grant.sourceServiceId, sub: grant.sourceServiceId, aud: uuidv7(), jti: uuidv7(),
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
  const session = { id: uuidv7(), userId: user.id, revoked: false, expiresAt: Date.now() + 60000 };
  await storage.transaction(scope, async tx => {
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
    assert.deepEqual((await tx.get("roles", user.id, scope))?.roles, ["reader", "retired-manual"]);
    assert.deepEqual((await tx.get("roles", user.id, other))?.roles, ["regional-clerk"]);
    assert.equal((await tx.get("session", session.id, scope))?.revoked, true);
    assert.equal((await tx.get("session", session.id, other))?.revoked, false);
    assert.equal((await tx.list("audit", scope)).filter(e => e.event === "service.roles.replace").length, 2);
  });
});
