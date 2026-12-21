import { importSchema } from "anyvali";

// Snapshots supply optional wrapper depth only. Invalid output from an interrupted
// generation must be replaceable. The caller still compares raw bytes in --check.
export function contractReference(content) {
  if (!content) return undefined;
  try {
    const reference = JSON.parse(content);
    importSchema(reference);
    return reference;
  } catch {
    return undefined;
  }
}

// Project owned schema documents without depending on an SDK wrapper's child key.
export function unwrap(node) {
  while (node?.kind === "optional" || node?.kind === "nullable") {
    // Older exports use inner. Canonical wrappers still contain exactly one
    // schema child; defaults and metadata are data and must never be traversed.
    const children = Object.entries(node).filter(([key, value]) => key !== "default" && key !== "metadata"
      && value && typeof value === "object" && !Array.isArray(value) && typeof value.kind === "string");
    if (children.length !== 1) throw new Error(`Expected one schema child in ${node.kind} wrapper`);
    node = children[0][1];
  }
  if (!node || typeof node !== "object") throw new Error("Missing projected schema node");
  return node;
}

function projectionNode(node, reference) {
  if (!reference) return node;
  const child = value => value.inner ?? value.schema;
  const depth = value => {
    let count = 0;
    while (value?.kind === "optional") { count++; value = child(value); }
    return count;
  };
  const bareOptional = value => value?.kind === "optional" && Object.keys(value).length === 2
    && (Object.hasOwn(value, "inner") !== Object.hasOwn(value, "schema"));
  // The checked shape chooses only redundant wrapper depth. Never copy its
  // constraints/defaults or discard decorated wrappers from the source schema.
  if (node.kind === "optional" && reference.kind === "optional") {
    const wanted = depth(reference);
    while (depth(node) > wanted && bareOptional(node) && bareOptional(child(node))) node = child(node);
    while (depth(node) < wanted) node = { kind: "optional", inner: node };
  }
  const output = { ...node };
  switch (node.kind) {
    case "optional": case "nullable": {
      const key = Object.hasOwn(node, "inner") ? "inner" : "schema";
      output[key] = projectionNode(node[key], reference.kind === node.kind ? child(reference) : undefined);
      break;
    }
    case "object":
      output.properties = Object.fromEntries(Object.entries(node.properties).map(([name, value]) =>
        [name, projectionNode(value, reference.properties?.[name])]));
      break;
    case "array": output.items = projectionNode(node.items, reference.items); break;
    case "record": {
      const key = Object.hasOwn(node, "valueSchema") ? "valueSchema" : "values";
      output[key] = projectionNode(node[key], reference.valueSchema ?? reference.values);
      break;
    }
    case "tuple": case "union": case "intersection": {
      const key = node.kind === "tuple" ? Object.hasOwn(node, "items") ? "items" : "elements"
        : node.kind === "union" ? "variants" : "allOf";
      const references = reference[key] ?? (node.kind === "tuple" ? reference.items ?? reference.elements : undefined);
      output[key] = node[key].map((value, index) => projectionNode(value, references?.[index]));
      break;
    }
  }
  return output;
}

export function pick(node, fields, reference) {
  node = unwrap(node);
  if (node.kind !== "object" || !node.properties) throw new Error("Expected projected object schema");
  for (const name of Object.keys(node.properties)) {
    if (!fields.includes(name)) delete node.properties[name];
  }
  node.required = (node.required ?? []).filter(name => fields.includes(name));
  node.unknownKeys = "strip";
  if (reference) {
    const shape = unwrap(reference);
    for (const [name, value] of Object.entries(node.properties)) {
      node.properties[name] = projectionNode(value, shape.properties?.[name]);
    }
  }
}

export function recordValues(node) {
  node = unwrap(node);
  const values = node.values ?? node.valueSchema;
  if (node.kind !== "record" || !values) throw new Error("Expected projected record value schema");
  return values;
}

// Keep the checked portable corpus stable across SDK export spelling changes.
// Traverse schema positions only: defaults, enum values and metadata are data.
export function stableContractDocument(document, reference) {
  const result = structuredClone(document);
  function visit(node) {
    if (!node || typeof node !== "object") throw new Error("Missing portable schema node");
    const aliases = node.kind === "optional" || node.kind === "nullable" ? { schema: "inner" }
      : node.kind === "record" ? { values: "valueSchema" }
        : node.kind === "tuple" ? { elements: "items" } : {};
    for (const [canonical, portable] of Object.entries(aliases)) {
      if (Object.hasOwn(node, canonical) && Object.hasOwn(node, portable)) {
        throw new Error(`Ambiguous ${node.kind} schema fields: ${canonical}, ${portable}`);
      }
    }
    const output = Object.fromEntries(Object.entries(node).map(([key, value]) => [Object.hasOwn(aliases, key) ? aliases[key] : key, value]));
    switch (output.kind) {
      case "optional":
        output.inner = visit(output.inner);
        // Legacy exports repeat the inherited default on the optional wrapper.
        // Keep explicit wrapper overrides and nullable behavior unchanged.
        if (!Object.hasOwn(output, "default") && Object.hasOwn(output.inner, "default")) {
          output.default = structuredClone(output.inner.default);
        }
        break;
      case "nullable": output.inner = visit(output.inner); break;
      case "record":
        output.valueSchema = visit(output.valueSchema);
        if (Object.hasOwn(output, "keys") && Object.hasOwn(output, "keySchema")) {
          throw new Error("Ambiguous record schema fields: keys, keySchema");
        }
        // JSON object keys are strings already. Preserve constrained key schemas;
        // only an explicit, otherwise empty string schema equals the old default.
        for (const key of ["keys", "keySchema"]) {
          if (!Object.hasOwn(output, key)) continue;
          output[key] = visit(output[key]);
          if (output[key].kind === "string" && Object.keys(output[key]).length === 1) delete output[key];
        }
        break;
      case "array": if (output.items) output.items = visit(output.items); break;
      case "tuple": output.items = output.items.map(visit); break;
      case "object":
        output.properties = Object.fromEntries(Object.entries(output.properties).map(([name, child]) => [name, visit(child)]));
        break;
      case "union": output.variants = output.variants.map(visit); break;
      case "intersection": output.allOf = output.allOf.map(visit); break;
    }
    // Legacy records place their value schema immediately after kind. The SDK
    // may put defaults before structural fields; portable defaults always trail
    // schema constraints. Do not reorder any application data inside a default.
    const ordered = output.kind === "record"
      ? { kind: output.kind, valueSchema: output.valueSchema,
        ...Object.fromEntries(Object.entries(output).filter(([key]) => key !== "kind" && key !== "valueSchema")) }
      : output;
    if (Object.hasOwn(ordered, "default")) {
      const value = ordered.default;
      delete ordered.default;
      ordered.default = value;
    }
    return ordered;
  }
  result.root = visit(result.root);
  for (const [name, node] of Object.entries(result.definitions ?? {})) result.definitions[name] = visit(node);
  if (reference) {
    result.root = projectionNode(result.root, reference.root);
    for (const [name, node] of Object.entries(result.definitions ?? {})) {
      result.definitions[name] = projectionNode(node, reference.definitions?.[name]);
    }
  }
  return result;
}
