import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const file = "bsb/config-schemas.json";

test("npm pack ships the public extended schema and override paths with stable bytes", async t => {
  function pack() {
    // Start without lib or bsb so stale workspace output cannot satisfy the test.
    const cwd = mkdtempSync(join(import.meta.dirname, "pack-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    for (const entry of ["src", "scripts", "package.json", "tsconfig.json", "README.md", ".gitignore"]) {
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
  const { BetterPortalConfigSchema, BetterPortalPreviewOverridePaths } = await import(first.entry);
  const document = BetterPortalConfigSchema.export("extended");
  assert.equal(document.anyvaliVersion, "1.0");
  assert.equal(document.schemaVersion, "1.1");
  const expected = {
    formatVersion: 1,
    schemas: [{
      name: "BetterPortalConfigSchema",
      document,
      envOverridePaths: { name: "BetterPortalPreviewOverridePaths", paths: BetterPortalPreviewOverridePaths }
    }]
  };
  assert.deepEqual(first.bytes, Buffer.from(JSON.stringify(expected, null, 2) + "\n", "utf8"));
});
