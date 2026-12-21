import DOMPurify from "dompurify";
import { pageUrl, serviceUrl, websiteUrl, type Snapshot, type Route } from "./routes.js";

declare function createEngine(root: ShadowRoot, outlet: HTMLElement,
  request: (url: string, init: RequestInit) => Promise<Response>,
  prepare: (fragment: DocumentFragment | Element, source: Element) => void):
  {process: (element: Element) => void; destroy: () => void};

type Controls = {
  primary: boolean;
  current: () => boolean;
  root: ShadowRoot;
  outlet: HTMLElement;
  config: Snapshot;
  route: Route;
  target: URL;
  request: (url: URL, init: RequestInit) => Promise<Response>;
  navigate: (url: URL, replace?: boolean, response?: Response) => void;
  error: (code: string) => void;
};

const verbs = ["hx-get", "hx-post", "hx-put", "hx-patch", "hx-delete"];
const allowed = [...verbs, "bp-no-override", "hx-headers", "hx-target", "hx-trigger", "hx-swap", "hx-select", "hx-disable",
  "hx-confirm", "hx-encoding", "hx-indicator", "hx-include", "hx-vals", "hx-download", "hx-sse:connect", "hx-sse:swap",
  "hx-ext", "hx-disabled-elt", "hx-swap-oob", "hx-push-url", "hx-replace-url"];

function clean(content: string) {
  const safe = DOMPurify.sanitize(content, {
    RETURN_DOM_FRAGMENT:true, USE_PROFILES:{html:true, svg:true},
    FORBID_TAGS:["style","link","base","meta","title","iframe","object","embed","script","foreignObject"],
    FORBID_ATTR:["autofocus", "srcdoc", "formaction", "formtarget", "is", "data-bs-theme"],
    ADD_TAGS:["bp-route"], ADD_ATTR:allowed
  });
  if (!safe) throw Error("markup");
  return safe;
}

function dispositionName(header: string | null) {
  if (!header) return;
  const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(header);
  if (encoded) {
    try { return decodeURIComponent(encoded[1].trim()); } catch { /* use the plain filename */ }
  }
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(header);
  return plain?.[1] || plain?.[2]?.trim();
}

