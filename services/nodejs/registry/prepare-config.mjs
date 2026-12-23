// The BSB config-default reader accepts JSON as YAML and does no interpolation.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const config = parse(readFileSync(new URL("./sec-config.yaml", import.meta.url), "utf8"));
const publishers = config.default.services["service-betterportal-registry"].config.publishers;
for (const [name, variable] of [["betterportal", "BP_REGISTRY_TOKEN"], ["community", "BP_COMMUNITY_REGISTRY_TOKEN"]]) {
  const value = process.env[variable];
  if (publishers[name].token !== "${" + variable + "}" || !value || value.length < 16 || /\s/.test(value) || value.includes("${")) {
    throw new Error("Missing or invalid publisher binding for " + name);
  }
  publishers[name].token = value;
}
if (publishers.betterportal.token === publishers.community.token) {
  throw new Error("Registry publishers require distinct credentials");
}
const path = join(mkdtempSync("/dev/shm/bp-registry-"), "config.json");
writeFileSync(path, JSON.stringify(config), { flag: "wx", mode: 0o600 });
process.stdout.write(path);
