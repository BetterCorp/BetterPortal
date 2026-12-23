// Run from the repository root. --sync copies notices without changing license choices.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

const read = file => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
const json = file => JSON.parse(read(file));
const dual = "AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial";
const marker = "SPDX-License-Identifier: " + dual;
const runtime = read("LICENSE");
const mit = read("LICENSE-MIT");
assert(runtime.includes(marker) && runtime.includes("END OF TERMS AND CONDITIONS"));
assert(mit.startsWith("MIT License") && mit.includes("All rights reserved"));

function notice(file, expected) {
  if (process.argv.includes("--sync")) writeFileSync(file, expected);
  assert(read(file) === expected, file + " differs from the canonical notice");
}

const root = json("package.json");
const lock = json("package-lock.json").packages;
for (const dir of ["", ...root.workspaces]) {
  const pkg = dir ? json(dir + "/package.json") : root;
  const demo = dir === "services/nodejs/examples/hello-view";
  assert.equal(pkg.license, demo ? "MIT AND (" + dual + ")" : dual, pkg.name);
  assert.equal(lock[dir].license, pkg.license, pkg.name + " lock metadata");
  if (dir) notice(dir + "/LICENSE", runtime);
  if (demo) notice(dir + "/LICENSE-MIT", mit);
}
for (const dir of ["docs", "spec/examples", "framework/go/examples", "framework/php/examples"]) {
  notice(dir + "/LICENSE", mit);
}
for (const dir of ["framework/go", "framework/php", "framework/python"]) {
  notice(dir + "/LICENSE", runtime);
}
const python = read("framework/python/pyproject.toml");
assert(python.includes('license = "' + dual + '"') && python.includes('license-files = ["LICENSE"]'));
assert.deepEqual(json("framework/php/composer.json").license, ["AGPL-3.0-or-later", "proprietary"]);
for (const name of ["BetterPortal", "BetterPortal.AspNetCore", "BetterPortal.Tool"]) {
  const project = read("framework/dotnet/" + name + "/" + name + ".csproj");
  assert(project.includes("<PackageLicenseFile>LICENSE</PackageLicenseFile>"), name);
  assert(project.includes('Include="../../../LICENSE" Pack="true" PackagePath="/"'), name);
}
for (const file of [
  "framework/nodejs/src/cli/client.ts", "framework/nodejs/src/codegen/emitter.ts",
  "framework/python/betterportal/typegen.py", "framework/dotnet/BetterPortal.Tool/TypeGenerator.cs"
]) {
  assert(read(file).includes(marker), file + " lacks the generated code notice");
}
console.log("BetterPortal license metadata and notices match.");