export function controls(options: Controls) {
  const {root, outlet, target, route, config, navigate, error} = options;
  const lifetime = new AbortController();
  const links = new WeakMap<Element, URL>();
  function prepare(fragment: DocumentFragment | Element, source?: Element) {
    const owner = source?.closest("[data-bp-service]")?.getAttribute("data-bp-service");
    const parent = config.routes.find(r => r.serviceId === owner) ?? route;
    for (const el of Array.from(fragment.querySelectorAll("*"))) {
      const explicit = el.closest("[data-bp-service]")?.getAttribute("data-bp-service");
      const local = config.routes.find(r => r.serviceId === explicit) ?? parent;
      for (const attr of Array.from(el.attributes)) {
        if (attr.name.startsWith("data-hx-")) {
          el.removeAttribute(attr.name);
          const normalized = attr.name.slice(5);
          if (allowed.includes(normalized)) el.setAttribute(normalized, attr.value);
        }
      }
      if (el.hasAttribute("hx-ext")) el.removeAttribute("hx-ext");
      for (const attr of [...verbs, "hx-sse:connect", "hx-download"]) {
        const raw = el.getAttribute(attr);
        if (!raw) continue;
        el.setAttribute(attr, serviceUrl(raw, local, target).href);
      }
      if (el instanceof HTMLImageElement && !el.closest("[bp-no-override],[data-bp-no-override]")) {
        const src = el.getAttribute("src")?.trim();
        if (src && !/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(src)) {
          const base = local.serviceId === route.serviceId ? target : new URL(local.serviceBaseUrl.replace(/\/+$/, "") + "/");
          el.src = serviceUrl(src, local, base).href;
        }
      }
      if (el instanceof HTMLAnchorElement && el.hasAttribute("href")) {
        const raw = el.getAttribute("href")!;
        if (raw.startsWith("#") || el.closest("[bp-no-override],[data-bp-no-override]")) continue;
        const service = serviceUrl(raw, local, target);
        const page = pageUrl(config, service);
        if (page) {
          el.href = page.href;
          links.set(el, page);
        }
      }
      if (el instanceof HTMLFormElement) {
        const raw = el.getAttribute("action");
        if (!verbs.some(attr => el.hasAttribute(attr))) {
          el.setAttribute(el.getAttribute("method")?.toLowerCase() === "post" ? "hx-post" : "hx-get",
            serviceUrl(raw || "", local, target).href);
          if (!el.hasAttribute("hx-target")) el.setAttribute("hx-target", "#bp-main");
        }
        // Never allow native submission of a partially initialized controller.
        el.removeAttribute("action");
      }
    }
  }

  function render(html: string) {
    const fragment = clean(html);
    prepare(fragment);
    const next = fragment.querySelector("[data-bp-login-redirect]")?.getAttribute("data-bp-login-redirect");
    outlet.replaceChildren(fragment);
    engine.process(outlet);
    if (next && options.primary && route.serviceId === config.authServiceId && route.href === config.loginPath) {
      let url: URL;
      try { url = websiteUrl(next); }
      catch { return; } // Keep the server-rendered Continue link as a fallback.
      if (url.pathname !== location.pathname || url.search !== location.search) {
        navigate(url, true);
      }
    }
  }

  const engine = createEngine(root, outlet, async (input, init) => {
    const url = new URL(input, target);
    const headers = new Headers(init.headers);
    if (!headers.get("accept") || headers.get("accept") === "*/*") headers.set("accept","text/html; mode=page");
    const response = await options.request(url, {...init, headers});
    if (response.status === 204 || response.headers.get("content-type")?.includes("text/event-stream")) return response;
    const type = response.headers.get("content-type") ?? "";
    if (!type.includes("text/html")) return new Response(null, {status: response.status, headers: response.headers});
    // Sanitize before HTMX parses response directives such as out-of-band swaps.
    // Keep resources inert until prepare() has resolved service-relative URLs.
    const host = document.createElement("template");
    host.content.append(clean(await response.text()));
    const result = new Response(host.innerHTML, {status:response.status, headers:response.headers});
    Object.defineProperty(result, "url", {value:url.href});
    return result;
  }, (fragment, source) => {
    // Includes SSE, which does not pass through response.text().
    const box = document.createElement("template");
    box.content.append(...Array.from(fragment.childNodes));
    fragment.append(clean(box.innerHTML));
    prepare(fragment, source);
  });
  const listen = (name: string, handler: (event: Event) => void, capture = false) =>
    root.addEventListener(name, handler, {signal:lifetime.signal, capture});
  listen("submit", e => {
    e.preventDefault();
    const form = e.target as HTMLFormElement;
    if (!form.checkValidity() || form.classList.contains("htmx-request")) e.stopImmediatePropagation();
  }, true);
  listen("click", event => {
    const e = event as MouseEvent;
    if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const control = (e.target as Element).closest("a,button,[hx-download]");
    if (!control) return;
    const download = control.getAttribute("hx-download");
    if (download) {
      e.preventDefault();
      void options.request(new URL(download), {signal:lifetime.signal}).then(async response => {
        if (!response.ok) throw Error();
        const blob = await response.blob();
        if (lifetime.signal.aborted || !options.current()) return;
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = control.getAttribute("download") || dispositionName(response.headers.get("content-disposition"))
          || new URL(download).pathname.split("/").pop() || "download";
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      }).catch(() => { if (!lifetime.signal.aborted && options.current()) error("download"); });
      return;
    }
    if (control.id === "bp-login-continue" && control.hasAttribute("data-next")) {
      e.preventDefault();
      navigate(websiteUrl(control.getAttribute("data-next")!));
      return;
    }
    if (!(control instanceof HTMLAnchorElement) || control.target && control.target !== "_self" || control.hasAttribute("download")) return;
    const hash = control.getAttribute("href");
    if (hash?.startsWith("#") && !control.closest("[bp-no-override],[data-bp-no-override]") &&
        !verbs.some(key => control.hasAttribute(key))) {
      e.preventDefault();
      let id: string;
      try { id = decodeURIComponent(hash.slice(1)); } catch { return; }
      const section = root.getElementById(id);
      if (section) {
        if (options.primary) navigate(new URL(hash, location.href));
        else section.scrollIntoView();
      }
      return;
    }
    const page = links.get(control);
    if (page && !verbs.some(key => control.hasAttribute(key))) {
      e.preventDefault();
      navigate(page);
    }
  });

  listen("htmx:after:request", event => {
    if (!options.current()) {
      event.preventDefault();
      return;
    }
    const ctx = (event as CustomEvent).detail.ctx;
    const source = ctx.sourceElement as Element;
    const status = ctx.response.status;
    const bp = source.closest("bp-route[data-bp-route]");
    if (bp && (bp.getAttribute("data-bp-mode") === "embed" && source === bp || status >= 400)) {
      event.preventDefault();
      const state = status === 401 ? "noauth" : status === 403 ? "noperm" : status >= 400 ? "error" : status === 204 ? "empty" : "ok";
      const templates = Array.from(bp.querySelectorAll<HTMLTemplateElement>(":scope > template[data-bp-route-state]"));
      const lookup = (name: string) => templates.find(t => t.dataset.bpRouteState === name);
      const template = lookup("status:" + status) ?? lookup("status:" + String(status).slice(0,2) + "x")
        ?? lookup("status:" + String(status)[0] + "xx") ?? lookup(state)
        ?? (state !== "empty" && state !== "ok" ? lookup("error") : null);
      const content = template?.content.cloneNode(true) as DocumentFragment ?? document.createDocumentFragment();
      if (state === "ok") {
        const placeholder = content.querySelector("template[data-bp-route-insertion]");
        if (placeholder) placeholder.replaceWith(clean(ctx.text));
        else content.append(clean(ctx.text));
      }
      prepare(content, source);
      bp.replaceChildren(...templates, content);
      bp.setAttribute("data-bp-state", state);
      bp.setAttribute("aria-busy","false");
      for (const child of Array.from(bp.children)) if (!(child instanceof HTMLTemplateElement)) engine.process(child);
      return;
    }
    if (status >= 400) {
      const message = root.getElementById("bp-login-error");
      if (message) {
        message.textContent = "Sign-in failed. Check your details and try again.";
        message.classList.remove("d-none");
      } else error("request");
    }
    if (options.primary && status >= 200 && status < 300 && status !== 204 && ctx.target === outlet && ctx.request.method === "GET") {
      const page = pageUrl(config, new URL(ctx.request.action, target));
      if (page && page.href !== location.href && source.getAttribute("hx-push-url") !== "false") {
        event.preventDefault();
        navigate(page, source.hasAttribute("hx-replace-url"), new Response(ctx.text, {headers:ctx.response.headers}));
      }
    }
  });
  listen("htmx:error", () => error("request"));
  return {render, destroy() { lifetime.abort(); engine.destroy(); }};
}
