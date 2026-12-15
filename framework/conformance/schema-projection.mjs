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

export function pick(node, fields) {
  node = unwrap(node);
  if (node.kind !== "object" || !node.properties) throw new Error("Expected projected object schema");
  for (const name of Object.keys(node.properties)) {
    if (!fields.includes(name)) delete node.properties[name];
  }
  node.required = (node.required ?? []).filter(name => fields.includes(name));
  node.unknownKeys = "strip";
}

export function recordValues(node) {
  node = unwrap(node);
  const values = node.values ?? node.valueSchema;
  if (node.kind !== "record" || !values) throw new Error("Expected projected record value schema");
  return values;
}

// Keep the checked portable corpus stable across SDK export spelling changes.
// Traverse schema positions only: defaults, enum values and metadata are data.
export function stableContractDocument(document) {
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
      case "optional": case "nullable": output.inner = visit(output.inner); break;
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
  return result;
}
