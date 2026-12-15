import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { pick, recordValues, stableContractDocument, unwrap } from "./schema-projection.mjs";

const document = name => JSON.parse(readFileSync(new URL(`contracts/${name}.json`, import.meta.url), "utf8"));

test("renderer projections match the checked-in contracts and exclude private app policy", () => {
  const tenant = document("ScopedTenantSchema");
  pick(tenant.root, ["id", "slug", "title", "branding"]);
  assert.deepEqual(tenant, document("ViewTenantContextSchema"));

  const app = document("ScopedAppSchema");
  pick(app.root, ["id", "tenantId", "slug", "title", "defaultRoute", "shell", "auth"]);
  pick(app.root.properties.shell, ["serviceId", "service", "renderer"]);
  pick(app.root.properties.auth, ["serviceId", "loginViewId", "logoutViewId", "redirects"]);
  assert.deepEqual(app, document("ViewAppContextSchema"));
  assert.equal(unwrap(app.root.properties.auth).properties.roles, undefined);
  assert.equal(unwrap(app.root.properties.auth).properties.publicKeys, undefined);
});

test("projection follows a wrapper's sole schema child and preserves its constraints", () => {
  const value = {
    kind: "optional", metadata: { kind: "any" }, default: { kind: "unknown" },
    schema: { kind: "nullable", schema: {
      kind: "object", properties: { title: { kind: "string", minLength: 1 }, secret: { kind: "string" } },
      required: ["title", "secret"], unknownKeys: "reject"
    } }
  };
  pick(value, ["title"]);
  assert.deepEqual(unwrap(value), {
    kind: "object", properties: { title: { kind: "string", minLength: 1 } }, required: ["title"], unknownKeys: "strip"
  });
  assert.equal(value.kind, "optional");
  assert.deepEqual(value.default, { kind: "unknown" });
});

test("missing, ambiguous and non-object projections fail explicitly", () => {
  assert.throws(() => unwrap(undefined), /Missing projected schema node/);
  assert.throws(() => unwrap({ kind: "optional", metadata: { kind: "string" } }), /Expected one schema child/);
  assert.throws(() => unwrap({ kind: "optional", inner: { kind: "string" }, schema: { kind: "string" } }), /Expected one schema child/);
  assert.throws(() => pick({ kind: "string" }, []), /Expected projected object schema/);
});

test("control-plane submission traversal supports canonical and legacy record values", () => {
  const submission = document("ServiceManifestCacheEntrySchema");
  const index = submission.root.properties.viewIndex;
  const expected = unwrap(recordValues(index).properties.operations.items.properties.schemas);
  for (const key of ["values", "valueSchema"]) {
    const record = { kind: "record", [key]: structuredClone(recordValues(index)) };
    assert.deepEqual(unwrap(recordValues(record).properties.operations.items.properties.schemas), expected);
  }
  assert.throws(() => recordValues({ kind: "record" }), /Expected projected record value schema/);
});

test("canonical auth wrapper exports serialize exactly as the checked auth contract", () => {
  const expected = readFileSync(new URL("contracts/ApiAuthRequirementSchema.json", import.meta.url), "utf8");
  const canonical = JSON.parse(expected);
  const elevation = canonical.root.properties.elevation;
  const { inner: limit, ...limitFields } = elevation.inner.properties.maxAgeSeconds;
  elevation.inner.properties.maxAgeSeconds = { ...limitFields, schema: limit };
  const { inner, ...fields } = elevation;
  canonical.root.properties.elevation = { ...fields, schema: inner };
  assert.equal(JSON.stringify(stableContractDocument(canonical), null, 2) + "\n", expected);
  assert.ok(canonical.root.properties.elevation.schema, "normalization must not mutate SDK exports");
});

test("installed SDK and built auth/app schemas match the checked contracts", async t => {
  let sdk;
  try { sdk = await import("anyvali"); }
  catch (error) {
    if (error.code !== "ERR_MODULE_NOT_FOUND" || !error.message.includes("Cannot find package 'anyvali'")) throw error;
    t.skip("AnyVali dependency is not installed");
    return;
  }
  for (const [file, name] of [["route", "ApiAuthRequirementSchema"], ["binding", "AppSchema"], ["platformConfig", "BetterPortalAppSchema"]]) {
    const module = await import(`../nodejs/lib/contracts/${file}.js`);
    const expected = readFileSync(new URL(`contracts/${name}.json`, import.meta.url), "utf8");
    assert.equal(JSON.stringify(stableContractDocument(sdk.exportSchema(module[name], "portable")), null, 2) + "\n", expected, name);
  }
});

