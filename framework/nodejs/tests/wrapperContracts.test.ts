import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { emitTypeScriptClient } from "../src/cli/client.js";
import { readContract } from "../src/cli/project.js";

test("generated contracts preserve optional and nullable fields through client generation", async t => {
  // Keep the fixture under the workspace so generated imports resolve the local SDK.
  const root = mkdtempSync(join(import.meta.dirname, "wrapper-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const route = join(root, "src/demo/bp-routes/contact");
  mkdirSync(route, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({
    version: "1.2.3", type: "module", betterportal: { routes: ["src/demo/bp-routes"] }
  }));
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      target: "ES2022", module: "NodeNext", strict: true, skipLibCheck: true,
      rootDir: "src", outDir: "lib"
    }
  }));
  writeFileSync(join(root, "src/demo/index.ts"), `
    export class Plugin {
      static getBPDefinition() {
        return { manifest: { pluginId: "com.example.demo", title: "Demo", description: "Demo service" } };
      }
    }
  `);
  writeFileSync(join(route, "index.ts"), 'export { title, description } from "./GET.js";\n');
  writeFileSync(join(route, "GET.ts"), `
    import * as av from "anyvali";
    import { createHandler, JsonValueSchema } from "@betterportal/framework";
    export const operationId = "contact.read";
    export const title = "Contact";
    export const description = "Read a contact";
    export const auth = { required: false, permissions: [] };
    export const QuerySchema = av.object({ name: av.optional(av.string()) });
    export const ResponseSchema = av.object({
      nickname: av.optional(av.string().minLength(1)),
      note: av.nullable(av.string()),
      details: av.optional(av.nullable(JsonValueSchema))
    });
    export default createHandler({ query: QuerySchema, response: ResponseSchema }, () => ({ note: null }));
  `);
  const bp = ["--import", "tsx", join(import.meta.dirname, "../src/cli/bp.ts"), "run"];
  const run = (args: string[]) => execFileSync(process.execPath, args, { cwd: root, stdio: "inherit" });
  run([...bp, "gen"]);
  run([fileURLToPath(import.meta.resolve("typescript/bin/tsc"))]);
  run([...bp, "contract"]);

  const contract = readContract(join(root, "lib/bp-contracts/com.example.demo.json"));
  const operation = contract.manifest.views[0].operations[0];
  const response = operation.jsonResponseSchema;
  assert.ok(response);
  const { root: schema, definitions } = JSON.parse(JSON.stringify(response));
  assert.deepEqual(schema.required, ["note"]);
  assert.ok(definitions.BetterPortalJsonValue);
  const child = Object.hasOwn(schema.properties.nickname, "schema") ? "schema" : "inner";
  assert.deepEqual(schema.properties.nickname, { kind: "optional", [child]: { kind: "string", minLength: 1 } });
  assert.deepEqual(schema.properties.note, { kind: "nullable", [child]: { kind: "string" } });

  for (const key of ["schema", "inner"]) {
    const fixture = JSON.parse(JSON.stringify(contract, (_, node) => {
      if (node?.kind === "optional" || node?.kind === "nullable") {
        const { schema, inner, ...wrapper } = node;
        return { ...wrapper, [key]: schema ?? inner };
      }
      return node;
    }));
    const client = emitTypeScriptClient("demo", fixture);
    assert.ok(client.includes('query?: { "name"?: string | undefined }'));
    assert.ok(client.includes('"nickname"?: string | undefined'));
    assert.ok(client.includes('"note": string | null'));
    assert.ok(client.includes('"details"?: JsonValue | null | undefined'));
  }
});
