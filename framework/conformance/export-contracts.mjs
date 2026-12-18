import { readdir, readFile, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { BaseSchema, exportSchema, importSchema } from "anyvali";
import * as av from "anyvali";
import { JSON_VALUE_DEFINITION, JsonValueSchemaNode } from "../nodejs/lib/contracts/json.js";
import { contractReference, pick, recordValues, stableContractDocument, unwrap } from "./schema-projection.mjs";

// Development-only: consumers embed these documents and never execute Node.
const source = new URL("../nodejs/lib/contracts/", import.meta.url);
const output = new URL("./contracts/", import.meta.url);
await mkdir(output, { recursive: true });
const check = process.argv.includes("--check");
const names = new Map();
for (const file of (await readdir(source)).filter(name => name.endsWith(".js")).sort()) {
  const module = await import(new URL(file, source).href);
  for (const [name, schema] of Object.entries(module)) {
    if (!(schema instanceof BaseSchema)) continue;
    const document = stableContractDocument(exportSchema(schema, "portable"));
    // Platform menu schemas are bounded but deeper than JSON data's 100-level limit.
    // A schema document is not an application JSON value; export it natively.
    if (JSON.stringify(document).includes(`#/definitions/${JSON_VALUE_DEFINITION}`)) {
      document.definitions[JSON_VALUE_DEFINITION] = JsonValueSchemaNode;
    }
    const content = JSON.stringify(document, null, 2) + "\n";
    if (names.has(name) && names.get(name) !== content) throw new Error(`Duplicate contract ${name}`);
    names.set(name, content);
  }
}

// Author declarations omit fields derived by the registry. Their remaining policy
// fields come from the wire contract, never an independently maintained schema.
function omitFields(node, fields) {
  for (const name of fields) delete node.properties[name];
  node.required = node.required.filter(name => !fields.includes(name));
}
function declaration(name, source, derived, defaults) {
  const document = JSON.parse(names.get(source));
  omitFields(document.root, derived);
  document.root.unknownKeys = "reject";
  for (const [field, value] of Object.entries(defaults)) document.root.properties[field].default = value;
  if (name === "OperationDeclarationSchema") {
    // Same authoring requirement as codegen/validate.ts: explicit auth and stable IDs.
    document.root.properties.operationId.pattern = "^[A-Za-z][A-Za-z0-9._-]*$";
    omitFields(document.root.properties.apiContracts.items, ["viewId", "methods"]);
  }
  importSchema(document); // The native SDK validates the projected document.
  names.set(name, JSON.stringify(document, null, 2) + "\n");
}
declaration("OperationDeclarationSchema", "ViewOperationMetadataSchema",
  ["querySchema", "headersSchema", "bodySchema", "jsonResponseSchema", "metadataResponseSchema", "renderable", "raw", "streaming", "html"],
  { cacheHints: {} });
declaration("ManifestDeclarationSchema", "PluginManifestSchema",
  ["protocolVersion", "supportedRenderers", "supportedRenderModes", "views"], { category: "service", deploymentModes: ["self-hosted"] });

// Both generation and --check must retain the same redundant optional layers.
// Changing their depth changes the structural identities used for SDK names.
async function checkedContract(name) {
  try { return await readFile(new URL(`${name}.json`, output), "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

// The renderer's serializable data follows ViewRenderContext in contracts/registry.ts.
// Project presentation fields from platform contracts so auth/config never reaches it.
async function presentation(name, source, fields, context) {
  const document = JSON.parse(names.get(source));
  // ViewRenderData embeds these same projections. Its valid copy can restore
  // wrapper identity if generation was interrupted while writing a context.
  const reference = contractReference(await checkedContract(name))?.root
    ?? contractReference(await checkedContract("ViewRenderDataSchema"))?.root.properties?.[context];
  pick(document.root, fields, reference);
  names.set(name, JSON.stringify(document, null, 2) + "\n");
  return { document, reference };
}
await presentation("ViewTenantContextSchema", "ScopedTenantSchema", ["id", "slug", "title", "branding"], "tenant");
const { document: appPresentation, reference: appReference } = await presentation("ViewAppContextSchema", "ScopedAppSchema", ["id", "tenantId", "slug", "title", "defaultRoute", "shell", "auth"], "app");
pick(appPresentation.root.properties.shell, ["serviceId", "service", "renderer"], appReference?.properties?.shell);
pick(appPresentation.root.properties.auth, ["serviceId", "loginViewId", "logoutViewId", "redirects"], appReference?.properties?.auth);
names.set("ViewAppContextSchema", JSON.stringify(appPresentation, null, 2) + "\n");

const node = schema => stableContractDocument(exportSchema(schema)).root;
const sourceNode = name => JSON.parse(names.get(name)).root;
function portable(name, root) {
  const document = { anyvaliVersion: "1.0", schemaVersion: "1.1", root,
    definitions: JSON.stringify(root).includes(`#/definitions/${JSON_VALUE_DEFINITION}`) ? { [JSON_VALUE_DEFINITION]: JsonValueSchemaNode } : {}, extensions: {} };
  importSchema(document);
  names.set(name, JSON.stringify(document, null, 2) + "\n");
}
function objectNode(properties, unknownKeys = "strip") {
  return { kind: "object", properties, required: Object.entries(properties).filter(([, value]) => value.kind !== "optional").map(([key]) => key), unknownKeys };
}
// cli/client.ts reads literal npm workspace paths as optional local discovery roots.
portable("LocalWorkspacePackageSchema", node(av.object({ workspaces: av.array(av.string().minLength(1)).default([]) }, { unknownKeys: "strip" })));
// BSB bootstrapState.ts and runtime/auth/keypair.ts own the existing wire fields.
// Native runtimes keep the signing identity inside the authenticated state instead
// of a second plaintext file. Older Node stores preserve this optional extension.
const optionalNode = inner => ({ kind: "optional", inner });
// index route modules contain presentation metadata; method modules own policy.
portable("RouteDeclarationSchema", objectNode(Object.fromEntries(
  ["viewId", "title", "description"].map(field => [field, optionalNode(sourceNode("ViewMetadataSchema").properties[field])])
), "reject"));
const secretString = { kind: "string", minLength: 1, maxLength: 32768, metadata: { sensitive: true } };
const keyPair = objectNode({
  privateKeyPem: secretString,
  publicKeyPem: { kind: "string", minLength: 1, maxLength: 32768 },
  kid: sourceNode("RsaPublicJwkSchema").properties.kid
}, "reject");
portable("SigningKeyPairSchema", keyPair);
const setupFields = sourceNode("SetupTokenClaimsSchema").properties;
const installationBinding = objectNode(Object.fromEntries(
  ["instanceId", "serviceUrl", "cpUrl", "cpJwksUri", "scope", "jti"].map(field => [field, setupFields[field]])
), "reject");
portable("ServiceInstallationBindingSchema", installationBinding);
portable("ServiceInstallRequestSchema", objectNode({
  setupToken: { ...secretString, maxLength: 32768 }, cpUrl: setupFields.cpUrl
}, "reject"));
// setupTokens.ts issues opaque 32-byte hostname tokens, not JWTs.
portable("ServiceHostnameChangeRequestSchema", objectNode({
  changeToken: { ...secretString, minLength: 49, maxLength: 49, pattern: "^bp_hc_[A-Za-z0-9_-]{43}$" }
}, "reject"));
portable("ServiceHostnameChangeResponseSchema", objectNode({
  ok: { kind: "literal", value: true }, serviceUrl: setupFields.serviceUrl
}));
// Existing config-manager setupTokens.ts redemption and BSB install responses.
// Native success deliberately omits the old response's unnecessary API key.
portable("ServiceRedeemResponseSchema", objectNode({
  apiKey: { ...secretString, maxLength: 4096 }, cpId: { kind: "string", minLength: 1 }, cpJwksUri: setupFields.cpJwksUri
}));
portable("ServiceInstallResponseSchema", objectNode({
  ok: { kind: "literal", value: true }, pluginId: sourceNode("PluginManifestSchema").properties.pluginId,
  cpUrl: setupFields.cpUrl, manifestVersion: sourceNode("PluginManifestSchema").properties.version,
  apiKey: optionalNode({ ...secretString, maxLength: 4096 }) // Legacy Node response only; native hosts omit it.
}, "reject"));
portable("BootstrapStateSchema", objectNode({
  version: { kind: "literal", value: 1 },
  apiKey: optionalNode(secretString),
  cpUrl: optionalNode(setupFields.cpUrl),
  cpId: optionalNode({ kind: "string", minLength: 1 }),
  cpJwksUri: optionalNode(setupFields.cpJwksUri),
  configEncryptionKey: optionalNode(secretString),
  tenantLock: optionalNode(unwrap(setupFields.scope).properties.tenantId),
  installedAt: optionalNode({ kind: "string", minLength: 1 }),
  identity: optionalNode(keyPair), installation: optionalNode(installationBinding)
}, "reject"));
portable("BootstrapStateEnvelopeSchema", objectNode({
  v: { kind: "literal", value: 1 },
  iv: { kind: "string", minLength: 1, maxLength: 16 },
  tag: { kind: "string", minLength: 1, maxLength: 24 },
  ct: { kind: "string", minLength: 1, maxLength: 1398104 }
}, "reject"));
// Node's persisted settings interface in runtime/configStore.ts, derived from
// the canonical tenant/app bucket. Legacy data requires an explicit owner.
portable("PersistedServiceConfigStateSchema", objectNode({
  tenants: { kind: "record", valueSchema: sourceNode("ServiceConfigStateSchema"), default: {} },
  legacy: { kind: "optional", inner: sourceNode("ServiceConfigStateSchema") }
}, "reject"));
portable("ServiceConfigWriteResponseSchema", objectNode({
  ...sourceNode("ServiceConfigReadResponseSchema").properties, ok: { kind: "literal", value: true }
}));
// The sync POST is a projection of the CP's cached manifest plus the provisioned
// public identity. metadataResponse is submitted by the existing BSB integration,
// although the current CP cache schema does not retain it.
const submission = JSON.parse(names.get("ServiceManifestCacheEntrySchema"));
omitFields(submission.root, ["serviceId", "fetchedAt"]);
submission.root.unknownKeys = "reject";
const identityFields = unwrap(sourceNode("ScopedServiceConfigSchema").properties.serviceIdentity).properties;
for (const field of ["publicKeyPem", "keyId"]) submission.root.properties[field] = identityFields[field];
const operationSchemas = unwrap(recordValues(submission.root.properties.viewIndex).properties.operations.items.properties.schemas);
operationSchemas.properties.metadataResponse = { kind: "optional", inner: sourceNode("JsonObjectSchema") };
importSchema(submission);
names.set("ControlPlaneSubmissionSchema", JSON.stringify(submission, null, 2) + "\n");
const kind = node(av.enum_(["page", "fragment", "component"]));
portable("RendererDeclarationSchema", objectNode({
  renderer: node(av.string().minLength(1)), kind: { ...kind, default: "page" },
  key: node(av.optional(av.string().minLength(1))), status: node(av.int().min(200).max(599).default(200))
}, "reject"));
portable("ViewRenderDataSchema", objectNode({
  tenant: sourceNode("ViewTenantContextSchema"), app: sourceNode("ViewAppContextSchema"),
  request: objectNode({ method: sourceNode("HttpMethodSchema"), path: node(av.string()), params: sourceNode("JsonObjectSchema"), query: sourceNode("JsonObjectSchema") }),
  route: objectNode({ viewId: node(av.string().minLength(1)), path: node(av.string().minLength(1)), renderer: node(av.string().minLength(1)),
    mode: sourceNode("RenderModeSchema"), kind, key: node(av.optional(av.string().minLength(1))), status: node(av.int().min(200).max(599)) })
}));
portable("ViewRenderErrorSchema", objectNode({ error: node(av.string()), status: node(av.int().min(400).max(599)) }));
// contracts/streaming.ts StreamShellContext; render callbacks remain native functions.
portable("StreamShellContextSchema", objectNode({ sseConnectPath: node(av.string().minLength(1)),
  params: sourceNode("JsonObjectSchema"), query: sourceNode("JsonObjectSchema") }, "reject"));

// Portable declarations for the URL/element interfaces in route.ts and registry.ts.
const scalar = av.union([av.string(), av.int64(), av.uint64(), av.number(), av.bool()]);
portable("UrlScalarSchema", node(scalar));
const urlFields = {
  serviceId: node(av.optional(av.string().minLength(1))),
  path: node(av.optional(av.string().minLength(1))), viewId: node(av.optional(av.string().minLength(1))),
  method: node(av.optional(av.enum_(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]))),
  mountId: node(av.optional(av.string().minLength(1))),
  params: node(av.record(av.nullable(scalar)).default({})), query: node(av.record(av.nullable(scalar)).default({})),
  component: node(av.optional(av.string().minLength(1))), fragment: node(av.optional(av.string().minLength(1))),
  sse: node(av.bool().default(false))
};
portable("RouteOptionsSchema", objectNode(urlFields, "reject"));
portable("ResolvedRouteSchema", objectNode({
  apiPath: node(av.string()), viewPath: node(av.string()), uiPath: node(av.nullable(av.string())),
  absoluteApiPath: node(av.nullable(av.string())), absoluteViewPath: node(av.nullable(av.string())), absoluteUiPath: node(av.nullable(av.string()))
}, "reject"));
portable("BPRouteReferenceSchema", objectNode({ service: node(av.string().minLength(1)), path: node(av.optional(av.string())), fragment: node(av.string()),
  args: node(av.object({ params: av.record(av.nullable(scalar)).default({}), query: av.record(av.nullable(scalar)).default({}) }).default({})) }, "reject"));
portable("ResolvedBPRouteReferenceSchema", objectNode({ url: node(av.optional(av.string())), serviceId: node(av.optional(av.string())), unavailable: node(av.optional(av.string())) }, "reject"));

for (const [name, exported] of [...names].sort(([a], [b]) => a.localeCompare(b))) {
  const target = new URL(`${name}.json`, output);
  const checked = await checkedContract(name);
  if (check && checked === undefined) throw new Error(`Missing contract: ${fileURLToPath(target)}`);
  const reference = contractReference(checked);
  const content = JSON.stringify(stableContractDocument(JSON.parse(exported), reference), null, 2) + "\n";
  if (check) {
    if (checked !== content) {
      const expectedLines = checked.split("\n");
      const generatedLines = content.split("\n");
      const line = Math.max(0, expectedLines.findIndex((value, index) => value !== generatedLines[index]));
      throw new Error(`Stale contract: ${fileURLToPath(target)} at line ${line + 1}\n`
        + `checked:   ${expectedLines[line]}\ngenerated: ${generatedLines[line]}`);
    }
  } else await writeFile(target, content);
}
const unexpected = (await readdir(output)).filter(name => name.endsWith(".json") && !names.has(name.slice(0, -5)));
if (unexpected.length) throw new Error(`Obsolete contracts must be removed explicitly: ${unexpected.join(", ")}`);
console.log(`${check ? "Checked" : "Exported"} ${names.size} BP AnyVali contracts`);
