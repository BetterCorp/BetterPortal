import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const script = new URL("./set-workspace-version.mjs", import.meta.url);
test("release versioning updates and checks Python alongside workspace packages", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "bp-release-version-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "framework/python"), { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify({ version: "1.0.0", workspaces: [] }));
  const pythonFile = join(directory, "framework/python/pyproject.toml");
  writeFileSync(pythonFile, '[project]\nname = "betterportal"\nversion = "0.9.0"\n\n[project.urls]\nRepository = "https://example.test"\n');
  const run = (...args) => spawnSync(process.execPath, [script.pathname, ...args], { cwd: directory, encoding: "utf8" });
  assert.equal(run("1.0.0", "--check").status, 1, "Python drift must fail the release check");
  for (const [semver, pep440] of [["1.0.0", "1.0.0"], ["1.1.0-rc.2", "1.1.0rc2"], ["1.1.0-dev.3", "1.1.0.dev3"]]) {
    assert.equal(run(semver).status, 0);
    assert.ok(readFileSync(pythonFile, "utf8").includes(`version = "${pep440}"`));
    assert.equal(run(semver, "--check").status, 0);
  }
  const before = readFileSync(pythonFile, "utf8");
  assert.equal(run("1.1.0+private").status, 1);
  assert.equal(readFileSync(pythonFile, "utf8"), before, "unsupported releases must not partially update files");
});


test("release check rejects stale workspace versions and internal dependency pins", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "bp-workspace-release-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "framework/python"), { recursive: true });
  mkdirSync(join(directory, "packages/peer"), { recursive: true });
  writeFileSync(join(directory, "framework/python/pyproject.toml"), '[project]\nname = "betterportal"\nversion = "1.0.0"\n');
  const rootFile = join(directory, "package.json");
  const compose = join(directory, "docker-compose.coolify.yaml");
  const selectors = '  BSB_PLUGINS: "@bsb/config-vault@9.9.0,@betterportal/peer@0.9.0"\n';
  writeFileSync(compose, selectors);
  const root = { version: "1.0.0", workspaces: ["packages/peer"], dependencies: { "@betterportal/peer": "1.0.0" } };
  writeFileSync(rootFile, JSON.stringify(root));
  const peerFile = join(directory, "packages/peer/package.json");
  writeFileSync(peerFile, JSON.stringify({ name: "@betterportal/peer", version: "0.9.0" }));
  const check = () => spawnSync(process.execPath, [script.pathname, "1.0.0", "--check"], { cwd: directory, encoding: "utf8" });
  assert.equal(check().status, 1);
  writeFileSync(peerFile, JSON.stringify({ name: "@betterportal/peer", version: "1.0.0" }));
  assert.equal(check().status, 1, "stale watcher selectors must fail the release check");
  assert.equal(readFileSync(compose, "utf8"), selectors);
  assert.equal(spawnSync(process.execPath, [script.pathname, "1.0.0"], { cwd: directory }).status, 0);
  assert.equal(readFileSync(compose, "utf8"), selectors.replace("peer@0.9.0", "peer@1.0.0"));
  assert.equal(check().status, 0);
  root.dependencies["@betterportal/peer"] = "0.9.0";
  writeFileSync(rootFile, JSON.stringify(root));
  assert.equal(check().status, 1);
  for (const suffix of ["alpha.1", "beta.1", "rc.1", "dev.1"]) {
    const version = "1.1.0-" + suffix;
    for (const args of [[], ["--check"]]) {
      assert.equal(spawnSync(process.execPath, [script.pathname, version, ...args], { cwd: directory }).status, 0);
      assert.equal(readFileSync(compose, "utf8"), selectors.replace("peer@0.9.0", "peer@1.0.0"));
    }
    assert.equal(JSON.parse(readFileSync(peerFile, "utf8")).version, version);
  }
});

test("internal BSB pins follow exact workspace versions without changing the reviewed digest", t => {
  const directory = mkdtempSync(join(tmpdir(), "bp-schema-release-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "framework/python"), { recursive: true });
  writeFileSync(join(directory, "framework/python/pyproject.toml"), '[project]\nversion = "1.0.0"\n');
  writeFileSync(join(directory, "package.json"), JSON.stringify({ version: "1.0.0", workspaces: ["provider", "consumer"] }));
  for (const name of ["provider", "consumer"]) mkdirSync(join(directory, name));
  writeFileSync(join(directory, "provider/package.json"), JSON.stringify({ name: "provider", version: "1.0.0" }));
  const file = join(directory, "consumer/package.json");
  const pin = { package: "provider", version: "0.9.0", sha256: "a".repeat(64) };
  writeFileSync(file, JSON.stringify({
    name: "consumer", version: "1.0.0", dependencies: { provider: "1.0.0" }, bsb: { schemaPackages: [pin], schemaFragments: [pin] }
  }));
  const run = (...args) => spawnSync(process.execPath, [script.pathname, ...args], { cwd: directory });
  assert.equal(run("1.0.0", "--check").status, 1);
  assert.equal(run("1.0.1").status, 0);
  assert.equal(run("1.0.1", "--check").status, 0);
  assert.deepEqual(JSON.parse(readFileSync(file)).bsb.schemaPackages, [{ ...pin, version: "1.0.1" }]);
  const stale = JSON.parse(readFileSync(file));
  stale.bsb.schemaFragments[0].version = "1.0.0";
  writeFileSync(file, JSON.stringify(stale));
  assert.equal(run("1.0.1", "--check").status, 1, "stale fragment version must fail the release check");
  for (const version of ["1.0.2-alpha.0", "1.0.2-beta.1", "1.0.2-rc.1", "1.0.2-dev.12"]) {
    assert.equal(run(version).status, 0);
    assert.equal(run(version, "--check").status, 0);
    const consumer = JSON.parse(readFileSync(file));
    assert.deepEqual(consumer.bsb.schemaPackages, [{ ...pin, version }]);
    assert.deepEqual(consumer.bsb.schemaFragments, [{ ...pin, version }]);
    assert.equal(consumer.dependencies.provider, version);
  }
  for (const invalid of ["01.0.2", "1.0.2-rc.01", "1.0.2-beta", "1.0.2-next.1", "^1.0.2"]) {
    assert.equal(run(invalid).status, 1);
  }
  assert.equal(run("1.0.2-dev.12", "--check").status, 0);
});
