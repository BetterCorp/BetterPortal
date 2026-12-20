import test from "node:test";
import assert from "node:assert/strict";
import * as av from "anyvali";
import { createViewDefinition, negotiateViewResponse, permission, filterFields, publicFields, BP_Permission, toJsonSchemaDocument } from "../src/index.js";

const client = av.object({
  name: av.string(),
  nested: av.array(av.object({
    note: av.optional(permission("notes", av.string())),
    balance: permission("finance", av.int()),
    contact: permission("contacts", av.optional(av.object({ email: av.string() })))
  }))
});
const input = { name: "sample", nested: [{ note: "note", balance: 42, contact: { email: "private" } }] };

test("permission annotations preserve required producer fields and make recipient fields optional", () => {
  const internal = toJsonSchemaDocument(client);
  const external = publicFields(internal);
  assert.throws(() => client.parse({ name: "sample", nested: [{}] }));
  assert.doesNotThrow(() => client.parse({ name: "sample", nested: [{ balance: 0 }] }));
  const limited = filterFields(client, input, key => key === "notes");
  assert.deepEqual(limited, { name: "sample", nested: [{ note: "note" }] });
  assert.deepEqual(av.importSchema(external as unknown as av.AnyValiDocument).parse(limited), limited);
  assert.deepEqual(filterFields(external, input, () => false), { name: "sample", nested: [{}] });
  assert.deepEqual(filterFields(client, input, () => true), input);
  assert.equal(input.nested[0].balance, 42);
  assert.notDeepEqual(internal, external);
});

test("restricted defaults cannot reappear on a public parse", () => {
  const schema = av.object({ credit: permission("finance", av.int().default(42)) });
  const external = publicFields(toJsonSchemaDocument(schema));
  assert.deepEqual(av.importSchema(external as unknown as av.AnyValiDocument).parse({}), {});
  assert.deepEqual(filterFields(schema, schema.parse({})), {});
  assert.equal(BP_Permission({ ctx: {}, permission: "finance", children: "protected", fallback: "hidden" }), "hidden");
});

test("standalone views filter JSON, rendered data and public demos independently", () => {
  const empty = av.object({});
  const view = createViewDefinition({
    viewId: "clients", operationId: "clients.read", title: "Clients", description: "Clients",
    path: "/clients", method: "GET", auth: { required: true, callers: ["user"], permissions: [] },
    schemas: { params: empty, query: empty, headers: empty, body: empty, response: client },
    html: { renderers: { demo: { defaultRenderer: "default", renderModes: ["page"], renderers: [], slots: [] } } },
    cacheHints: { ttlSeconds: 0, varyBy: [] }, demoScenarios: [{ id: "sample", title: "Sample", response: input }]
  });
  const denied = { name: "sample", nested: [{}] };
  assert.deepEqual(view.toMetadata().operations[0].demoScenarios[0].response, denied);
  for (const can of [undefined, () => true]) {
    const expected = can ? input : denied;
    assert.deepEqual(negotiateViewResponse(view, "application/json", input, undefined, undefined, can).body, expected);
    const html = negotiateViewResponse(view, "text/html", input, "demo", (_key, _mode, data) => JSON.stringify(data), can);
    assert.deepEqual(JSON.parse(String(html.body)), expected);
  }
});

test("public requiredness follows protected definitions referenced by a property", () => {
  const internal = toJsonSchemaDocument(av.object({ child: av.string() }));
  const root = internal.root as unknown as av.SchemaNode;
  assert.equal(root.kind, "object");
  root.properties.child = { kind: "ref", ref: "#/definitions/Child" };
  internal.definitions = {
    Child: { kind: "ref", ref: "#/definitions/Value" },
    Value: { kind: "string", default: "hidden", metadata: { bpPermission: "finance" } }
  };
  const exposed = publicFields(internal);
  assert.doesNotMatch(JSON.stringify(exposed), /hidden/);
  assert.deepEqual(filterFields(internal, { child: "hello" }), {});
  assert.deepEqual(filterFields(internal, { child: null }), {});
  assert.deepEqual(av.importSchema(exposed as unknown as av.AnyValiDocument).parse({}), {});
});

test("public schema projection checks references and leaves producer documents untouched", () => {
  const clean = toJsonSchemaDocument(av.object({ child: av.string() }));
  assert.notEqual(publicFields(clean), clean);
  const guarded = { kind: "string", metadata: { bpPermission: "notes" } };
  const reference = { kind: "ref", ref: "#/definitions/Child" };
  const field = { kind: "union", variants: [reference, guarded] };
  const schema = {
    root: { kind: "object", properties: { field }, required: ["field"] },
    definitions: { Child: { kind: "nullable", schema: reference } }
  };
  const projected = publicFields(schema) as unknown as typeof schema;
  assert.deepEqual(projected.root.required, []);
  assert.deepEqual(schema.root.required, ["field"]);
  assert.throws(() => publicFields({ ...schema, definitions: {} }), /Unresolved/);
});

test("an optional protected ref cannot restore the default of an unprotected shared definition", () => {
  const ref = { kind: "ref", ref: "#/definitions/Credit" };
  for (const field of [ref, { kind: "optional", schema: ref }, { kind: "nullable", schema: ref }]) {
    const doc = toJsonSchemaDocument(av.object({ credit: av.int(), visible: av.optional(av.int()) }));
    const root = doc.root as unknown as av.SchemaNode;
    assert.equal(root.kind, "object");
    root.properties.credit = { ...field, metadata: { bpPermission: "finance" } } as av.SchemaNode;
    root.properties.visible = { kind: "optional", schema: { ...ref, kind: "ref" } };
    doc.definitions = { Credit: { kind: "int", default: 42 } };
    const published = publicFields(doc);
    assert.deepEqual(av.importSchema(published as unknown as av.AnyValiDocument).parse({}), { visible: 42 });
  }
});