test("record/default ordering normalizes exactly to checked app contracts", () => {
  for (const name of ["AppSchema", "BetterPortalAppSchema"]) {
    const expected = readFileSync(new URL(`contracts/${name}.json`, import.meta.url), "utf8");
    const canonical = JSON.parse(expected);
    for (const field of ["fragments", "shellFragments"]) {
      const node = canonical.root.properties[field];
      if (!node) continue;
      const { kind, valueSchema, ...rest } = node;
      canonical.root.properties[field] = { ...rest, values: valueSchema, kind };
    }
    for (const field of ["defaultRoute", "themeConfig"]) {
      const node = canonical.root.properties[field];
      if (!node) continue;
      const { default: value, ...rest } = node;
      canonical.root.properties[field] = { default: value, ...rest };
    }
    assert.notEqual(JSON.stringify(canonical, null, 2) + "\n", expected);
    const normalized = stableContractDocument(canonical);
    assert.equal(JSON.stringify(normalized, null, 2) + "\n", expected, name);
    assert.equal(JSON.stringify(normalized.root.properties.fragments.default),
      JSON.stringify(canonical.root.properties.fragments.default));
  }
});

test("schema defaults trail constraints without reordering schema-shaped default data", () => {
  const data = { default: "payload default", kind: "record", values: { schema: "payload schema", inner: "payload inner" } };
  const source = { root: { default: data, kind: "string", metadata: data, minLength: 4 } };
  const normalized = stableContractDocument(source);
  assert.deepEqual(Object.keys(normalized.root), ["kind", "metadata", "minLength", "default"]);
  assert.equal(JSON.stringify(normalized.root.default), JSON.stringify(data));
  assert.equal(JSON.stringify(normalized.root.metadata), JSON.stringify(data));
  assert.equal(JSON.stringify(source.root.default), JSON.stringify(data));
});

test("app records with explicit unconstrained string keys retain the checked portable representation", () => {
  const expected = readFileSync(new URL("contracts/AppSchema.json", import.meta.url), "utf8");
  for (const key of ["keys", "keySchema"]) {
    const canonical = JSON.parse(expected);
    const fragments = canonical.root.properties.fragments;
    canonical.root.properties.fragments = {
      kind: fragments.kind, [key]: { kind: "string" }, values: fragments.valueSchema, default: fragments.default
    };
    assert.equal(JSON.stringify(stableContractDocument(canonical), null, 2) + "\n", expected);
    assert.deepEqual(canonical.root.properties.fragments[key], { kind: "string" });
  }
});

test("record key constraints and schema-shaped payloads survive normalization", () => {
  assert.throws(() => stableContractDocument({ root: {
    kind: "record", keys: { kind: "string" }, keySchema: { kind: "string", minLength: 1 }, values: { kind: "string" }
  } }), /Ambiguous record schema fields/);
  for (const key of ["keys", "keySchema"]) {
    for (const keys of [
      { kind: "string", pattern: "^[a-z]+$" },
      { kind: "string", minLength: 1 },
      { kind: "string", metadata: { sensitive: true } },
      { kind: "enum", values: ["read", "update"] }
    ]) {
      const data = { kind: "record", [key]: { kind: "string" }, values: { kind: "string" } };
      const root = { kind: "record", [key]: keys, values: { kind: "string" }, default: data, metadata: data };
      const normalized = stableContractDocument({ root });
      assert.deepEqual(normalized.root[key], keys);
      assert.deepEqual(normalized.root.default, data);
      assert.deepEqual(normalized.root.metadata, data);
    }
    const root = { kind: "object", properties: { [key]: { kind: "string" } }, required: [key], unknownKeys: "reject" };
    assert.deepEqual(stableContractDocument({ root }).root, root);
  }
});

test("normalization preserves every checked contract byte for byte", () => {
  const directory = new URL("contracts/", import.meta.url);
  for (const file of readdirSync(directory).filter(name => name.endsWith(".json"))) {
    const expected = readFileSync(new URL(file, directory), "utf8");
    assert.equal(JSON.stringify(stableContractDocument(JSON.parse(expected)), null, 2) + "\n", expected, file);
  }
});

test("normalization traverses only schemas and preserves policy and schema-shaped data", () => {
  const data = { kind: "record", values: { kind: "optional", schema: { kind: "any" } } };
  const canonical = {
    anyvaliVersion: "1.0", schemaVersion: "1.1",
    root: { kind: "record", values: { kind: "optional", schema: {
      kind: "nullable", schema: { kind: "string", minLength: 4, metadata: data }
    } }, default: data },
    definitions: { pair: { kind: "tuple", elements: [{ kind: "bool" }, { kind: "enum", values: ["read", "update"] }] } },
    extensions: { example: data }
  };
  const normalized = stableContractDocument(canonical);
  assert.deepEqual(normalized.root.valueSchema.inner.inner, { kind: "string", minLength: 4, metadata: data });
  assert.deepEqual(normalized.root.default, data);
  assert.deepEqual(normalized.extensions, canonical.extensions);
  assert.deepEqual(normalized.definitions.pair.items[1], { kind: "enum", values: ["read", "update"] });
  assert.deepEqual(stableContractDocument(normalized), normalized);
  for (const root of [
    { kind: "optional", inner: { kind: "string" }, schema: { kind: "any" } },
    { kind: "record", values: { kind: "any" }, valueSchema: { kind: "string" } }
  ]) assert.throws(() => stableContractDocument({ root }), /Ambiguous/);
});
