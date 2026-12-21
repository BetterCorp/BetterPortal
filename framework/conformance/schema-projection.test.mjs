import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { contractReference, pick, recordValues, stableContractDocument, unwrap } from "./schema-projection.mjs";

const document = name => JSON.parse(readFileSync(new URL(`contracts/${name}.json`, import.meta.url), "utf8"));

test("renderer projections match the checked-in contracts and exclude private app policy", () => {
  const tenant = document("ScopedTenantSchema");
  const tenantReference = document("ViewTenantContextSchema");
  pick(tenant.root, ["id", "slug", "title", "branding"], tenantReference.root);
  assert.deepEqual(tenant, tenantReference);

  const app = document("ScopedAppSchema");
  const appReference = document("ViewAppContextSchema");
  pick(app.root, ["id", "tenantId", "slug", "title", "defaultRoute", "shell", "auth"], appReference.root);
  pick(app.root.properties.shell, ["serviceId", "service", "renderer"], appReference.root.properties.shell);
  pick(app.root.properties.auth, ["serviceId", "loginViewId", "logoutViewId", "redirects"], appReference.root.properties.auth);
  assert.deepEqual(app, appReference);
  assert.equal(unwrap(app.root.properties.auth).properties.roles, undefined);
  assert.equal(unwrap(app.root.properties.auth).properties.publicKeys, undefined);
});

test("renderer projection removes only excess bare optional layers relative to its checked shape", () => {
  const app = document("ScopedAppSchema");
  const expected = document("ViewAppContextSchema");
  const auth = unwrap(app.root.properties.auth);
  const redirects = unwrap(auth.properties.redirects);
  for (const name of ["afterLogin", "afterLogout"]) {
    redirects.properties[name] = { kind: "optional", schema: redirects.properties[name] };
  }
  for (const name of ["loginViewId", "logoutViewId", "redirects"]) {
    auth.properties[name] = { kind: "optional", schema: auth.properties[name] };
  }
  pick(app.root, ["id", "tenantId", "slug", "title", "defaultRoute", "shell", "auth"], expected.root);
  pick(app.root.properties.shell, ["serviceId", "service", "renderer"], expected.root.properties.shell);
  pick(app.root.properties.auth, ["serviceId", "loginViewId", "logoutViewId", "redirects"], expected.root.properties.auth);
  assert.deepEqual(app, expected);

  const data = { kind: "optional", inner: { kind: "optional", inner: { kind: "any" } } };
  const value = { kind: "optional", inner: { kind: "optional", inner: { kind: "string", minLength: 4 } } };
  const decorated = { kind: "optional", metadata: { sensitive: true }, inner: structuredClone(value) };
  const root = { kind: "object", properties: { value, decorated }, required: [], default: data, metadata: data };
  const reference = { kind: "object", properties: {
    value: { kind: "optional", inner: { kind: "string", minLength: 1 } },
    decorated: { kind: "optional", inner: { kind: "string" } }
  } };
  pick(root, ["value", "decorated"], reference);
  assert.deepEqual(root.properties.value, { kind: "optional", inner: { kind: "string", minLength: 4 } });
  assert.deepEqual(root.properties.decorated, decorated);
  assert.equal(JSON.stringify(root.default), JSON.stringify(data));
  assert.equal(JSON.stringify(root.metadata), JSON.stringify(data));
});

test("unreadable snapshots are ignored while valid references retain redundant optional layers", () => {
  const valid = document("ScopedAppSchema");
  for (const invalid of ["{", "null", "{}", JSON.stringify({ ...valid, root: { kind: "optional" } })]) {
    assert.equal(contractReference(invalid), undefined);
  }
  const source = structuredClone(valid);
  const fields = unwrap(source.root.properties.auth).properties;
  fields.loginViewId = fields.loginViewId.inner;
  const reference = contractReference(JSON.stringify(valid));
  assert.deepEqual(stableContractDocument(source, reference), valid);
});

test("checked optional depth preserves SDK names without overriding required fields", () => {
  const value = { kind: "string", minLength: 4 };
  const optional = inner => ({ kind: "optional", inner });
  const reference = { root: optional(optional({ kind: "string", minLength: 1 })) };
  const restored = stableContractDocument({ root: optional(value) }, reference);
  assert.deepEqual(restored.root, optional(optional(value)));
  assert.deepEqual(stableContractDocument(restored, reference), restored);
  assert.deepEqual(stableContractDocument({ root: value }, reference).root, value);
});

test("scoped SDK types retain distinct app auth and management tenant projections", () => {
  // Native generators intern structurally equal nodes. Collapsing these layers
  // replaces public scoped types with differently named platform types.
  const app = document("ScopedAppSchema").root;
  const config = document("ScopedServiceConfigSchema").root;
  const management = unwrap(config.properties.configManagement);
  const tenant = unwrap(management.properties.context).properties.tenant;
  assert.deepEqual(tenant, config.properties.tenants.items);
  for (const field of [unwrap(app.properties.auth).properties.loginViewId,
    tenant.properties.branding.properties.brandName]) {
    assert.equal(field.kind, "optional");
    assert.equal(field.inner.kind, "optional");
  }
});

test("optional SDK wrappers recover only missing inherited defaults", () => {
  const expected = document("BetterPortalAppSchema");
  const source = structuredClone(expected);
  const seo = source.root.properties.seo;
  const { inner, ...fields } = seo;
  delete fields.default;
  source.root.properties.seo = { ...fields, schema: inner };
  assert.deepEqual(stableContractDocument(source), expected);
  assert.equal(Object.hasOwn(source.root.properties.seo, "default"), false);

  for (const value of [null, false, 0, "", {}, ["value"]]) {
    const root = { kind: "optional", schema: { kind: "string", default: value } };
    assert.deepEqual(stableContractDocument({ root }).root.default, value);
    assert.equal(stableContractDocument({ root: { ...root, default: "override" } }).root.default, "override");
    const nullable = { kind: "nullable", inner: { kind: "string", default: value } };
    assert.deepEqual(stableContractDocument({ root: nullable }).root, nullable);
  }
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

test("missing duplicated optional defaults reconstruct the full checked corpus", () => {
  let removed = 0;
  function removeDuplicatedDefaults(node) {
    let children = [];
    switch (node.kind) {
      case "optional": case "nullable": {
        const inner = node.inner ?? node.schema;
        if (node.kind === "optional" && Object.hasOwn(node, "default") && Object.hasOwn(inner, "default")
          && JSON.stringify(node.default) === JSON.stringify(inner.default)) {
          delete node.default;
          removed++;
        }
        children = [inner];
        break;
      }
      case "object": children = Object.values(node.properties); break;
      case "array": children = node.items ? [node.items] : []; break;
      case "record": children = [node.valueSchema ?? node.values]; break;
      case "tuple": children = node.items ?? node.elements; break;
      case "union": children = node.variants; break;
      case "intersection": children = node.allOf; break;
    }
    for (const child of children) removeDuplicatedDefaults(child);
  }
  const directory = new URL("contracts/", import.meta.url);
  for (const file of readdirSync(directory).filter(name => name.endsWith(".json"))) {
    const expected = readFileSync(new URL(file, directory), "utf8");
    const source = JSON.parse(expected);
    removeDuplicatedDefaults(source.root);
    for (const node of Object.values(source.definitions ?? {})) removeDuplicatedDefaults(node);
    assert.equal(JSON.stringify(stableContractDocument(source), null, 2) + "\n", expected, file);
  }
  assert.ok(removed > 0, "the corpus must exercise inherited wrapper defaults");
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
