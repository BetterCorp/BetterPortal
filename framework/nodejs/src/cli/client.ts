import { referencePattern, invalidText } from "../runtime/publicError.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { DependencyAliasSchema, LockedDependencySchema, RegistryPackageListSchema, RegistryReferenceSchema } from "../contracts/project.js";
import type { BpSchemaOutput } from "../contracts/manifest.js";
import {
  contractDigest,
  findPackageJson,
  normalizeRegistryUrl,
  parseContract,
  parseDependencySelector,
  readContract,
  readJsonFile,
  readLock,
  readProjectConfig,
  registryRefParts,
  writeJsonFile,
  type BetterPortalProjectConfig,
  type DependencySelector,
  type LockedDependency
} from "./project.js";

interface PackageJson {
  workspaces?: string[];
  betterportal?: { routes?: string[] };
}

interface ContractCandidate {
  root: string;
  registryRef?: string;
  file: string;
  contract: BpSchemaOutput;
}

function repoRoot(start: string): string {
  let current = path.resolve(start);
  while (true) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return start;
    current = parent;
  }
}

function contractFiles(root: string): string[] {
  const direct = path.join(root, "bp-contract.json");
  const dir = path.join(root, "lib", "bp-contracts");
  return [
    ...(fs.existsSync(direct) ? [direct] : []),
    ...(fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => path.join(dir, name))
      : [])
  ];
}

function candidateFromRoot(root: string): ContractCandidate[] {
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return [];
  let config: BetterPortalProjectConfig;
  try {
    config = readProjectConfig(root);
  } catch {
    // Invalid sibling/package configuration must not block unrelated local discovery.
    return [];
  }
  const candidates: ContractCandidate[] = [];
  for (const file of contractFiles(root)) {
    try {
      candidates.push({ root, registryRef: config.registryRef, file, contract: readContract(file) });
    } catch {
      // A sibling with an invalid/stale contract is not a valid local override.
    }
  }
  return candidates;
}

function localRoots(packageDir: string, explicitPath?: string, devPaths: string[] = []): string[] {
  if (explicitPath) return [path.resolve(packageDir, explicitPath)];
  const root = repoRoot(packageDir);
  const roots = new Set<string>();
  const rootPackageFile = path.join(root, "package.json");
  if (fs.existsSync(rootPackageFile)) {
    const rootPackage = readJsonFile<PackageJson>(rootPackageFile);
    for (const workspace of rootPackage.workspaces ?? []) {
      if (!workspace.includes("*")) roots.add(path.resolve(root, workspace));
    }
  }
  const nodeModules = path.join(packageDir, "node_modules");
  if (fs.existsSync(nodeModules)) roots.add(nodeModules);
  const parent = path.dirname(root);
  for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
    if (entry.isDirectory()) roots.add(path.join(parent, entry.name));
  }
  for (const extra of devPaths) {
    roots.add(path.resolve(packageDir, extra));
  }
  return [...roots];
}

function nestedPackageRoots(root: string): string[] {
  if (path.basename(root) !== "node_modules") return [root];
  const result: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const first = path.join(root, entry.name);
    if (entry.name.startsWith("@")) {
      for (const scoped of fs.readdirSync(first, { withFileTypes: true })) {
        if (scoped.isDirectory()) result.push(path.join(first, scoped.name));
      }
    } else result.push(first);
  }
  return result;
}

function matches(candidate: Pick<ContractCandidate, "registryRef" | "contract">, selector: DependencySelector): boolean {
  if (selector.pluginId && candidate.contract.manifest.pluginId !== selector.pluginId) return false;
  if (selector.registryRef && candidate.registryRef !== selector.registryRef) return false;
  if (selector.version && selector.version !== "latest" && candidate.contract.manifest.version !== selector.version) return false;
  if (selector.shortName) {
    const refName = candidate.registryRef?.split("/")[1];
    const idName = candidate.contract.manifest.pluginId.split(".").at(-1);
    if (selector.shortName !== refName && selector.shortName !== idName) return false;
  }
  return true;
}

