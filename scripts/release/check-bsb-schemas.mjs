import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertNoConfigOverrides, configOverridePaths } from "@bsb/base";
import { pins, contentHash } from "../../.github/actions/preview-environment/catalog.mjs";
import { importSchema } from "anyvali";

const read = file => JSON.parse(readFileSync(file, "utf8"));
const requested = process.argv.slice(2);
const workspaces = read("package.json").workspaces;

function check(document, label, config = false) {
  try {
    if (config) configOverridePaths(document);
    else assertNoConfigOverrides(document);
    importSchema(document);
  } catch (error) {
    throw new Error(`${label}: ${error.message}`, { cause: error });
  }
}

for (const workspace of requested.length ? requested : workspaces) {
  assert(workspaces.includes(workspace), `Unknown workspace ${workspace}`);
  const pkg = read(join(workspace, "package.json"));
  const file = join(workspace, "bsb-plugin.json");
  if (!pkg.scripts?.["publish:client"] && !existsSync(file)) continue;

  const { nodejs } = read(file);
  assert(Array.isArray(nodejs) && nodejs.length, `Missing Node plugins in ${file}`);
  for (const { id } of nodejs) {
    // Match bsb-client-cli publish, including event payloads and optional results.
    const schema = read(join(workspace, "lib", "schemas", `${id}.json`));
    const descriptor = read(join(workspace, "lib", "schemas", `${id}.plugin.json`));
    assert.equal(descriptor.version, pkg.version, `Stale plugin descriptor for ${id}`);
    assert.equal(descriptor.packages.nodejs, pkg.name, `Wrong package for ${id}`);
    assert.equal(schema.pluginId, id);
    assert.equal(schema.version, pkg.version, `Stale schema for ${id}`);
    const pin = Object.values(pins).find(([plugin]) => id === plugin);
    check(schema.configSchema, `${id}.configSchema`, !!pin);
    if (pin) assert.equal(contentHash(schema), pin[1], "Review the preview catalog fingerprint for " + id);
    for (const [name, event] of Object.entries(schema.events)) {
      check(event.inputSchema, `${id}.${name}.inputSchema`);
      if (event.outputSchema != null) check(event.outputSchema, `${id}.${name}.outputSchema`);
    }
    console.log(`Validated ${id} ${schema.version}`);
  }
}
