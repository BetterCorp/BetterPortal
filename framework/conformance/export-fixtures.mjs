import { readFile, writeFile } from "node:fs/promises";
import * as av from "anyvali";
import { stableContractDocument } from "./schema-projection.mjs";

const file = new URL("schema-cases.json", import.meta.url);
// Keep native integer fixtures exact when Node rewrites the shared corpus.
const cases = JSON.parse(await readFile(file, "utf8"), (_key, value, context) =>
  typeof value === "number" ? JSON.rawJSON(context.source) : value);
const sensitive = av.object({ secret: av.string().describe("Private setting", { sensitive: true }) }, { unknownKeys: "reject" });
const fixtures = {
  "sensitive-encrypt": sensitive,
  "sensitive-reject-plaintext-storage": sensitive,
  "sensitive-decrypt": sensitive,
  "default-null": av.object({ value: av.nullable(av.string()).default(null) }, { unknownKeys: "reject" }),
  "default-present-null": av.object({ value: av.string().default("fallback") }, { unknownKeys: "reject" }),
  "coerce-int": av.int().coerce({ from: "string" }),
  "coerce-int-empty": av.int().coerce({}),
  "coerce-int-from-string": av.int().coerce({ from: "string" }),
  "unknown-reject": av.object({}, { unknownKeys: "reject" })
};
for (const scenario of cases) {
  const schema = fixtures[scenario.id];
  if (!schema) continue;
  const reference = scenario.document;
  scenario.document = stableContractDocument(av.exportSchema(schema), reference);
  // Canonical coercion arrays are not portable across every checked SDK yet.
  // Retain the existing portable encoding, then prove that re-importing it has
  // the same fixture behavior as the native schema authored above.
  if (Object.hasOwn(reference.root, "coerce") && Object.hasOwn(scenario.document.root, "coerce")) {
    scenario.document.root.coerce = structuredClone(reference.root.coerce);
  }
  const action = scenario.action;
  for (const [source, candidate] of [["native", schema], ["portable", av.importSchema(scenario.document)]]) {
    const input = JSON.parse(JSON.stringify(scenario.input));
    const result = action === "encrypt" ? { success: true, data: av.encrypt(candidate, input, (_path, value) => `encrypted:${JSON.stringify(value)}`) }
      : action === "decrypt" ? { success: true, data: av.decrypt(candidate, input, (_path, value) => JSON.parse(value.slice("encrypted:".length))) }
      : action === "encrypted" ? av.safeParseEncrypted(candidate, input)
      : candidate.safeParse(input);
    if (result.success !== (scenario.valid ?? true) || (result.success && JSON.stringify(result.data) !== JSON.stringify(scenario.output))) {
      throw new Error(`Invalid ${source} fixture: ${scenario.id}`);
    }
  }
}
const content = JSON.stringify(cases, null, 2) + "\n";
if (process.argv.includes("--check")) {
  if (await readFile(file, "utf8") !== content) throw new Error("Stale fixtures");
} else await writeFile(file, content);
console.log("Checked native fixture semantics");