function findLocal(packageDir: string, selector: DependencySelector, explicitPath?: string, devPaths: string[] = []): ContractCandidate | null {
  const found = localRoots(packageDir, explicitPath, devPaths)
    .flatMap(nestedPackageRoots)
    .flatMap(candidateFromRoot)
    .filter((candidate) => matches(candidate, selector));
  const identities = new Set(found.map((candidate) => `${candidate.registryRef ?? ""}|${candidate.contract.manifest.pluginId}`));
  if (identities.size > 1) {
    throw new Error(`Local dependency selector "${selector.raw}" is ambiguous: ${found.map((item) => item.root).join(", ")}`);
  }
  return found[0] ?? null;
}

async function fetchRegistry(selector: DependencySelector, registryUrl?: string): Promise<{ registryRef: string; contract: BpSchemaOutput }> {
  const base = normalizeRegistryUrl(registryUrl);
  const version = encodeURIComponent(selector.version ?? "latest");
  let url: string;
  if (selector.registryRef) {
    const [namespace, name] = registryRefParts(selector.registryRef);
    url = `${base}/v1/packages/${namespace}/${name}/${version}/schema.json`;
  } else if (selector.pluginId) {
    url = `${base}/v1/plugin-ids/${encodeURIComponent(selector.pluginId)}/${version}/schema.json`;
  } else {
    url = `${base}/v1/packages?name=${encodeURIComponent(selector.shortName ?? "")}`;
  }
  const response = await fetch(url, { headers: { Accept: "application/json" }, redirect: "error" });
  if (!response.ok) throw new Error(`Registry lookup failed (${response.status}): ${selector.raw}`);
  const body = await response.json() as unknown;
  if (!selector.registryRef && !selector.pluginId) {
    const packages = RegistryPackageListSchema.parse(body);
    if (packages.length !== 1) throw new Error(`Registry selector "${selector.raw}" matched ${packages.length} packages; use the full reference`);
    const resolved = packages[0];
    if (resolved.registryRef.split("/")[1] !== selector.shortName) {
      throw new Error(`Registry returned a different package reference for ${selector.raw}`);
    }
    if (selector.version && selector.version !== "latest") {
      return fetchRegistry({ ...selector, registryRef: resolved.registryRef, pluginId: resolved.contract.manifest.pluginId }, registryUrl);
    }
    assertDependencyIdentity(resolved.contract, selector);
    return { registryRef: resolved.registryRef, contract: resolved.contract };
  }
  const contract = parseContract(body);
  const registryRef = selector.registryRef ?? String(response.headers.get("BP-Registry-Ref") ?? "");
  RegistryReferenceSchema.parse(registryRef);
  const advertisedRef = response.headers.get("BP-Registry-Ref");
  if (advertisedRef !== null && advertisedRef !== registryRef) {
    throw new Error(`Registry returned a different package reference for ${selector.raw}`);
  }
  assertDependencyIdentity(contract, selector);
  return { registryRef, contract };
}

function assertDependencyIdentity(contract: BpSchemaOutput, selector: DependencySelector, locked?: LockedDependency): void {
  if ((selector.pluginId && contract.manifest.pluginId !== selector.pluginId)
    || (selector.version && selector.version !== "latest" && contract.manifest.version !== selector.version)
    || (locked && !matches({ registryRef: locked.registryRef, contract }, selector))
    || (locked && (contract.manifest.pluginId !== locked.pluginId || contract.manifest.version !== locked.version))) {
    throw new Error(`Dependency identity or version changed: ${selector.raw}`);
  }
}

function schemaType(document: unknown): string {
  if (!document || typeof document !== "object" || Object.keys(document as object).length === 0) return "unknown";
  const value = document as Record<string, unknown>;
  const definitions = (value.definitions ?? {}) as Record<string, unknown>;
  return nodeType((value.root ?? value) as unknown, definitions);
}

function hasSchema(document: unknown): boolean {
  return !!document && typeof document === "object" && Object.keys(document as object).length > 0;
}

