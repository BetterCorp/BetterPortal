import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const read = file => JSON.parse(readFileSync(file, "utf8"));
const { GITHUB_RUN_ID, GITHUB_SHA, GITHUB_EVENT_NAME, GITHUB_REF } = process.env;
assert.equal(GITHUB_EVENT_NAME, "workflow_run");
assert.equal(GITHUB_REF, "refs/heads/master");
assert.match(GITHUB_RUN_ID, /^[0-9]+$/);
const { version, workspaces } = read("package.json");
assert(version.endsWith("-beta." + GITHUB_RUN_ID));
for (const workspace of workspaces) {
  const pkg = read(workspace + "/package.json");
  if (pkg.private) continue;
  assert.equal(pkg.version, version);
  const response = await fetch("https://registry.npmjs.org/" + pkg.name + "/" + version,
    { redirect: "error", signal: AbortSignal.timeout(30000) });
  if (response.status === 200) {
    const existing = await response.json();
    assert(existing.name === pkg.name && existing.version === version && existing.gitHead === GITHUB_SHA,
      "Existing beta has different provenance");
    continue;
  }
  assert.equal(response.status, 404);
  execFileSync("npm", ["publish", "-w", workspace, "--access", "public", "--tag", "next"], { stdio: "inherit" });
}
