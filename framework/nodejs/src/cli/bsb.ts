import { spawnSync } from "node:child_process";
import { cpSync, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { dirname, join, resolve } from "node:path";

// BSB reads schema packages from the consumer's own node_modules before hooks.
// A normal direct installation already satisfies this. For npm workspaces,
// temporarily materialize the built provider, keeping BSB's pin checks intact.
export function withBsbProvider<T>(directory: string, run: () => T): T {
  const provider = "@betterportal/plugin-bsb";
  const target = resolve(directory, "node_modules", provider);
  if (lstatSync(target, { throwIfNoEntry: false })) return run();

  const requireFromProject = createRequire(resolve(directory, "package.json"));
  const source = dirname(requireFromProject.resolve(provider + "/package.json"));
  mkdirSync(dirname(target), { recursive: true });
  mkdirSync(target);
  try {
    for (const file of ["package.json", "bsb/config-schemas.json", "lib"]) {
      cpSync(join(source, file), join(target, file), { recursive: true });
    }
    return run();
  } finally {
    rmSync(target, { recursive: true, force: true });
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
