import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

// HTMX 4.0.2 (0BSD). The published module cannot opt out of global startup.
// Pin both inputs before applying these changes, including in development builds.
// Review the adapter and re-run the browser fixture before changing these hashes.
async function pinnedSource(file: string, digest: string): Promise<string> {
  const path = require.resolve("htmx.org/dist/" + file);
  const bytes = await readFile(path);
  if (createHash("sha256").update(bytes).digest("hex") !== digest) {
    throw new Error(`Unexpected HTMX source for ${file}. Review Embedded's HTMX 4.0.2 adapter before upgrading.`);
  }
  return bytes.toString("utf8");
}

function replaceBlock(source: string, from: string, until: string, replacement = "") {
  const start = source.indexOf(from);
  const end = source.indexOf(until, start + from.length);
  if (start < 0 || end < 0) throw new Error(`Missing Embedded HTMX boundary ${from}`);
  return source.slice(0, start) + replacement + source.slice(end);
}

function isolateCore(source: string): string {
  // Remove auto-boot, global configuration and stylesheet installation.
  let core = source.slice(0, source.indexOf('if (typeof window !== "undefined") window.htmx'));
  core = replaceBlock(core, "let init = () => this.initialize();", "#initHtmxConfig() {", "}\n");
  core = replaceBlock(core, "let metaConfig =", "registerExtension(name, extension) {",
    'this.config.history = false; this.config.mode = "cors"; this.#approvedExt = "sse"; }\n');
  core = replaceBlock(core, "initialize() {", "async swap(ctx)", "destroy(element) { this.#cleanup(element, true) }\n");
  core = core.replace("this.#initRequestIndicatorCss();", "");

  // A single app coordinator handles all navigation, including redirect headers.
  core = replaceBlock(core, "#pushUrlIntoHistory(path) {", "#handleHxOnAttributes(node) {");
  core = replaceBlock(core, "#handleHeadersAndMaybeReturnEarly(ctx) {", "#initTimeout(ctx) {",
    "#handleHeadersAndMaybeReturnEarly(ctx) { return !!(ctx.hx.redirect || ctx.hx.location || ctx.hx.refresh === 'true') }\n");
  core = core.replace("this.#handleHistoryUpdate(ctx);", "")
    .replace("ctx.keepIndicators = true;", "")
    .replace("if (ctx.title && ctx.swap !== 'none') document.title = ctx.title;", "")
    .replace('"HX-Current-URL": location.href,', "");

  // Service scripts and executable HTMX expressions are outside this renderer's contract.
  core = replaceBlock(core, "#apiMethods(thisArg) {", "process(root, force) {",
    '#executeJavaScript() { throw new Error("Embedded does not execute HTMX expressions") }\n');
  core = replaceBlock(core, "let hxOnNodes = [root];", "for (let elt of this.#queryEltAndDescendants(root, this.#actionSelector))");
  core = replaceBlock(core, "#handleHxOnAttributes(node) {", "#showIndicators(ctx) {");
  core = replaceBlock(core, "#processScripts(container) {", "destroy(element) {",
    '#processScripts(container) { for (const script of container.querySelectorAll("script")) script.remove() }\n');
  core = core.replace("let {fragment, title} = this.#makeFragment(ctx.text);",
    "let {fragment, title} = this.#makeFragment(ctx.text); prepare(fragment, ctx.sourceElement);");

  // Target resolution, state, events and DOM lookups are private to the outlet.
  // The lexical document is the ShadowRoot. Only node creation needs ownerDocument.
  core = core.replaceAll("document.body", "outlet")
    .replaceAll("document.create", "document.ownerDocument.create")
    .replace("composed: true", "composed: false")
    // Internal cleanup hooks run before trigger(). Block only the outward DOM
    // events and queued requests, including those from a late response body.
    .replace("let target = on?.isConnected ? on : document;",
      "if (lifetime.signal.aborted) return false; let target = inScope(on) ? on : document;")
    .replace("if (ctx.hx?.trigger) {", "if (!lifetime.signal.aborted && ctx.hx?.trigger) {")
    .replace("async #issueRequest(ctx) {", "async #issueRequest(ctx) { if (!inScope(ctx.sourceElement)) return;")
    .replace("return this.#findAllExt(elt, selector.slice(7), thisAttr, true);", "return [];")
    .replace("return elt.getRootNode?.({composed: global})", "return document")
    .replace("return [...new Set(result)]", "return [...new Set(result)].filter(inScope)")
    .replace("if (!root?.isConnected) return;", "if (!inScope(root)) return;")
    .replace("if (!elt.isConnected) return", "if (!inScope(elt)) return")
    .replace("if (!target) return;\n            if (typeof swapSpec", "if (!inScope(target)) return;\n            if (typeof swapSpec")
    .replace("if (swapStyle === 'none') return;",
      "if (swapStyle === 'none' || (target === outlet && !['innerHTML','innerMorph','textContent','afterbegin','beforeend'].includes(swapStyle))) return;")
    .replace("if (swapStyle === 'delete') {",
      "if (!inScope(target)) { this.#removeClass(target, 'htmx-swapping'); return; }\nif (swapStyle === 'delete') {")
    .replace("ctx.fetch ||= window.fetch.bind(window)", "")
    .replace("let response = await ctx.fetch(ctx.request.action, ctx.request);",
      "if (!inScope(elt)) return; let response = await transport(ctx.request.action, ctx.request); if (!inScope(elt)) return;")
    .replace("ctx.text = await response.text();", "ctx.text = await response.text(); if (!inScope(elt)) return;");
  return core;
}

