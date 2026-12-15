import assert from "node:assert/strict";
import test from "node:test";
import * as av from "anyvali";
import {
  BETTERPORTAL_MENU_MAX_DEPTH,
  BetterPortalMenuItemSchema,
  JsonObjectSchema,
  JsonValueSchema,
  MultipartRequestSchema,
  ViewMetadataSchema,
  toJsonSchemaDocument,
  toPublishedJsonSchemaDocument,
  uuidv7
} from "../src/index.js";

test("JSON contracts accept recursive JSON and reject non-JSON values", () => {
  assert.deepEqual(JsonValueSchema.parse({
    enabled: true,
    values: [1, "two", null, { nested: false }]
  }), {
    enabled: true,
    values: [1, "two", null, { nested: false }]
  });
  assert.deepEqual(JsonObjectSchema.parse({ value: 1 }), { value: 1 });
  assert.equal(JsonValueSchema.safeParse({ value: undefined }).success, false);
  assert.equal(JsonValueSchema.safeParse(Number.POSITIVE_INFINITY).success, false);
  assert.equal(JsonObjectSchema.safeParse([]).success, false);

  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.equal(JsonValueSchema.safeParse(circular).success, false);
});

test("JSON contracts export a portable recursive definition without any or unknown", () => {
  assert.equal(av.exportSchema(JsonValueSchema).definitions.BetterPortalJsonValue.kind, "union");
  const document = toJsonSchemaDocument(av.object({
    payload: JsonValueSchema,
    metadata: JsonObjectSchema
  }));
  assert.equal(
    JSON.stringify(document).includes('"kind":"any"')
      || JSON.stringify(document).includes('"kind":"unknown"'),
    false
  );
  const metadata = (document.root as unknown as { properties: Record<string, object> }).properties.metadata;
  assert.deepEqual(document.root, {
    kind: "object",
    properties: {
      payload: { kind: "ref", ref: "#/definitions/BetterPortalJsonValue" },
      metadata: {
        kind: "record",
        [Object.hasOwn(metadata, "values") ? "values" : "valueSchema"]:
          { kind: "ref", ref: "#/definitions/BetterPortalJsonValue" }
      }
    },
    required: ["payload", "metadata"],
    unknownKeys: "strip"
  });
  assert.equal(
    (document.definitions as Record<string, { kind?: string }>).BetterPortalJsonValue.kind,
    "union"
  );

  const protoKey = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
  const parsed = JsonObjectSchema.parse(protoKey);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, "__proto__"), true);
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
});

test("published schemas reject any and unknown at every nesting level", () => {
  assert.throws(
    () => toPublishedJsonSchemaDocument(
      av.object({
        values: av.array(av.record(av.optional(av.any()))),
        fallback: av.unknown()
      }),
      "example POST RequestSchema"
    ),
    /example POST RequestSchema contains unconstrained wire values.*root\.properties\.values\.items\.(?:values|valueSchema)\.(?:inner|schema).*root\.properties\.fallback/
  );
  assert.doesNotThrow(() => toPublishedJsonSchemaDocument(
    av.object({ payload: JsonValueSchema }),
    "example POST RequestSchema"
  ));
  assert.doesNotThrow(() => toPublishedJsonSchemaDocument(
    ViewMetadataSchema,
    "MetadataResponseSchema"
  ));
  assert.throws(
    () => toPublishedJsonSchemaDocument(
      av.object({ value: av.string() }, { unknownKeys: "allow" }),
      "unsafe ResponseSchema"
    ),
    /unknownKeys: "allow" at root/
  );
});

test("optional and nullable aliases retain JSON references and report nested publication issues", () => {
  class ExportedNode extends av.BaseSchema<unknown, unknown> {
    constructor(private readonly node: av.SchemaNode) { super(); }
    _validate(input: unknown): unknown { return input; }
    _toNode(): av.SchemaNode { return this.node; }
  }
  for (const kind of ["optional", "nullable"]) {
    for (const key of ["inner", "schema"]) {
      for (const loose of ["any", "unknown"]) {
        const schema = new ExportedNode({ kind, [key]: { kind: loose } } as av.SchemaNode);
        assert.throws(() => toPublishedJsonSchemaDocument(schema), error => {
          assert.match((error as Error).message, /unconstrained wire values/);
          assert.match((error as Error).message, /root\.(?:inner|schema)/);
          return true;
        });
      }
      const schema = new ExportedNode({ kind, [key]: { kind: "ref", ref: "#/definitions/BetterPortalJsonValue" } } as av.SchemaNode);
      const document = toJsonSchemaDocument(schema);
      assert.ok((document.definitions as Record<string, unknown>).BetterPortalJsonValue);
    }
    assert.throws(() => toPublishedJsonSchemaDocument(new ExportedNode({
      kind, inner: { kind: "string" }, schema: { kind: "any" }
    } as av.SchemaNode)), /unconstrained wire values/);
    assert.throws(() => toPublishedJsonSchemaDocument(new ExportedNode({ kind } as av.SchemaNode)), /Missing/);
  }
});

test("record exports retain recursive JSON definitions and enforce publication policy", () => {
  const document = toPublishedJsonSchemaDocument(av.record(JsonValueSchema));
  assert.ok((document.definitions as Record<string, unknown>).BetterPortalJsonValue);
  assert.deepEqual(av.importSchema(document as unknown as av.AnyValiDocument).parse({ nested: [null, { enabled: true }] }),
    { nested: [null, { enabled: true }] });
  assert.throws(() => toPublishedJsonSchemaDocument(av.record(av.any())), /unconstrained wire values/);
  assert.throws(() => toPublishedJsonSchemaDocument(av.record(av.unknown())), /unconstrained wire values/);
  assert.throws(() => toPublishedJsonSchemaDocument(av.record(av.object({}, { unknownKeys: "allow" }))), /unknownKeys: "allow"/);
});

test("menu schemas permit 32 levels and reject deeper or circular menus", () => {
  const item = (children: unknown[] = []): Record<string, unknown> => ({ id: uuidv7(), children });
  let valid = item();
  for (let depth = 1; depth < BETTERPORTAL_MENU_MAX_DEPTH; depth++) valid = item([valid]);
  assert.equal(BetterPortalMenuItemSchema.safeParse(valid).success, true);

  const tooDeep = item([valid]);
  const result = BetterPortalMenuItemSchema.safeParse(tooDeep);
  assert.equal(result.success, false);
  if (!result.success) assert.match(result.issues[0]?.message ?? "", /maximum depth of 32/);

  const circular = item();
  circular.children = [circular];
  assert.equal(BetterPortalMenuItemSchema.safeParse(circular).success, false);
});

test("multipart uploads have a concrete portable schema", () => {
  const data = new Uint8Array([1, 2, 3]);
  assert.deepEqual(MultipartRequestSchema.parse({
    fields: { title: "Report", tags: ["one", "two"] },
    files: {
      document: {
        fieldName: "document",
        filename: "report.pdf",
        contentType: "application/pdf",
        size: data.byteLength,
        data
      }
    }
  }).files.document, {
    fieldName: "document",
    filename: "report.pdf",
    contentType: "application/pdf",
    size: data.byteLength,
    data
  });
  assert.doesNotThrow(() => toPublishedJsonSchemaDocument(MultipartRequestSchema, "MultipartSchema"));
});
