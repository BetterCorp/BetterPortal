import type { controls } from "./controls.js";
import { destination, pageUrl, websiteUrl } from "./routes.js";
import { mode, siteMode } from "./modes.js";
import { connect } from "./session.js";

export interface WebsiteApi {
  base: string;
  mount(el: HTMLElement): Promise<void>;
  unmount(el: HTMLElement): void;
  refresh(el: HTMLElement): Promise<void>;
  sync(): Promise<void>;
}

interface Mount {
  el: HTMLElement;
  root: ShadowRoot;
  surface: HTMLElement;
  outlet: HTMLElement;
  status: HTMLElement;
  styles?: Promise<void>;
  cancelStyles?: () => void;
  controller?: ReturnType<typeof controls>;
  pending?: AbortController;
  path?: URL;
}
const currentUrl = () => new URL(location.href);
const locationKey = (url: URL) => url.pathname + url.search;

function notify(el: HTMLElement, name: string, detail = {}) {
  return el.dispatchEvent(new CustomEvent("bp:embed-" + name, {detail, cancelable: name === "navigate"}));
}

export async function createWebsite(base: string, initial: Response, version: string, controlsModule: () => Promise<typeof import("./controls.js")>): Promise<WebsiteApi> {
  const mounts = new Map<HTMLElement, Mount>();
  let primary: Mount | undefined;
  let lifetime: AbortController | undefined;
  let lastLocation = locationKey(currentUrl());
  let active = 0;
  const waiting: Array<() => void> = [];
  const session = await connect(base + ".well-known/bp/embed/v1", initial, invalidate);
  const redirects = new WeakMap<Mount, number>();

  const media = window.matchMedia("(prefers-color-scheme: dark)");
  const preferenceKey = "bp.theme.mode:" + location.host;

  function applyMode(m: Mount) {
    let choice = siteMode(m.el);
    if (!choice) {
      try { choice = mode(localStorage.getItem(preferenceKey)); } catch { /* use the app setting */ }
    }
    choice ??= mode(session.config.themeMode) ?? "system";
    const concrete = choice === "system" ? (media.matches ? "dark" : "light") : choice;
    if (m.surface.dataset.bsTheme !== concrete) m.surface.dataset.bsTheme = concrete;
  }

  function listenForAppearance(signal: AbortSignal) {
    const update = () => mounts.forEach(applyMode);
    media.addEventListener("change", update, {signal});
    window.addEventListener("storage", event => {
      if (event.key === preferenceKey || event.key === null) update();
    }, {signal});
    document.addEventListener("bp:theme-mode-changed", update, {signal});
    const observer = new MutationObserver(records => {
      for (const m of mounts.values()) {
        if (records.some(r => r.target === m.el || (m.el.dataset.bpTheme === "host" && r.target.contains(m.el)))) applyMode(m);
      }
    });
    observer.observe(document.documentElement, {subtree:true, attributes:true,
      attributeFilter:["data-bp-theme", "data-bs-theme", "data-theme"]});
    signal.addEventListener("abort", () => observer.disconnect(), {once:true});
  }

  function clear(m: Mount) {
    m.pending?.abort();
    m.controller?.destroy();
    m.controller = undefined;
    m.outlet.replaceChildren();
    m.status.replaceChildren();
  }

  async function invalidate(except?: HTMLElement, discovery?: Promise<void>) {
    for (const m of mounts.values()) if (m.el !== except) clear(m);
    // Replacing the pending controller before discovery settles would discard
    // the logout response. A real navigation or unmount still supersedes it.
    if (discovery) await discovery.catch(() => {});
    setTimeout(() => {
      for (const m of mounts.values()) if (m.el !== except && (!m.pending || m.pending.signal.aborted)) void load(m);
    }, 0);
  }

  function error(m: Mount, code: string) {
    const {loginPath, authenticated} = session.config;
    const signIn = !authenticated && loginPath && loginPath !== location.pathname && ["unavailable","401"].includes(code);
    const unavailable = ["unavailable","401","403","404"].includes(code);
    m.status.textContent = code === "duplicate" ? "Only one current page can be shown here."
      : signIn ? "Sign in to continue. " : unavailable ? "This view is unavailable. " : "Unable to load this view. ";
    if (code !== "duplicate") {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn btn-sm btn-outline-primary";
      button.textContent = signIn ? "Sign in" : "Retry";
      button.onclick = () => {
        if (signIn && loginPath) {
          const login = websiteUrl(loginPath);
          login.searchParams.set("next", locationKey(currentUrl()));
          navigate(primary ?? m, login);
        } else {
          redirects.delete(m);
          void load(m);
        }
      };
      m.status.append(button);
    }
    notify(m.el, "error", {code});
  }

  function anchor(m: Mount, url: URL) {
    if (!url.hash) return;
    let id: string;
    try { id = decodeURIComponent(url.hash.slice(1)); } catch { return; }
    m.root.getElementById(id)?.scrollIntoView?.();
  }

  function navigate(m: Mount, url: URL, replace = false, response?: Response) {
    if (url.origin !== location.origin) return error(m,"destination");
    if (m !== primary) {
      if (m.el.hasAttribute("data-bp-route")) {
        m.path = url;
        void load(m);
      } else if (primary) navigate(primary, url, replace);
      else location.assign(url.href);
      return;
    }
    if (!notify(m.el, "navigate", {path: locationKey(url) + url.hash, replace})) return;
    if (m.el.dataset.bpNavigation === "host") {
      if (replace) location.replace(url.href);
      else location.assign(url.href);
      return;
    }
    if (location.href !== url.href) {
      if (replace) history.replaceState(history.state, "", url);
      else history.pushState(history.state, "", url);
    }
    void sync(true, response);
  }

  async function sync(userNavigation = false, response?: Response) {
    const url = currentUrl();
    if (lastLocation === locationKey(url) && !response) {
      if (primary) anchor(primary,url);
      return;
    }
    lastLocation = locationKey(url);
    await Promise.all(Array.from(mounts.values(), m => {
      if (m.path || m.el.dataset.bpView || m.el.hasAttribute("data-bp-route")) return;
      return load(m, m === primary && userNavigation, m === primary ? response : undefined);
    }));
  }

  function redirect(m: Mount, response: Response) {
    const headers = response.headers;
    const redirect = headers.get("hx-location") || headers.get("hx-redirect");
    if (!redirect && headers.get("hx-refresh") !== "true") return false;
    const count = (redirects.get(m) ?? 0) + 1;
    redirects.set(m, count);
    if (count > 4) throw Error("redirect");
    if (!redirect) {
      // Refresh the requesting outlet in place, including local anchors and pinned items.
      void load(m);
      return true;
    }
    let path = redirect.trim();
    if (path.startsWith("{")) path = JSON.parse(path).path;
    const url = new URL(path, location.origin);
    const page = url.origin === location.origin ? websiteUrl(locationKey(url) + url.hash) : pageUrl(session.config, url);
    if (!page) throw Error("redirect");
    if (page.href === location.href) void load(m);
    else navigate(m, page, true);
    return true;
  }

  function ensureStyles(m: Mount) {
    return m.styles ??= new Promise<void>((resolve, reject) => {
      const css = document.createElement("link");
      css.rel = "stylesheet";
      css.href = base + "_themes/embedded/assets/website.css" + version;
      const finish = (loaded: boolean) => {
        clearTimeout(timeout);
        css.onload = css.onerror = null;
        m.cancelStyles = undefined;
        if (loaded) return resolve();
        m.styles = undefined;
        css.remove();
        reject(Error("styles"));
      };
      const timeout = setTimeout(() => finish(false), 20000);
      css.onload = () => finish(true);
      css.onerror = m.cancelStyles = () => finish(false);
      m.root.prepend(css);
    });
  }

  async function load(m: Mount, focus = false, existing?: Response) {
    if (mounts.get(m.el) !== m) return;
    m.pending?.abort();
    const pending = m.pending = new AbortController();
    const {signal} = pending;
    const url = m.path ?? currentUrl();
    const {outlet, status, el, root} = m;
    outlet.setAttribute("aria-busy","true");
    status.replaceChildren();
    const timer = setTimeout(() => { if (!signal.aborted) status.textContent = "Loading…"; }, 150);
    if (active >= 4) await new Promise<void>(resolve => waiting.push(resolve));
    active++;
    try {
      await session.ready();
      signal.throwIfAborted();
      const config = session.config;
      applyMode(m);
      const selector = m.path ? document.createElement('div') : el;
      const {route, target} = destination(config, selector, url);
      const request = async (input: URL, init: RequestInit) => {
        const response = await session.request(input, init, el);
        if (m.pending !== pending || mounts.get(el) !== m) return new Response(null, {status:204});
        if (redirect(m, response)) return new Response(null, {status:204});
        return response;
      };
      const [response, {controls}] = await Promise.all([existing ?? request(target, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        headers:{Accept:"text/html; mode=page"}
      }), controlsModule(), ensureStyles(m)]);
      signal.throwIfAborted();
      if (!response.ok) throw Error(String(response.status));
      if (response.status !== 204 && !response.headers.get("content-type")?.startsWith("text/html")) throw Error("response");
      const html = await response.text();
      signal.throwIfAborted();
      redirects.delete(m);
      m.controller?.destroy();
      m.controller = controls({root, outlet, route, target, request, config: session.config, primary: m === primary,
        current: () => m.pending === pending && mounts.get(el) === m,
        navigate: (url, replace, response) => navigate(m, url, replace, response), error: code => error(m,code)});
      m.controller.render(html);
      signal.throwIfAborted();
      status.textContent = !html.trim() && m === primary ? "No results." : "";
      if (focus) {
        const heading = outlet.querySelector<HTMLElement>("h1,h2,[role=heading]") || outlet;
        heading.tabIndex = -1;
        heading.focus({preventScroll:true});
      }
      if (m === primary) anchor(m,url);
      notify(el, "ready");
    } catch (reason) {
      if (signal.aborted) return;
      m.controller?.destroy();
      outlet.replaceChildren();
      error(m, reason instanceof Error ? reason.message.match(/^(401|403|404|unavailable|selectors|parameters|view|fragment|path)$/)?.[0] ?? "load" : "load");
    } finally {
      clearTimeout(timer);
      if (!signal.aborted) outlet.removeAttribute("aria-busy");
      active--;
      waiting.shift()?.();
    }
  }

  async function mount(el: HTMLElement) {
    if (!el.isConnected) return;
    const existing = mounts.get(el);
    if (existing) return applyMode(existing);
    const main = !["data-bp-route","data-bp-component","data-bp-fragment","data-bp-view"].some(a => el.hasAttribute(a));
    const root = el.shadowRoot ?? el.attachShadow({mode:"open"});
    const outlet = document.createElement("div");
    outlet.id = "bp-main";
    const surface = document.createElement("div");
    surface.className = "bp-website";
    outlet.setAttribute("role","region");
    outlet.setAttribute("aria-label",el.getAttribute("aria-label") || "BetterPortal");
    const status = document.createElement("div");
    status.className = "bp-status";
    status.setAttribute("role","status");
    const m: Mount = {el, outlet, status, root, surface};
    applyMode(m);
    surface.append(status, outlet);
    root.replaceChildren(surface);
    if (main && primary) return error(m,"duplicate");
    mounts.set(el,m);
    if (main) {
      primary = m;
      lastLocation = locationKey(currentUrl());
    }
    if (!lifetime) {
      lifetime = new AbortController();
      session.listen(lifetime.signal);
      listenForAppearance(lifetime.signal);
      window.addEventListener("popstate", () => void sync(), {signal:lifetime.signal});
      window.addEventListener("hashchange", () => {
        if (primary) anchor(primary,currentUrl());
      }, {signal:lifetime.signal});
    }
    return load(m);
  }
  function unmount(el: HTMLElement) {
    const m = mounts.get(el);
    if (!m) return;
    if (m === primary) primary = undefined;
    clear(m);
    m.cancelStyles?.();
    mounts.delete(el);
    m.root.replaceChildren(document.createElement("slot"));
    if (!mounts.size) {
      lifetime?.abort();
      lifetime = undefined;
    }
    notify(el,"unmount");
  }
  return {base, mount, unmount, sync: () => sync(), async refresh(el) {
    const m = mounts.get(el);
    if (m) await load(m);
    else await mount(el);
  }};
}
