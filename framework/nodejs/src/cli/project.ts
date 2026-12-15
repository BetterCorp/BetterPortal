import * as fs from "node:fs";
import * as path from "node:path";
import { BpSchemaOutputSchema, type BpSchemaOutput } from "../contracts/manifest.js";
export { canonicalJson, contractDigest } from "../runtime/contract.js";
import type { BetterPortalProjectConfig, BetterPortalLock } from "../contracts/project.js";
import { BetterPortalLockSchema, BetterPortalProjectConfigSchema, RegistryReferenceSchema } from "../contracts/project.js";
export type { BetterPortalProjectConfig, BetterPortalLock, LockedDependency } from "../contracts/project.js";

export const DEFAULT_REGISTRY_URL = "https://io.betterportal.org";

export function findPackageJson(startDir = process.cwd()): string {
  let dir = path.resolve(startDir);
  while (true) {
    const candidate = path.join(dir, "package.json");
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("No package.json found");
    dir = parent;
  }
}

export function readJsonFile<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

export function writeJsonFile(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = `${JSON.stringify(value, null, 2)}\n`;
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === next) return;
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, next, "utf8");
  fs.renameSync(temp, file);
}

export function readProjectConfig(packageDir: string): BetterPortalProjectConfig {
  const file = path.join(packageDir, "betterportal.json");
  return fs.existsSync(file) ? BetterPortalProjectConfigSchema.parse(readJsonFile(file)) : {};
}

export function readLock(packageDir: string): BetterPortalLock {
  const file = path.join(packageDir, "betterportal.lock.json");
  return fs.existsSync(file) ? BetterPortalLockSchema.parse(readJsonFile(file)) : { dependencies: {} };
}

export function parseContract(value: unknown): BpSchemaOutput {
  return BpSchemaOutputSchema.parse(value);
}

export function readContract(file: string): BpSchemaOutput {
  return parseContract(readJsonFile(file));
}

export function normalizeRegistryUrl(value = DEFAULT_REGISTRY_URL): string {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error("Registry URL must be an absolute HTTPS URL"); }
  const authority = value.split("://")[1]?.split(/[/?#]/)[0] ?? "";
  const host = authority.startsWith("[") ? authority.slice(0, authority.indexOf("]") + 1) : authority.split(":")[0];
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(host.toLowerCase());
  if (/\s|\\/.test(value) || url.username || url.password || authority.includes("@") || value.includes("?") || value.includes("#") || url.port === "0"
    || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) {
    throw new Error("Registry URL requires HTTPS without userinfo, query or fragment (HTTP only on exact loopback)");
  }
  return value.replace(/\/+$/, "");
}

export interface DependencySelector {
  raw: string;
  registryRef?: string;
  pluginId?: string;
  shortName?: string;
  version?: string;
}

export function parseDependencySelector(rawInput: string, defaultNamespace?: string): DependencySelector {
  const raw = rawInput.trim();
  if (!raw) throw new Error("Dependency selector is required");

  const at = raw.lastIndexOf("@");
  const id = at > 0 ? raw.slice(0, at) : raw;
  const version = at > 0 ? raw.slice(at + 1) : undefined;
  if (id.includes("/")) return { raw, registryRef: id, version };
  if (id.includes(".")) return { raw, pluginId: id, version };
  if (defaultNamespace) return { raw, registryRef: `${defaultNamespace}/${id}`, shortName: id, version };
  return { raw, shortName: id, version };
}

export function registryRefParts(registryRef: string): [string, string] {
  const parts = registryRef.split("/");
  if (!RegistryReferenceSchema.safeParse(registryRef).success) {
    throw new Error(`Invalid BetterPortal registry reference: ${registryRef}`);
  }
  return [parts[0], parts[1]];
}
