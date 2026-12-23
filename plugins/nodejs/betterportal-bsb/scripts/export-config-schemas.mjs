import { mkdir, writeFile } from "node:fs/promises";
import * as plugin from "../lib/index.js";

// Use the same public bindings that service authors import.
const schemas = ["BetterPortalConfigSchema", "BetterPortalManagerConfigSchema"].map(name => {
  const document = plugin[name].export("portable");
  if (document.anyvaliVersion !== "1.0" || document.schemaVersion !== "1.1" || !document.root) {
    throw new Error('Unsupported AnyVali document for ' + name);
  }
  return { name, document };
});
const manifest = { formatVersion: 1, schemas };
const directory = new URL("../bsb/", import.meta.url);
await mkdir(directory, { recursive: true });
await writeFile(new URL("config-schemas.json", directory), JSON.stringify(manifest, null, 2) + "\n", "utf8");
