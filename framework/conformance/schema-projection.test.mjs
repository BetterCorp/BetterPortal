import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { pick, recordValues, unwrap } from "./schema-projection.mjs";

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
