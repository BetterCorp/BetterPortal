import * as av from "anyvali";
import type { AnyValiDocument, SchemaNode } from "anyvali";
import type { JsonObject } from "../contracts/json.js";

export type Can = (permission: string) => boolean;
const deny: Can = () => false;

/** Preserve internal requiredness. The public contract permits omission. */
export function permission<T extends av.BaseSchema>(key: string, value: T): T {
  if (!key.trim() || key !== key.trim()) throw new Error("Expected a non-empty permission key");
  return value.metadata({ bpPermission: key });
}

/** Server-side presentation only. Always protect the data on its schema too. */
export function BP_Permission<T>({ ctx, permission, children, fallback }: {
  ctx: { can?: Can }; permission: string; children?: T; fallback?: T;
}): T | null {
  return (ctx.can?.(permission) ? children : fallback) ?? null;
}

function condition(node: SchemaNode): string | undefined {
  const key = node.metadata?.bpPermission;
  if (key !== undefined) {
    if (typeof key !== "string" || !key.trim()) throw new Error("Invalid permission metadata");
    return key;
  }
  if (node.kind === "optional" || node.kind === "nullable") return condition((node.schema ?? node.inner)!);
}

/** Produce an independent schema for clients, preserving the original producer schema. */
export function publicFields(document: JsonObject): JsonObject {
  if (!JSON.stringify(document).includes('"bpPermission"')) return structuredClone(document);
  const output = structuredClone(document) as unknown as AnyValiDocument;
  function mayOmit(node: SchemaNode, seen = new Set<SchemaNode>()): boolean {
    if (seen.has(node)) return false;
    seen.add(node);
    if (condition(node)) return true;
    switch (node.kind) {
      case "ref": {
        const name = node.ref.slice("#/definitions/".length);
        if (!Object.hasOwn(output.definitions, name)) throw new Error("Unresolved permission schema reference");
        return mayOmit(output.definitions[name], seen);
      }
      case "optional": case "nullable": return mayOmit((node.schema ?? node.inner)!, seen);
      case "union": return node.variants.some(child => mayOmit(child, seen));
      case "intersection": return node.allOf.some(child => mayOmit(child, seen));
      default: return false;
    }
  }
  const guarded: SchemaNode[] = [];
  function visit(node: SchemaNode) {
    if (mayOmit(node)) guarded.push(node);
    switch (node.kind) {
      case "object":
        for (const [key, field] of Object.entries(node.properties)) {
          visit(field);
          if (!mayOmit(field)) continue;
          node.required = node.required.filter(name => name !== key);
          if (field.kind !== "optional") node.properties[key] = { kind: "optional", schema: field };
        }
        break;
      case "record": visit((node.values ?? node.valueSchema)!); break;
      case "array": visit(node.items); break;
      case "tuple": (node.items ?? node.elements)!.forEach(visit); break;
      case "optional": case "nullable": visit((node.schema ?? node.inner)!); break;
      case "intersection": node.allOf.forEach(visit); break;
      case "union": node.variants.forEach(visit); break;
    }
  }
  visit(output.root);
  Object.values(output.definitions ?? {}).forEach(visit);
  // An optional ref still applies the definition's default on a missing key.
  // Keep the original definition for other fields that legitimately use it.
  const projected = new Map<string, string>();
  const visited = new Set<SchemaNode>();
  function removeDefault(node: SchemaNode): void {
    if (visited.has(node)) return;
    visited.add(node);
    delete node.default;
    switch (node.kind) {
      case "optional": case "nullable": return removeDefault((node.schema ?? node.inner)!);
      case "union": return node.variants.forEach(removeDefault);
      case "intersection": return node.allOf.forEach(removeDefault);
      case "ref": {
        const name = node.ref.slice("#/definitions/".length);
        if (!Object.hasOwn(output.definitions, name)) throw new Error("Unresolved permission schema reference");
        let alias = projected.get(name);
        if (!alias) {
          alias = name + "WithoutDefault";
          while (Object.hasOwn(output.definitions, alias)) alias += "_";
          projected.set(name, alias);
          projected.set(alias, alias);
          output.definitions[alias] = structuredClone(output.definitions[name]);
          removeDefault(output.definitions[alias]);
        }
        node.ref = "#/definitions/" + alias;
      }
    }
  }
  guarded.forEach(removeDefault);
  return output as unknown as JsonObject;
}

const documents = new WeakMap<object, AnyValiDocument | null>();
const omit = Symbol("omitted");

/** Operate only on validated values; never mutate objects shared by subscribers. */
export function filterFields<T>(schema: av.BaseSchema | JsonObject, value: T, can: Can = deny): T {
  let doc = documents.get(schema);
  if (doc === undefined) {
    const raw = schema instanceof av.BaseSchema ? av.exportSchema(schema) : schema as unknown as AnyValiDocument;
    doc = JSON.stringify(raw).includes('"bpPermission"') ? raw : null;
    documents.set(schema, doc);
  }
  if (!doc) return value;
  const definitions = doc.definitions;
  function visit(node: SchemaNode, data: unknown, depth: number): unknown {
    if (depth > 256) throw new Error("Permission traversal depth exceeded");
    const key = condition(node);
    if (key && !can(key)) return omit;
    if (data === omit) return data;
    const project = (child: SchemaNode, entry: unknown) => visit(child, entry, depth + 1);
    switch (node.kind) {
      case "optional": case "nullable": return project((node.schema ?? node.inner)!, data);
      case "ref": {
        const name = node.ref.slice("#/definitions/".length);
        if (!Object.hasOwn(definitions, name)) throw new Error("Unresolved permission schema reference");
        return project(definitions[name], data);
      }
      case "union": case "intersection": {
        // Never allow a broader variant to restore a restricted property.
        let result = data;
        for (const child of node.kind === "union" ? node.variants : node.allOf) {
          result = project(child, result) as typeof result;
        }
        return result;
      }
      case "array": case "tuple":
        if (!Array.isArray(data)) return data;
        return data.map((item, index) => {
          const child = node.kind === "array" ? node.items : (node.items ?? node.elements)![index];
          const result = child ? project(child, item) : item;
          if (result === omit) throw new Error("Permissions must guard object fields, not array positions");
          return result;
        });
      case "object": case "record":
        if (data === null || typeof data !== "object" || Array.isArray(data)) return data;
        return Object.fromEntries(Object.entries(data).flatMap(([name, entry]) => {
          const child = node.kind === "record" ? node.values ?? node.valueSchema
            : Object.hasOwn(node.properties, name) ? node.properties[name] : undefined;
          const result = child ? project(child, entry) : entry;
          return result === omit ? [] : [[name, result]];
        }));
      default: return data;
    }
  }
  const result = visit(doc.root, value, 0);
  if (result === omit) throw new Error("Permissions must guard object fields, not the root");
  return result as T;
}