function schemaInputRequired(document: unknown): boolean {
  if (!hasSchema(document)) return false;
  const value = document as Record<string, unknown>;
  const root = (value.root ?? value) as Record<string, unknown>;
  if (root.kind === "optional" || "default" in root) return false;
  return root.kind !== "object" || (Array.isArray(root.required) && root.required.length > 0);
}

function nodeType(
  input: unknown,
  definitions: Record<string, unknown>,
  resolving = new Set<string>()
): string {
  if (!input || typeof input !== "object") return "unknown";
  const node = input as Record<string, unknown>;
  switch (node.kind) {
    case "string": return "string";
    case "int":
    case "float32":
    case "float64":
    case "int8":
    case "int16":
    case "int32":
    case "int64":
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64":
    case "number": return "number";
    case "bool": return "boolean";
    case "never": return "never";
    case "any":
    case "unknown": return "unknown";
    case "null": return "null";
    case "literal": return JSON.stringify(node.value);
    case "enum": return Array.isArray(node.values) ? node.values.map((value) => JSON.stringify(value)).join(" | ") || "never" : "unknown";
    case "array": return `Array<${nodeType(node.items, definitions, resolving)}>`;
    case "tuple": return Array.isArray(node.items)
      ? `[${node.items.map((item) => nodeType(item, definitions, resolving)).join(", ")}]`
      : "unknown";
    case "record": return `Record<string, ${nodeType(node.values ?? node.valueSchema, definitions, resolving)}>`;
    case "optional": return `${nodeType(node.schema ?? node.inner, definitions, resolving)} | undefined`;
    case "nullable": return `${nodeType(node.schema ?? node.inner, definitions, resolving)} | null`;
    case "union": return Array.isArray(node.variants)
      ? node.variants.map((variant) => nodeType(variant, definitions, resolving)).join(" | ") || "never"
      : "unknown";
    case "intersection": return Array.isArray(node.allOf)
      ? node.allOf.map((schema) => nodeType(schema, definitions, resolving)).join(" & ") || "unknown"
      : "unknown";
    case "ref": {
      const name = typeof node.ref === "string" ? node.ref.replace("#/definitions/", "") : "";
      if (name === "BetterPortalJsonValue") return "JsonValue";
      if (!name || resolving.has(name) || !(name in definitions)) return "unknown";
      const nextResolving = new Set(resolving);
      nextResolving.add(name);
      return nodeType(definitions[name], definitions, nextResolving);
    }
    case "object": {
      const properties = (node.properties ?? {}) as Record<string, unknown>;
      const required = new Set(Array.isArray(node.required) ? node.required.map(String) : []);
      const fields = Object.entries(properties).map(([name, child]) => {
        const optional = required.has(name) ? "" : "?";
        return `${JSON.stringify(name)}${optional}: ${nodeType(child, definitions, resolving)}`;
      });
      return `{ ${fields.join("; ")} }`;
    }
    default: return "unknown";
  }
}

function safeName(value: string): string {
  const words = value.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const joined = words.map((word) => word[0].toUpperCase() + word.slice(1)).join("");
  return /^[0-9]/.test(joined) ? `V${joined}` : joined || "View";
}