function isolateSse(source: string): string {
  // All reconnects use the current authorized transport. No document visibility
  // listener or automatic connection after removal. Abort the pending retry timer.
  const sse = replaceBlock(source, "if (config.pauseOnBackground) {", "connection.cancelled = false;");
  return sse.replace("await fetch(", "await transport(")
    .replaceAll("element.isConnected", "inScope(element)")
    .replace("connection.delayCanceller = r;\n                        setTimeout(r, delay);",
      "const timer = setTimeout(r, delay); connection.delayCanceller = () => { clearTimeout(timer); r() };")
    .replace("connection.delayCanceller = null;", "connection.delayCanceller = null; if (element._htmx?.sse !== connection) break;")
    .replace("htmx_config_request: (element, {ctx}) => {",
      "htmx_config_request: (element, {ctx}) => { if (!api.attributeValue(element, 'hx-sse:connect')) return;");
}

/** Private factory for the inline runtime bundle. No globals or dynamic evaluation. */
export async function engineSource(): Promise<string> {
  const [core, sse] = await Promise.all([
    pinnedSource("htmx.esm.js", "de983374dc39cdaa5e4d09638b3cb9953ee8e82406a824565b738aa4c3b32a83"),
    pinnedSource("ext/hx-sse.js", "e5146b0ce7793f9ae53b36d1fae2ae9257f1b46c43a5cdaaa60cb55292c9ce39")
  ]);
  return `/*! HTMX 4.0.2 and hx-sse (0BSD), adapted for an isolated root. */
function createEngine(root, outlet, request, prepare = () => {}) {
  const document = root;
  const lifetime = new AbortController();
  const inScope = el => !lifetime.signal.aborted && el instanceof Element &&
    el.isConnected && el.getRootNode() === root && outlet.contains(el);
  const transport = (url, init) => {
    const signal = init.signal ? AbortSignal.any([lifetime.signal, init.signal]) : lifetime.signal;
    signal.throwIfAborted();
    return request(url, {method: init.method, headers: init.headers, body: init.body, signal});
  };
  ${isolateCore(core)}
  ${isolateSse(sse)}
  return {
    process(element = outlet) { htmx.process(element); },
    destroy() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      htmx.destroy(outlet);
    }
  };
}`;
}
