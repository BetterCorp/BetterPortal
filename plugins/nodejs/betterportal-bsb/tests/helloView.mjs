// Opt-in paired build using the same schema pin as the workspace.
import assert from "node:assert/strict";
import { configOverridePaths } from "@bsb/base";
import { importSchema } from "anyvali";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../../..");
const candidate = process.argv[2];
if (!candidate?.endsWith(".tgz")) throw new Error("Pass the local @bsb/base candidate tarball");
const base = realpathSync(candidate);
const scratch = join(root, ".tmp-run");
mkdirSync(scratch, { recursive: true });
const cwd = mkdtempSync(join(scratch, "hello-view-"));
console.log("Paired build directory", cwd);
const source = join(root, "services/nodejs/examples/hello-view");
for (const file of ["package.json", "tsconfig.json", "betterportal.json", "betterportal-logo.png", "README.md", "src"]) {
  cpSync(join(source, file), join(cwd, file), {
    recursive: true,
    filter: path => ![".bsb", ".bp-generated"].includes(basename(path))
  });
}

const provider = "@betterportal/plugin-bsb";
const framework = "@betterportal/framework";
for (const name of [framework, provider]) {
  execFileSync("npm", ["pack", "-w", name, "--pack-destination", cwd], { cwd: root, stdio: "inherit" });
}
const packages = readdirSync(cwd).filter(file => file.endsWith(".tgz")).map(file => join(cwd, file));
assert.equal(packages.length, 2);
execFileSync("npm", ["install", "--include=dev", "--no-save", ...packages, base], { cwd, stdio: "inherit" });

const read = file => readFileSync(join(cwd, file));
const project = JSON.parse(read("package.json"));
// Check npm's install record so a registry fallback with the same version cannot pass.
const lock = JSON.parse(read("node_modules/.package-lock.json"));
const integrity = path => "sha512-" + createHash("sha512").update(readFileSync(path)).digest("base64");
const expected = new Set(packages.map(integrity));
for (const name of [framework, provider, "@bsb/base"]) {
  const key = `node_modules/${name}`;
  const directory = join(cwd, key);
  assert.equal(realpathSync(directory), directory, `Expected a direct installation of ${name}`);
  const actual = lock.packages[key].integrity;
  if (name === "@bsb/base") assert.equal(actual, integrity(base));
  else assert.ok(expected.delete(actual), `Expected the local ${name} tarball`);
}
const installed = `node_modules/${provider}`;
const pkg = JSON.parse(read(`${installed}/package.json`));
assert.equal(pkg.name, provider);
assert.equal(pkg.version, project.dependencies[provider]);
assert.match(pkg.version, /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-(?:alpha|beta|rc|dev)\.(?:0|[1-9]\d*))?$/);
const file = "./bsb/config-schemas.json";
assert.equal(pkg.exports[file], file);
const bytes = read(`${installed}/${file}`);
assert.deepEqual(bytes, readFileSync(join(import.meta.dirname, "..", file)));
assert.deepEqual(project.bsb.schemaPackages, [{
  package: provider,
  version: pkg.version,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  schemas: ["BetterPortalConfigSchema"]
}]);
execFileSync("npm", ["run", "build"], { cwd, stdio: "inherit" });
const [plugin] = JSON.parse(read("bsb-plugin.json")).nodejs;
const { configSchema } = JSON.parse(read(`src/.bsb/schemas/${plugin.id}.json`));
const [schema] = JSON.parse(bytes).schemas;
assert.deepEqual(configSchema.root.properties.betterportal, importSchema(schema.document).export("extended").root);
assert.deepEqual(configOverridePaths(configSchema), ["betterportal.controlPlaneUrl", "betterportal.previewConfigKey", "betterportal.serviceApiKey"]);
assert.equal(configSchema.extensions?.bsb?.envOverridePaths, undefined);
const contracts = readdirSync(join(cwd, "lib/bp-contracts")).filter(file => file.endsWith(".json"));
assert.equal(contracts.length, 1);
assert.ok(JSON.parse(read("lib/bp-contracts/" + contracts[0])), "Expected generated BetterPortal contract");
