import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";

test("registry startup binds two distinct runtime credentials without modifying the template", t => {
  if (process.platform !== "linux") return t.skip("Linux image uses /dev/shm");
  const script = new URL("../prepare-config.mjs", import.meta.url);
  const template = new URL("../sec-config.yaml", import.meta.url);
  const original = readFileSync(template);
  const run = (env: NodeJS.ProcessEnv) => spawnSync(process.execPath, [script.pathname], { env, encoding: "utf8" });
  const primary = "fixture-primary:1#";
  const community = "fixture-community:2#";
  const env = { BP_REGISTRY_TOKEN: primary, BP_COMMUNITY_REGISTRY_TOKEN: community };
  for (const invalid of [{}, { ...env, BP_REGISTRY_TOKEN: community }, { ...env, BP_REGISTRY_TOKEN: "" }]) {
    const result = run(invalid);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assert(!result.stderr.includes(community));
  }
  const { status, stdout } = run(env);
  assert.equal(status, 0);
  assert.match(stdout, /^\/dev\/shm\/bp-registry-[a-zA-Z0-9]+\/config\.json$/);
  t.after(() => rmSync(dirname(stdout), { recursive: true, force: true }));
  assert.equal(statSync(stdout).mode & 0o777, 0o600);
  const { publishers } = JSON.parse(readFileSync(stdout, "utf8")).default.services["service-betterportal-registry"].config;
  assert.equal(publishers.betterportal.token, primary);
  assert.equal(publishers.community.token, community);
  assert.deepEqual(readFileSync(template), original);
});
