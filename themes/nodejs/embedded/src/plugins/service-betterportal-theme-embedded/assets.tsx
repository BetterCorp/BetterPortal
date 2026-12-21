import { js } from "jsx-htmx";
import {
  buildBetterPortalShellRuntimeAsset,
  type BetterPortalShellAdapter,
  type ShellRuntimeAsset
} from "@betterportal/theme-runtime";

import { build, transform } from "esbuild";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { engineSource } from "./engine.js";
import packageJson from "../../../package.json" with { type: "json" };

const requireAsset = createRequire(import.meta.url);
const bundles = new Map<string, Promise<ShellRuntimeAsset>>();

async function browserAsset(name: string): Promise<ShellRuntimeAsset> {
  const script = name === "embed.js" ? "loader" : name === "controls.js" ? "controls" : "website";
  // Run the same bundler from tsx in development and the compiled npm package.
  const source = fileURLToPath(new URL("./" + script + (import.meta.url.endsWith(".tsx") ? ".ts" : ".js"), import.meta.url));
  const result = await build({
    entryPoints: [source], platform: "browser", target: "es2022", format: script === "loader" ? "iife" : "esm",
    define: { __BP_VERSION__: JSON.stringify(packageJson.version) }, bundle: true, minify: true, write: false
  });
  const engine = script === "controls" ? (await transform(await engineSource(), { minify: true, target: "es2022" })).code : "";
  return { body: engine + result.outputFiles[0].text, contentType: "application/javascript; charset=utf-8" };
}

async function stylesheet(scoped: boolean): Promise<ShellRuntimeAsset> {
  const bootstrap = await readFile(requireAsset.resolve("bootstrap/dist/css/bootstrap.min.css"), "utf8");
  const styles = bootstrap
    .replace(/\/\*# sourceMappingURL=.*?\*\//g, "");
  const css = scoped ? styles.replaceAll(":root", ":host").replaceAll("}body{", "}.bp-website{")
    .replace(/(\d*\.?\d+)rem\b/g, (_, size) => Number(size) * 16 + "px") + `
    :host {display:block; isolation:isolate}
    .bp-website[data-bs-theme=light] {color-scheme:light}
    .bp-website[data-bs-theme=dark] {color-scheme:dark}
    .bp-website {background:var(--bp-embed-background,var(--bs-body-bg)); color:var(--bs-body-color);
      text-align:start; text-transform:none; letter-spacing:normal; word-spacing:normal; white-space:normal;
      font:normal 400 16px/1.5 var(--bp-embed-font,var(--bs-font-sans-serif));
      --bs-primary:var(--bp-embed-accent,#0d6efd); --bs-border-radius:var(--bp-embed-radius,6px)}
    .bp-website .btn-primary {--bs-btn-bg:var(--bs-primary);--bs-btn-border-color:var(--bs-primary)}
    [aria-busy=true] {cursor:progress} .bp-status:empty {display:none}
    ` : styles;
  return { body: css, contentType: "text/css; charset=utf-8" };
}

const EmbeddedAdapterSource = js(() => {
  window.BetterPortalShellAdapter = {
    initComponents: function () {},
    disposeComponents: function () {},
    closeContainingOverlay: function () {},
    scrollToTop: function () {},
    setLoading: function (loading, outlet) {
      if (outlet) outlet.classList.toggle("bp-embedded__loading", loading);
    },
    showRequestError: function (_status, _content) {
      const outlet = document.querySelector("[data-bp-main-outlet]");
      if (outlet) outlet.innerHTML = '<div class="bp-embedded__error">Unable to load embedded content.</div>';
    },
    replaceMainWithError: function (_title, message, _action, _context, outlet) {
      if (!outlet) return;
      outlet.innerHTML = "";
      const error = document.createElement("div");
      error.className = "bp-embedded__error";
      error.textContent = message || "Unable to load embedded content.";
      outlet.appendChild(error);
    }
  } satisfies BetterPortalShellAdapter;
});

let RuntimeAsset: Promise<ShellRuntimeAsset> | undefined;

export async function loadEmbeddedAsset(assetPath: string): Promise<ShellRuntimeAsset | null> {
  const normalized = assetPath.replace(/^\/+/, "");
  if (["embed.js", "website.js", "controls.js", "website.css", "bootstrap.css"].includes(normalized)) {
    if (!bundles.has(normalized)) {
      const asset = normalized.endsWith(".css") ? stylesheet(normalized === "website.css") : browserAsset(normalized);
      bundles.set(normalized, asset.catch(error => { bundles.delete(normalized); throw error; }));
    }
    return bundles.get(normalized)!;
  }
  if (normalized !== "embedded-core.js") return null;
  RuntimeAsset ??= buildBetterPortalShellRuntimeAsset({
    adapterSource: EmbeddedAdapterSource
  });
  return RuntimeAsset;
}
