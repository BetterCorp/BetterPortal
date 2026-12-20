import { ServiceClientTokenProvider } from "@authress/sdk";
import test from "node:test";
import assert from "node:assert/strict";
import { Plugin } from "../src/plugins/service-betterportal-auth-authress-io/index.js";

test("token claims or cached group data alone cannot establish current Authress user status", async () => {
  const scope = { tenantId: "t", appId: "a", serviceId: "service" };
  const plugin = Object.assign(Object.create(Plugin.prototype), {
    getAuthressAppConfig: () => ({ authressApiUrl: "https://auth.example", applicationId: "app" })
  });
  await assert.rejects(plugin.lookupUsers(scope, ["one"]), /membership group/);
});

test("Authress requires current group and matching directory identity, and fails closed on upstream errors", async t => {
  const scope = { tenantId: "t", appId: "a", serviceId: "service" };
  const config = {
    authressApiUrl: "https://auth.example", applicationId: "app",
    activeUserGroup: "active", apiKey: "test", subjectClaimPath: "sub"
  };
  const plugin = Object.assign(Object.create(Plugin.prototype), { getAuthressAppConfig: () => config });
  t.mock.method(ServiceClientTokenProvider.prototype, "getToken", async () => "fake");
  let groups: unknown = { groups: [{ name: "active", users: ["one", "two", "three", "four", "five", "..", "."].map(userId => ({ userId })) }] };
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const path = new URL(input).pathname;
    if (path === "/v1/groups") return Response.json(groups);
    reads.push(path);
    if (path === "/v1/users/one") return Response.json({ userId: "one", name: "User" });
    if (path === "/v1/users/two") return Response.json({ userId: "two", disabled: true });
    if (path === "/v1/users/three") return Response.json({ userId: "other" });
    if (path === "/v1/users/four") return new Response(null, { status: 404 });
    return new Response(null, { status: 500 });
  });
  const result = await plugin.lookupUsers(scope, ["one", "two", "three", "four", ".", "..", "missing"]);
  assert.deepEqual(result[0].roles, ["active"]);
  assert.deepEqual(result.slice(1), Array(6).fill(null));
  assert.equal(reads.length, 4);
  await assert.rejects(plugin.lookupUsers(scope, ["five"]), /unavailable/);
  groups = { groups: [], pagination: { next: { cursor: "again" } } };
  await assert.rejects(plugin.lookupUsers(scope, ["one"]), /Repeated/);
  groups = {};
  await assert.rejects(plugin.lookupUsers(scope, ["one"]), /Incomplete/);
  config.subjectClaimPath = "email";
  await assert.rejects(plugin.lookupUsers(scope, ["one"]), /standard subject/);
});