export function emitTypeScriptClient(_alias: string, contract: BpSchemaOutput): string {
  const memberTokens = /[{}]|("(?:\\.|[^"\\])*")(\s*:)?/g;
  const lines = [
    "// AUTO-GENERATED by BetterPortal - DO NOT EDIT",
    "// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial",
    "export type JsonValue = string | number | boolean | null | { [key: string]: JsonValue } | JsonValue[];",
    "",
    `export class BPClientError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly publicMessage?: string;

  constructor(status: number, approved?: { code: string; message: string }) {
    super(approved?.message ?? "BetterPortal request failed: " + status);
    this.name = "BPClientError";
    this.status = status;
    if (approved) {
      this.code = approved.code;
      this.publicMessage = approved.message;
    }
  }
}

async function bpFailure(response: Response): Promise<BPClientError> {
  const { status, headers, body } = response;
  const fallback = new BPClientError(status);
  if (!body || body.locked) return fallback;
  const reader = body.getReader();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, 1000);
  try {
    if (status < 400 || status > 599 ||
        headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json" ||
        Number(headers.get("content-length")) > 4096) return fallback;
    const bytes = new Uint8Array(4096);
    let used = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) return fallback;
      if (done) break;
      if (used + value.length > bytes.length) return fallback;
      bytes.set(value, used);
      used += value.length;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used));
    const data = JSON.parse(text);
    // JSON.parse validates syntax but keeps only the last value of a repeated key.
    // Consume whole strings so punctuation inside a value cannot change object scope.
    const objects: Set<string>[] = [];
    for (const [token, quoted, colon] of text.matchAll(${memberTokens})) {
      if (token === "{") objects.push(new Set());
      else if (token === "}") objects.pop();
      else if (colon) {
        const keys = objects[objects.length - 1];
        const key: string = JSON.parse(quoted);
        if (keys.has(key)) return fallback;
        keys.add(key);
      }
    }
    const { code, message } = data?.publicError ?? {};
    if (typeof code === "string" && code.length <= 96 && ${referencePattern}.test(code)
        && typeof message === "string" && message.trim() && message.length <= 256
        && !${invalidText}.test(message) && data.error === message) {
      return new BPClientError(status, { code, message });
    }
  } catch {
    // The HTTP status survives incomplete or malformed error bodies.
  } finally {
    clearTimeout(timer);
    if (!timedOut) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return fallback;
}
`,
    "export interface BPClientRuntime {",
    "  baseUrl: string;",
    "  token?: string | (() => string | Promise<string>);",
    "  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);",
    "  fetch?: typeof globalThis.fetch;",
    "}",
    "",
    "interface BPRequestInput { params?: object; query?: object; headers?: object; body?: unknown }",
    "",
    "async function bpRequest<T>(runtime: BPClientRuntime, method: string, route: string, input: BPRequestInput = {}): Promise<T> {",
    "  let pathname = route.replace(/:([A-Za-z][A-Za-z0-9]*)/g, (_match, name: string) => {",
    "    const value = input.params ? Reflect.get(input.params, name) : undefined;",
    "    if (value === undefined || value === null) throw new Error(`Missing route parameter: ${name}`);",
    "    return encodeURIComponent(String(value));",
    "  });",
    "  const base = new URL(runtime.baseUrl.endsWith('/') ? runtime.baseUrl : runtime.baseUrl + '/');",
    "  const url = new URL(pathname, base);",
    "  if (url.origin !== base.origin || url.username || url.password || !['https:', 'http:'].includes(url.protocol)) throw new Error('BetterPortal route must stay on the configured service origin');",
    "  for (const [name, value] of Object.entries(input.query ?? {})) {",
    "    if (value === undefined || value === null) continue;",
    "    for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(name, String(item));",
    "  }",
    "  const token = typeof runtime.token === 'function' ? await runtime.token() : runtime.token;",
    "  const runtimeHeaders = typeof runtime.headers === 'function' ? await runtime.headers() : runtime.headers;",
    "  const response = await (runtime.fetch ?? globalThis.fetch)(url, {",
    "    method,",
    "    redirect: 'error',",
    "    headers: { Accept: 'application/json', ...(input.body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(runtimeHeaders ?? {}), ...(input.headers ?? {}) },",
    "    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) })",
    "  });",
    "  if (!response.ok) throw await bpFailure(response);",
    "  return await response.json() as T;",
    "}",
    ""
  ];
  for (const view of contract.manifest.views) {
    const route = contract.routes.find((candidate) => candidate.viewId === view.viewId);
    for (const operation of view.operations) {
      const name = safeName(operation.operationId);
      const paramNames = route?.paramNames ?? [];
      const inputs = [
        {
          key: "params",
          type: hasSchema(view.paramsSchema)
            ? schemaType(view.paramsSchema)
            : `{ ${paramNames.map((param) => `${JSON.stringify(param)}: string`).join("; ")} }`,
          present: paramNames.length > 0 || hasSchema(view.paramsSchema),
          required: paramNames.length > 0 || schemaInputRequired(view.paramsSchema)
        },
        { key: "query", type: schemaType(operation.querySchema), present: hasSchema(operation.querySchema), required: schemaInputRequired(operation.querySchema) },
        { key: "headers", type: schemaType(operation.headersSchema), present: hasSchema(operation.headersSchema), required: schemaInputRequired(operation.headersSchema) },
        { key: "body", type: schemaType(operation.bodySchema), present: hasSchema(operation.bodySchema), required: schemaInputRequired(operation.bodySchema) }
      ].filter((input) => input.present);
      if (inputs.length === 0) {
        lines.push(`export type ${name}Input = never;`);
      } else {
        lines.push(`export interface ${name}Input {`);
        for (const input of inputs) {
          lines.push(`  ${input.key}${input.required ? "" : "?"}: ${input.type};`);
        }
        lines.push("}");
      }
      lines.push(`export type ${name}Response = ${schemaType(operation.jsonResponseSchema)};`);
      const optionalInput = inputs.every((input) => !input.required);
      const inputParameter = inputs.length === 0 ? "" : `, input: ${name}Input${optionalInput ? " = {}" : ""}`;
      const inputArgument = inputs.length === 0 ? "" : ", input";
      lines.push(`export const ${name[0].toLowerCase() + name.slice(1)} = (runtime: BPClientRuntime${inputParameter}) =>`);
      lines.push(`  bpRequest<${name}Response>(runtime, ${JSON.stringify(operation.method)}, ${JSON.stringify(view.path)}${inputArgument});`);
      lines.push("");
    }
  }
  return `${lines.join("\n")}\n`;
}

