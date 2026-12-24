import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hash } from "../../.github/actions/preview-environment/catalog.mjs";

const read = file => JSON.parse(readFileSync(file, "utf8"));
const sha = (bytes, algorithm = "sha256", format = "hex") => createHash(algorithm).update(bytes).digest(format);
const registry = "https://io.bsbcode.dev";

// Compare the versioned schema API's wire fields independent of JSON key order.
// The release receipt also binds the complete local document, including dependencies.
function wire({ pluginId, version, configSchema, events, capabilities }) {
  return hash({ pluginId, version, configSchema, events, capabilities });
}

export function records(workspace, source) {
  const pkg = read(workspace + "/package.json");
  if (!pkg.scripts?.["publish:client"]) return [];
  assert.equal(pkg.bsb.orgId, "betterportal");
  const { nodejs } = read(workspace + "/bsb-plugin.json");
  assert.equal(nodejs.length, 1, "Each workspace publishes one plugin");
  const [{ id }] = nodejs;
  assert.match(id, /^service-betterportal-[a-z0-9-]+$/);
  const path = "lib/schemas/" + id + ".json";
  const schema = read(workspace + "/" + path);
  assert.equal(schema.pluginId, id);
  assert.equal(schema.version, pkg.version);
  assert(schema.configSchema && schema.events);
  return [{ workspace, source, id, path, name: pkg.name, version: pkg.version, license: pkg.license,
    private: !!pkg.private, schemaHash: hash(schema), wireHash: wire(schema) }];
}

async function request(url, fetcher) {
  return fetcher(url, { redirect: "error", signal: AbortSignal.timeout(30000), headers: { Accept: "application/json" } });
}

export async function verifyPackage(record, fetcher = fetch) {
  const { name, version, source, path, license, schemaHash } = record;
  const response = await request("https://registry.npmjs.org/" + name + "/" + version, fetcher);
  assert.equal(response.status, 200);
  const pkg = await response.json();
  assert(pkg.name === name && pkg.version === version && pkg.gitHead === source && pkg.license === license,
    "npm metadata differs from release");
  const url = new URL(pkg.dist.tarball);
  assert.equal(url.origin, "https://registry.npmjs.org");
  const archive = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(60000) });
  assert.equal(archive.status, 200);
  const input = Buffer.from(await archive.arrayBuffer());
  assert.equal("sha512-" + sha(input, "sha512", "base64"), pkg.dist.integrity);
  const schema = execFileSync("tar", ["-xzOf", "-", "package/" + path], { input, maxBuffer: 8 * 1024 * 1024 });
  assert.equal(hash(JSON.parse(schema)), schemaHash, "Published schema differs from validated release");
  return pkg.dist.integrity;
}

export async function registered(record, fetcher = fetch) {
  const base = registry + "/plugins/betterportal/" + record.id;
  const response = await request(base + "/" + record.version + "/schema?language=nodejs", fetcher);
  if (response.status === 404) return false;
  assert.equal(response.status, 200);
  assert.equal(wire(await response.json()), record.wireHash, "Catalog schema differs from release");
  // The detail API describes the current version only. Never infer the
  // package or license of an older version from a different release.
  const info = await request(base + "?language=nodejs", fetcher);
  assert.equal(info.status, 200);
  const { plugin } = await info.json();
  assert(plugin?.version === record.version && plugin.package?.nodejs === record.name &&
    plugin.license === record.license && plugin.language === "nodejs", "Catalog metadata differs from release");
  return true;
}

function publish({ workspace }) {
  assert(process.env.BSB_REGISTRY_TOKEN, "Registry credential missing");
  // Use the reviewed publisher from master, even for an older signed release.
  const cli = new URL("../../node_modules/@bsb/base/lib/scripts/bsb-client-cli.js", import.meta.url);
  execFileSync(process.execPath, [fileURLToPath(cli), "publish"],
    { cwd: workspace, stdio: "ignore", timeout: 120000, env: {
      PATH: process.env.PATH, BSB_REGISTRY_URL: registry, BSB_REGISTRY_TOKEN: process.env.BSB_REGISTRY_TOKEN
    } });
}

export async function synchronize(items, check = registered, send = publish) {
  const results = [];
  for (const item of items) {
    let status;
    try {
      if (await check(item)) status = "already verified";
      else {
        // A timeout or concurrent publisher may have committed the version.
        // Only a matching readback can acknowledge it.
        try { await send(item); } catch { status = "publish failed"; }
        if (await check(item)) status = "verified";
        else status ??= "missing after publish";
      }
    } catch { status = "verification failed"; }
    results.push({ ...item, status, verified: ["verified", "already verified"].includes(status) });
  }
  return results;
}

function inventory(source) {
  const root = read("package.json");
  const items = root.workspaces.flatMap(workspace => records(workspace, source));
  assert(items.length && new Set(items.map(item => item.id)).size === items.length);
  assert(items.every(item => item.version === root.version));
  return items;
}

async function main() {
  const [mode, dir, workspace] = process.argv.slice(2);
  const source = process.env.SOURCE;
  assert.match(source, /^[0-9a-f]{40}$/);
  if (mode === "record") {
    for (const item of records(workspace, source)) {
      writeFileSync(dir + "/" + item.id + ".json", JSON.stringify(item));
    }
    return;
  }
  const items = inventory(source);
  for (const item of items) assert.deepEqual(read(dir + "/" + item.id + ".json"), item, "Release receipt mismatch: " + item.id);
  if (mode === "verify") {
    for (const item of items) {
      if (!item.private) console.log(item.id, await verifyPackage(item));
    }
    return;
  }
  assert.equal(mode, "sync");
  const results = await synchronize(items);
  for (const result of results) {
    const line = result.id + " " + result.version + " " + result.wireHash + " " + result.status;
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, "- " + line + "\n");
  }
  if (!results.every(item => item.verified)) throw new Error("BSB sync incomplete. Keep new Vault grants disabled. Retry only this workflow.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
