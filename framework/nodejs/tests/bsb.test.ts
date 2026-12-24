import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withBsbProvider } from "../src/cli/bsb.js";

test("BSB gets real workspace files only during the command and preserves direct installs", t => {
  const root = mkdtempSync(join(tmpdir(), "bp-bsb-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const consumer = join(root, "consumer");
  mkdirSync(consumer);
  writeFileSync(join(consumer, "package.json"), JSON.stringify({
    bsb: { schemaPackages: [{ package: "@betterportal/plugin-bsb" }] }
  }));
  const source = join(root, "provider");
  const target = join(consumer, "node_modules/@betterportal/plugin-bsb");
  mkdirSync(join(root, "node_modules/@betterportal"), { recursive: true });
  symlinkSync(source, join(root, "node_modules/@betterportal/plugin-bsb"), "junction");
  mkdirSync(join(source, "bsb"), { recursive: true });
  mkdirSync(join(source, "lib"));
  writeFileSync(join(source, "package.json"), '{"name":"@betterportal/plugin-bsb"}');
  writeFileSync(join(source, "lib/index.js"), "export {};");
  const schema = "bsb/config-schemas.json";
  writeFileSync(join(source, schema), "{}\n");

  assert.throws(() => withBsbProvider(consumer, () => {
    assert.ok(lstatSync(target).isDirectory());
    assert.equal(readFileSync(join(target, schema), "utf8"), "{}\n");
    assert.ok(existsSync(join(target, "lib/index.js")));
    throw new Error("build failed");
  }), /build failed/);
  assert.ok(!existsSync(target));
  mkdirSync(target);
  writeFileSync(join(target, "package.json"), "{}");
  withBsbProvider(consumer, () => assert.equal(readFileSync(join(target, "package.json"), "utf8"), "{}"));
  assert.ok(existsSync(target));
});