function generatedClientDir(packageDir: string): string {
  const pkg = readJsonFile<PackageJson>(path.join(packageDir, "package.json"));
  const firstRoute = pkg.betterportal?.routes?.[0];
  return firstRoute
    ? path.join(path.resolve(packageDir, firstRoute, ".."), ".bp-generated", "clients")
    : path.join(packageDir, "src", ".bp-generated", "clients");
}

function assertAlias(alias: string): void {
  if (!DependencyAliasSchema.safeParse(alias).success) throw new Error(`Invalid BetterPortal dependency alias: ${alias}`);
}

function writeClient(packageDir: string, alias: string, contract: BpSchemaOutput): string {
  assertAlias(alias);
  const file = path.join(generatedClientDir(packageDir), `${alias}.ts`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const content = emitTypeScriptClient(alias, contract);
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== content) fs.writeFileSync(file, content, "utf8");
  return file;
}

function cacheContract(packageDir: string, contract: BpSchemaOutput): string {
  const file = path.join(packageDir, ".betterportal", "contracts", contract.manifest.pluginId, `${contract.manifest.version}.json`);
  writeJsonFile(file, contract);
  return file;
}

export async function installClient(rawSelector: string, options: { alias?: string; path?: string; registryUrl?: string; devPaths?: string[] } = {}): Promise<LockedDependency> {
  const packageJsonFile = findPackageJson();
  const packageDir = path.dirname(packageJsonFile);
  const config = readProjectConfig(packageDir);
  const selector = parseDependencySelector(rawSelector, config.defaultNamespace);
  const local = options.registryUrl && !options.path ? null : findLocal(packageDir, selector, options.path, options.devPaths);
  const resolved = local
    ? { registryRef: local.registryRef ?? selector.registryRef ?? "", contract: local.contract }
    : await fetchRegistry(selector, options.registryUrl);
  if (!resolved.registryRef) throw new Error(`Local contract ${resolved.contract.manifest.pluginId} has no registryRef`);
  RegistryReferenceSchema.parse(resolved.registryRef);
  assertDependencyIdentity(resolved.contract, selector);

  const alias = options.alias ?? selector.shortName ?? resolved.registryRef.split("/")[1];
  assertAlias(alias);
  const locked: LockedDependency = {
    registryRef: resolved.registryRef,
    pluginId: resolved.contract.manifest.pluginId,
    version: resolved.contract.manifest.version,
    digest: contractDigest(resolved.contract)
  };
  const nextConfig: BetterPortalProjectConfig = {
    ...config,
    dependencies: { ...(config.dependencies ?? {}), [alias]: `${locked.registryRef}@${selector.version ?? locked.version}` }
  };
  const lock = readLock(packageDir);
  writeJsonFile(path.join(packageDir, "betterportal.json"), nextConfig);
  lock.dependencies[alias] = locked;
  writeJsonFile(path.join(packageDir, "betterportal.lock.json"), lock);
  cacheContract(packageDir, resolved.contract);
  writeClient(packageDir, alias, resolved.contract);
  if (local) {
    const localLockFile = path.join(packageDir, ".betterportal", "local-lock.json");
    const localLock = fs.existsSync(localLockFile) ? readJsonFile<Record<string, unknown>>(localLockFile) : {};
    localLock[alias] = { path: path.relative(packageDir, local.root), ...locked };
    writeJsonFile(localLockFile, localLock);
  }
  return locked;
}

