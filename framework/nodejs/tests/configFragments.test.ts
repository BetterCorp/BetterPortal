import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { configOverridePaths } from "@bsb/base";
import * as av from "anyvali";

const name = "@betterportal/framework";
const file = "bsb/config-fragments.json";
const sha256 = "5fa82858b4f4d32fe818b80dda513214351d0477d4424829fae5006386162195";

test("packed UUID config fragments match runtime and require exact pins in a hoisted consumer", async t => {
  // Use the workspace's locked dependencies, but load the provider and CLI from the archive.
  const workspace = join(import.meta.dirname, "..");
  const root = mkdtempSync(join(import.meta.dirname, "fragments-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const provider = join(root, "node_modules", name);
  mkdirSync(provider, { recursive: true });
  const archive = execFileSync("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", root],
    { cwd: workspace, encoding: "utf8" }).trim();
  execFileSync("tar", ["-xf", join(root, archive), "--strip-components=1", "-C", provider]);
  const cwd = join(root, "consumer");
  const id = "service-uuid-example";
  const plugin = join(cwd, "src/plugins", id);
  mkdirSync(plugin, { recursive: true });
  const manifest = join(cwd, "package.json");
  const resolve = createRequire(manifest).resolve;
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  const pkg = read(join(provider, "package.json"));
  const { UuidV7Schema } = await import(pathToFileURL(resolve(name)).href);
  assert.equal(pkg.exports["./" + file], "./" + file);
  const bytes = readFileSync(resolve(name + "/" + file));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256);
  assert.deepEqual(JSON.parse(bytes.toString()), {
    formatVersion: 1, fragments: [{ name: "UuidV7Schema", document: UuidV7Schema.export("portable") }]
  });

  const pin = { package: name, version: pkg.version, sha256, fragments: ["UuidV7Schema"] };
  function build(selection = pin) {
    writeFileSync(manifest, JSON.stringify({
      name: "uuid-example", version: "1.0.0", type: "module", dependencies: { [name]: pkg.version },
      bsb: { orgId: "example", schemaFragments: [selection] }
    }));
    return spawnSync(process.execPath, [join(provider, pkg.bin.bp), "run", "bsb-build"], { cwd, encoding: "utf8" });
  }
  writeFileSync(join(cwd, "tsconfig.json"), JSON.stringify({
    compilerOptions: { module: "NodeNext", target: "ES2022", outDir: "lib", rootDir: "src", strict: true, skipLibCheck: true },
    include: ["src/**/*.ts"]
  }));
  const source = (strict: boolean) => `
import { createConfigSchema } from "@bsb/base";
import { UuidV7Schema as Id } from "@betterportal/framework";
import * as av from "anyvali";
const Config = createConfigSchema({ name: "${id}", description: "UUID example" }, av.object({
  id: Id,
  parent: av.optional(av.nullable(Id)),
  related: av.array(Id).maxItems(2).default([]),
  rows: av.optional(av.array(av.object({ id: Id }).unknownKeys("reject")))
})${strict ? '.unknownKeys("reject")' : ""});
export class Plugin {
  static Config = Config;
}
`;
  writeFileSync(join(plugin, "index.ts"), source(false));
  const built = build();
  assert.equal(built.status, 0, built.stdout + built.stderr);
  const staged = join(cwd, "node_modules", name);
  assert.ok(!existsSync(staged));
  const { configSchema } = read(join(cwd, "lib/schemas", id + ".json"));
  assert.deepEqual(configOverridePaths(configSchema), []);
  const extracted = av.importSchema(configSchema);
  const runtime = av.object({
    id: UuidV7Schema,
    parent: av.optional(av.nullable(UuidV7Schema)),
    related: av.array(UuidV7Schema).maxItems(2).default([]),
    rows: av.optional(av.array(av.object({ id: UuidV7Schema }).unknownKeys("reject")))
  });
  const valid = "01234567-89ab-7cde-8012-3456789abcde";
  const invalid = valid.replace("-7", "-4");
  for (const value of [{ id: valid }, { id: valid, parent: null }, { id: valid, parent: valid, related: [valid] }]) {
    assert.deepEqual(extracted.parse(value), runtime.parse(value));
  }
  for (const value of [{}, { id: invalid }, { id: valid.toUpperCase() }, { id: valid, parent: invalid },
    { id: valid, rows: [{ id: invalid }] }, { id: valid, related: [invalid] }, { id: valid, related: [valid, valid, valid] }]) {
    assert.throws(() => runtime.parse(value));
    assert.throws(() => extracted.parse(value));
  }

  // The root policy applies through optional arrays, including strict children.
  const input = { id: valid, rows: [{ id: valid, extra: true }] };
  const clean = { id: valid, related: [], rows: [{ id: valid }] };
  assert.deepEqual(runtime.parse(input), clean);
  assert.deepEqual(extracted.parse(input), clean);
  writeFileSync(join(plugin, "index.ts"), source(true));
  const strictBuild = build();
  assert.equal(strictBuild.status, 0, strictBuild.stdout + strictBuild.stderr);
  const strict = read(join(cwd, "lib/schemas", id + ".json")).configSchema;
  assert.deepEqual(configOverridePaths(strict), []);
  for (const schema of [runtime.unknownKeys("reject"), av.importSchema(strict)]) {
    assert.deepEqual(schema.parse(clean), clean);
    assert.throws(() => schema.parse(input));
  }

  for (const version of ["0.0.0", "^" + pkg.version]) {
    const failed = build({ ...pin, version });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stdout + failed.stderr, /identity|exact version/);
  }
  writeFileSync(join(provider, file), bytes.toString() + "\n");
  const drift = build();
  assert.notEqual(drift.status, 0);
  assert.match(drift.stdout + drift.stderr, /digest mismatch/);
  assert.ok(!existsSync(staged));
  writeFileSync(join(provider, file), bytes);
  delete pkg.exports["./" + file];
  writeFileSync(join(provider, "package.json"), JSON.stringify(pkg));
  const missingExport = build();
  assert.notEqual(missingExport.status, 0);
  assert.match(missingExport.stdout + missingExport.stderr, /export mismatch/);
});
