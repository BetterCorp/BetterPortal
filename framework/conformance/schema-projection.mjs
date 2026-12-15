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