export async function syncClients(options: { registryOnly?: boolean; frozen?: boolean; registryUrl?: string; devPaths?: string[] } = {}): Promise<string[]> {
  const packageDir = path.dirname(findPackageJson());
  const registryOnly = options.registryOnly || Boolean(options.registryUrl);
  const config = readProjectConfig(packageDir);
  const lock = readLock(packageDir);
  const localLockFile = path.join(packageDir, ".betterportal", "local-lock.json");
  let localLock: Record<string, { path?: string }> | undefined;
  const prepared: Array<{ alias: string; contract: BpSchemaOutput }> = [];
  for (const [alias, rawSelector] of Object.entries(config.dependencies ?? {})) {
    assertAlias(alias);
    const selector = parseDependencySelector(rawSelector, config.defaultNamespace);
    const entry = lock.dependencies[alias];
    if (options.frozen && entry?.digestFormat !== undefined) {
      // Native locks pin exact cached bytes and do not consult mutable local overrides.
      const locked = LockedDependencySchema.parse(entry);
      const cached = path.join(packageDir, ".betterportal", "contracts", locked.pluginId, `${locked.version}.json`);
      if (!fs.existsSync(cached)) throw new Error(`Frozen dependency is not cached: ${alias}`);
      const data = fs.readFileSync(cached);
      if (`sha256:${createHash("sha256").update(data).digest("hex")}` !== locked.digest) throw new Error(`Frozen dependency changed: ${alias}`);
      const contract = readContract(cached);
      if (contract.manifest.pluginId !== locked.pluginId || contract.manifest.version !== locked.version
        || !matches({ registryRef: locked.registryRef, contract }, selector)
        || selector.version && selector.version !== "latest" && selector.version !== locked.version) {
        throw new Error(`Frozen dependency identity or version changed: ${alias}`);
      }
      prepared.push({ alias, contract });
      continue;
    }
    localLock ??= fs.existsSync(localLockFile) ? readJsonFile<Record<string, { path?: string }>>(localLockFile) : {};
    const preferredPath = localLock[alias]?.path;
    const local = registryOnly
      ? null
      : findLocal(packageDir, selector, preferredPath, options.devPaths) ?? (preferredPath ? findLocal(packageDir, selector, undefined, options.devPaths) : null);
    let contract: BpSchemaOutput;
    if (local) contract = local.contract;
    else {
      const locked = lock.dependencies[alias];
      const cached = locked && path.join(packageDir, ".betterportal", "contracts", locked.pluginId, `${locked.version}.json`);
      if (cached && fs.existsSync(cached)) {
        contract = readContract(cached);
        assertDependencyIdentity(contract, selector, locked);
      } else {
        if (options.frozen) throw new Error(`Frozen dependency is not cached: ${alias}`);
        contract = (await fetchRegistry(selector, options.registryUrl)).contract;
        cacheContract(packageDir, contract);
      }
    }
    assertDependencyIdentity(contract, selector, options.frozen ? entry : undefined);
    const digest = contractDigest(contract);
    if (options.frozen && lock.dependencies[alias]?.digest !== digest) throw new Error(`Frozen dependency changed: ${alias}`);
    prepared.push({ alias, contract });
  }
  return prepared.map(({ alias, contract }) => writeClient(packageDir, alias, contract));
}
