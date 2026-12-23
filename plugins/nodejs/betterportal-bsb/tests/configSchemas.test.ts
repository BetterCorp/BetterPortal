import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import * as av from "anyvali";
import { assertNoConfigOverrides, configOverridePaths } from "@bsb/base";
import { pathToFileURL } from "node:url";

const file = "bsb/config-schemas.json";

test("npm pack ships portable config-only markers with stable bytes and reviewed consumer pins", async t => {
  function pack() {
    // Start without lib or bsb so stale workspace output cannot satisfy the test.
    const cwd = mkdtempSync(join(import.meta.dirname, "pack-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    for (const entry of ["src", "scripts", "LICENSE", "package.json", "tsconfig.json", "README.md", ".gitignore"]) {
      cpSync(join(import.meta.dirname, "..", entry), join(cwd, entry), { recursive: true });
    }
    execFileSync("npm", ["pack", "--silent"], { cwd, stdio: "inherit" });
    const [archive] = readdirSync(cwd).filter(entry => entry.endsWith(".tgz"));
    execFileSync("tar", ["-xf", archive], { cwd, stdio: "inherit" });
    const read = (path: string) => readFileSync(join(cwd, "package", path));
    const pkg = JSON.parse(read("package.json").toString("utf8"));
    assert.equal(pkg.name, "@betterportal/plugin-bsb");
    assert.equal(pkg.exports["."].import, "./lib/index.js");
    assert.equal(pkg.exports["."].types, "./lib/index.d.ts");
    assert.ok(read("lib/index.d.ts").length > 0);
    assert.equal(pkg.exports[`./${file}`], `./${file}`);
    const bytes = read(file);
    assert.deepEqual(bytes, readFileSync(join(cwd, file)));
    return { bytes, entry: pathToFileURL(join(cwd, "package", pkg.exports["."].import)).href };
  }

  const first = pack();
  const second = pack();
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  assert.equal(hash(first.bytes), hash(second.bytes));
  const provider = await import(first.entry);
  const names = ["BetterPortalConfigSchema", "BetterPortalManagerConfigSchema"];
  const schemas = names.map(name => ({ name, document: provider[name].export("portable") }));
  assert.deepEqual(first.bytes, Buffer.from(JSON.stringify({ formatVersion: 1, schemas }, null, 2) + "\n"));
  assert.equal("BetterPortalPreviewOverridePaths" in provider, false);

  const root = join(import.meta.dirname, "../../../..");
  const read = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8"));
  const version = read("plugins/nodejs/betterportal-bsb/package.json").version;
  let consumers = 0;
  for (const dir of read("package.json").workspaces) {
    const pkg = read(dir + "/package.json");
    if (!pkg.dependencies?.["@betterportal/plugin-bsb"]) continue;
    const manager = pkg.name === "@betterportal/config-manager";
    assert.equal(pkg.dependencies["@betterportal/plugin-bsb"], version);
    assert.deepEqual(pkg.bsb.schemaPackages, [{
      package: "@betterportal/plugin-bsb", version, sha256: hash(first.bytes), schemas: [names[manager ? 1 : 0]]
    }], dir);
    consumers++;
  }
  assert.equal(consumers, 9);
  const [{ document }, manager] = schemas;
  assertNoConfigOverrides(manager.document);
  const fields = ["controlPlaneUrl", "previewConfigKey", "serviceApiKey"];
  assert.deepEqual(configOverridePaths(document), fields);
  for (const key of ["previewConfigKey", "serviceApiKey"]) {
    const metadata = document.root.schema.properties[key].schema.metadata;
    assert.equal(metadata.sensitive, true);
    assert.equal(metadata.writeonly, true);
  }
  const settings = av.importSchema(document);
  assert.deepEqual(settings.parse({}), provider.BetterPortalManagerConfigSchema.parse({}));
  assert.equal(settings.parse(undefined), undefined);
  const composed = av.object({
    betterportal: settings,
    renamed: settings,
    group: av.optional(av.object({ portal: settings }))
  });
  for (const mode of ["portable", "extended"] as const) {
    const output = composed.export(mode);
    const expected = ["betterportal", "group.portal", "renamed"].flatMap(key => fields.map(field => key + "." + field));
    assert.deepEqual(configOverridePaths(output), expected);
    assert.throws(() => assertNoConfigOverrides(output), /only valid on config/);
    const legacy = { ...output, extensions: { bsb: { envOverridePaths: expected } } };
    assert.throws(() => configOverridePaths(legacy), /Legacy/);
  }
});
