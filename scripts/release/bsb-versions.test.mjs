import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => JSON.parse(readFileSync(new URL("../../" + path, import.meta.url)));

test("workspace and service image BSB dependencies use one release", () => {
  const seed = read("deploy/service-images/package.json").dependencies;
  const version = seed["@bsb/base"];
  assert.match(version, /^\d+\.\d+\.\d+$/);
  for (const [name, pin] of Object.entries(seed)) {
    if (name.startsWith("@bsb/")) assert.equal(pin, version, name);
  }
  for (const dir of read("package.json").workspaces) {
    const pkg = read(dir + "/package.json");
    for (const deps of [pkg.dependencies, pkg.devDependencies]) {
      for (const [name, range] of Object.entries(deps ?? {})) {
        if (name.startsWith("@bsb/")) assert.equal(range, name === "@bsb/registry" ? version : "^" + version, dir + " " + name);
      }
    }
  }
  for (const file of ["package-lock.json", "deploy/service-images/seed-lock.json"]) {
    const { packages } = read(file);
    assert.equal(packages["node_modules/@bsb/base"].version, version, file);
    for (const [path, entry] of Object.entries(packages)) {
      if (!/node_modules\/@bsb\/[^/]+$/.test(path)) continue;
      assert.match(path, /^node_modules\/@bsb\//, file + " nested " + path);
      assert.equal(entry.version, version, file + " " + path);
    }
  }
});
