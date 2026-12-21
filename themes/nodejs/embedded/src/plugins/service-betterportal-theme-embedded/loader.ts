// Classic script. Capture the deployment before any asynchronous work.
declare const __BP_VERSION__: string;
declare global {
  interface Window { BetterPortalEmbed?: import("./website.js").WebsiteApi }
}
const script = document.currentScript as HTMLScriptElement;
const base = new URL(".", script.src).href;
const selector = "[data-bp-embed]";
const assets = base + "_themes/embedded/assets/";
const version = "?v=" + __BP_VERSION__;
const endpoint = base + ".well-known/bp/embed/v1";

function install() {
  let starting: Promise<import("./website.js").WebsiteApi> | undefined;
  const disabled = new WeakSet<HTMLElement>();
  const pending = new WeakMap<HTMLElement, Promise<void>>();
  const lazy = typeof IntersectionObserver === "function" ? new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) schedule(entry.target as HTMLElement, true);
  }, { rootMargin: "200px" }) : null;

  // A browser can cache a failed module import by URL. Only retries need a new URL.
  function moduleLoader<T>(file: string) {
    let pendingImport: Promise<T> | undefined;
    let attempt = 0;
    return () => {
      if (!pendingImport) {
        const url = assets + file + version + (attempt ? "&retry=" + attempt : "");
        pendingImport = import(url) as Promise<T>;
        void pendingImport.catch(() => { pendingImport = undefined; attempt++; });
      }
      return pendingImport;
    };
  }
  const runtime = moduleLoader<typeof import("./website.js")>("website.js");
  const controls = moduleLoader<typeof import("./controls.js")>("controls.js");

  function start() {
    if (!starting) {
      const preload = document.createElement("link");
      preload.rel = "preload";
      preload.as = "style";
      preload.href = assets + "website.css" + version;
      preload.onload = preload.onerror = () => preload.remove();
      document.head.append(preload);
      // Match the crossorigin=anonymous preload on cross-origin deployments.
      const snapshot = fetch(endpoint, { mode: "cors", redirect: "error", signal: AbortSignal.timeout(15000),
        credentials: new URL(endpoint).origin === location.origin ? "omit" : "same-origin" });
      const clientModule = runtime();
      void controls();
      starting = Promise.all([clientModule, snapshot])
        .then(([client, response]) => client.createWebsite(base, response, version, controls))
        .catch(error => { starting = undefined; throw error; });
    }
    return starting;
  }

  function mount(el: HTMLElement): Promise<void> {
    disabled.delete(el);
    lazy?.unobserve(el);
    const existing = pending.get(el);
    if (existing) return existing;
    const promise: Promise<void> = start().then(client => {
      if (!disabled.has(el) && el.isConnected) return client.mount(el);
    }).catch(() => {
      if (!el.isConnected || disabled.has(el)) return;
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "Unable to load this view. Retry";
      button.onclick = () => { button.remove(); void mount(el); };
      el.append(button);
      el.dispatchEvent(new CustomEvent("bp:embed-error", {detail:{code:"startup"}}));
    }).finally(() => { if (pending.get(el) === promise) pending.delete(el); });
    pending.set(el, promise);
    return promise;
  }

  function schedule(el: HTMLElement, force = false) {
    if (!el.isConnected || disabled.has(el)) return;
    if (!force && !el.shadowRoot && lazy && el.dataset.bpLoading !== "eager" &&
      (el.dataset.bpLoading === "lazy" || el.hasAttribute("data-bp-component") || el.hasAttribute("data-bp-fragment"))) lazy.observe(el);
    else void mount(el);
  }
  function stop(el: HTMLElement) {
    lazy?.unobserve(el);
    pending.delete(el);
    if (starting) void starting.then(client => client.unmount(el), () => {});
  }
  window.BetterPortalEmbed = {
    base, mount, unmount(el) { disabled.add(el); stop(el); },
    async refresh(el) { return (await start()).refresh(el); },
    async sync() { if (starting) await (await starting).sync(); }
  };
  function visit(node: Node, action: (el: HTMLElement) => void) {
    if (!(node instanceof HTMLElement)) return;
    if (node.matches(selector)) action(node);
    node.querySelectorAll<HTMLElement>(selector).forEach(el => action(el));
  }
  new MutationObserver(records => {
    const changed = new Set<HTMLElement>();
    for (const r of records) {
      if (r.type === "attributes") changed.add(r.target as HTMLElement);
      r.removedNodes.forEach(node => visit(node, el => { if (!el.isConnected) stop(el); }));
      r.addedNodes.forEach(node => visit(node, el => schedule(el)));
    }
    for (const el of changed) {
      stop(el);
      if (el.matches(selector)) schedule(el);
    }
  }).observe(document.documentElement, {subtree:true, childList:true, attributes:true,
    attributeFilter:["embed","component","fragment","route","view","params","navigation","loading"].map(key => "data-bp-" + key)});
  document.querySelectorAll<HTMLElement>(selector).forEach(el => schedule(el));
}
if (!window.BetterPortalEmbed) install();
else if (window.BetterPortalEmbed.base !== base) script.dispatchEvent(new CustomEvent("bp:embed-error", {detail:{code:"deployment"}}));
export {};
