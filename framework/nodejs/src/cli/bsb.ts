import { spawnSync } from "node:child_process";
import { cpSync, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { dirname, join, resolve } from "node:path";

// BSB reads schema packages from the consumer's own node_modules before hooks.
// A normal direct installation already satisfies this. For npm workspaces,
// temporarily materialize the built provider, keeping BSB's pin checks intact.
export function withBsbProvider<T>(directory: string, run: () => T): T {
  const manifest = resolve(directory, "package.json");
  const { bsb } = JSON.parse(readFileSync(manifest, "utf8"));
  const requireFromProject = createRequire(manifest);
  const staged: string[] = [];
  // Only these two known providers may be copied. BSB checks the exact
  // installed identity, export, digest and selections before extraction.
  const providers = [
    ["@betterportal/plugin-bsb", "bsb/config-schemas.json", bsb?.schemaPackages],
    ["@betterportal/framework", "bsb/config-fragments.json", bsb?.schemaFragments]
  ] as const;
  try {
    for (const [provider, schema, pins] of providers) {
      if (!Array.isArray(pins) || !pins.some(pin => pin?.package === provider)) continue;
      const target = resolve(directory, "node_modules", provider);
      if (lstatSync(target, { throwIfNoEntry: false })) continue;
      const source = dirname(requireFromProject.resolve(provider + "/package.json"));
      mkdirSync(dirname(target), { recursive: true });
      mkdirSync(target);
      staged.push(target);
      for (const file of ["package.json", schema, "lib"]) {
        cpSync(join(source, file), join(target, file), { recursive: true });
      }
    }
    return run();
  } finally {
    for (const target of staged) rmSync(target, { recursive: true, force: true });
  }
}

export function runBsb(command: "build" | "dev", args: string[]): void {
  const manifest = findPackageJSON("@bsb/base", resolve("package.json"));
  if (!manifest) throw new Error("Missing @bsb/base");
  const bin = JSON.parse(readFileSync(manifest, "utf8")).bin["bsb-plugin-cli"];
  const result = withBsbProvider(process.cwd(), () =>
    spawnSync(process.execPath, [resolve(dirname(manifest), bin), command, ...args], { stdio: "inherit" })
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
