/* @jsxImportSource @betterportal/framework */
import { js } from "jsx-htmx";
import type { HtmlRenderable, ViewRenderContext } from "@betterportal/framework";
import type { ResponseData } from "../../../tenantManagement.js";

const setupScript = js(() => {
  document.querySelectorAll<HTMLElement>("[data-shell-setup]:not([data-bound])").forEach(panel => {
    panel.dataset.bound = "true";
    const field = (name: string) => panel.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
    const host = panel.querySelector<HTMLSelectElement>("[name=website]")!;
    const links = panel.querySelectorAll<HTMLAnchorElement>("[data-verify]");
    const kind = field("kind");
    const catalog = panel.querySelector<HTMLSelectElement>("[name=view]")!;
    const params = panel.querySelector<HTMLElement>("[data-route-params]")!;
    const item = field("item");
    const suggestions = panel.querySelector<HTMLDataListElement>("datalist")!;
    const output = panel.querySelector<HTMLTextAreaElement>("textarea")!;
    const feedback = panel.querySelector<HTMLElement>("[role=status]")!;
    const buttons = panel.querySelectorAll<HTMLButtonElement>("[data-copy]");
    const loader = document.createElement("script");
    loader.defer = true;
    loader.src = panel.dataset.shellSetup + "/embed.js";
    const preload = document.createElement("link");
    preload.rel = "preload";
    preload.as = "fetch";
    preload.crossOrigin = "anonymous";
    preload.href = panel.dataset.shellSetup + "/.well-known/bp/embed/v1";
    const snippet = () => {
      const container = document.createElement("div");
      container.setAttribute("data-bp-embed", "");
      const appearance = field("appearance").value;
      if (appearance) container.dataset.bpTheme = appearance;
      feedback.textContent = "";
      if (kind.value === "page") {
        if (field("hostRouter").checked) container.dataset.bpNavigation = "host";
      } else {
        if (!/^[\w.-]+$/.test(item.value.trim())) {
          if (item.value) feedback.textContent = "Use letters, numbers, underscores, dots or hyphens.";
          return "";
        }
        container.setAttribute("data-bp-" + kind.value, item.value.trim());
        if (catalog.value) container.dataset.bpView = catalog.value;
        const values = Array.from(params.querySelectorAll("input")).map(input => [input.dataset.routeParam!, input.value.trim()]);
        if (values.some(([, value]) => !value || value === "." || value === "..")) {
          feedback.textContent = "Enter a valid value for each parameter.";
          return "";
        }
        if (values.length) container.dataset.bpParams = JSON.stringify(Object.fromEntries(values));
      }
      return container.outerHTML.replace('data-bp-embed=""', "data-bp-embed");
    };
    const update = () => {
      const markup = snippet();
      const hint = field("preload");
      hint.disabled = kind.value !== "page" || new URL(loader.src).origin === host.value;
      const head = hint.checked && !hint.disabled ? preload.outerHTML + "\n" : "";
      output.value = markup ? head + loader.outerHTML.replace('defer=""', "defer") + "\n" + markup : "";
      buttons.forEach(button => { button.disabled = !markup; });
      links.forEach((link, index) => { link.hidden = index !== host.selectedIndex; });
    };
    const select = () => {
      const secondary = kind.value !== "page";
      panel.querySelector<HTMLElement>("[data-secondary]")!.hidden = !secondary;
      panel.querySelector<HTMLElement>("[data-primary]")!.hidden = secondary;
      suggestions.replaceChildren();
      params.replaceChildren();
      item.value = "";
      if (secondary) {
        const view = catalog.selectedOptions[0];
        const names: string[] = JSON.parse((kind.value === "component" ? view.dataset.components : view.dataset.fragments) || "[]");
        for (const name of names) suggestions.append(new Option(name, name));
        const required: string[] = JSON.parse(view.dataset.params || "[]");
        for (const name of required) {
          const label = document.createElement("label");
          label.className = "form-label w-100 mt-2";
          label.textContent = name;
          const input = document.createElement("input");
          input.className = "form-control";
          input.dataset.routeParam = name;
          input.required = true;
          label.append(input);
          params.append(label);
        }
      }
      update();
    };
    kind.addEventListener("change", select);
    catalog.addEventListener("change", select);
    panel.addEventListener("input", update);
    host.addEventListener("change", update);
    buttons.forEach(button => button.addEventListener("click", async () => {
      const split = output.value.lastIndexOf("\n");
      const start = button.dataset.copy === "container" ? split + 1 : 0;
      const end = button.dataset.copy === "head" ? split : output.value.length;
      const value = output.value.slice(start, end);
      if (!value) return;
      try {
        await navigator.clipboard.writeText(value);
        feedback.textContent = "Copied.";
      } catch {
        output.focus();
        output.setSelectionRange(start, end);
        feedback.textContent = "Copy the selected code manually.";
      }
    }));
    select();
  });
});

export function render(data: ResponseData, ctx: ViewRenderContext): HtmlRenderable {
  const setup = data.setup;
  if (!setup) return <p role="alert">This app no longer supports setup. Refresh Tenants &amp; Apps.</p>;
  const link = (path: string, label: string) => {
    const target = ctx.route({ path, method: "GET", query: { appId: setup.appId } })?.absoluteUiPath;
    return target ? <a href={target} target="_blank" rel="noopener noreferrer">{label}</a> : null;
  };
  const ready = Boolean(setup.hosts.length && setup.base);
  return <section data-shell-setup={ready ? setup.base : undefined}>
    <h4 class="h6">1. Website</h4>
    <p class="small">The website hostname selects the app. Keep your website’s DNS unchanged.</p>
    <nav class="d-flex flex-wrap gap-3 small mb-3" aria-label="App settings">
      {link("/routes", "Route Designer")}{link("/services", "Services")}{link("/auth", "Permissions")}
    </nav>
    {setup.issues.map(issue => <div class="alert alert-warning small" role="alert">{issue}</div>)}
    {ready ? <>
      <label class="form-label w-100">Registered website
        <select class="form-select" name="website">{setup.hosts.map(host => <option value={host}>{host}</option>)}</select>
      </label>
      <h4 class="h6 mt-4">2. Content</h4>
      <label class="form-label w-100">Show
        <select class="form-select" name="kind">
          <option value="page">Current page</option><option value="component">Component</option><option value="fragment">Fragment</option>
        </select>
      </label>
      <div data-primary="">
        <p class="small">The main view follows the full website path and query string. Use one per template.</p>
        <label><input class="form-check-input" type="checkbox" name="hostRouter" /> Website controls navigation</label>
        <p class="form-text">For an existing router, cancel <code>bp:embed-navigate</code> on the main container, navigate to <code>event.detail.path</code> and call <code>BetterPortalEmbed.sync()</code> after changing the URL.</p>
        <label><input class="form-check-input" type="checkbox" name="preload" /> Preload website settings</label>
        <p class="form-text">For a separate theme origin, the optional header hint starts discovery while the script loads.</p>
      </div>
      <div data-secondary="" hidden>
        <label class="form-label w-100">View
          <select class="form-select" name="view">
            <option value="">Use the current page</option>
            {setup.views.map(view => <option value={view.id} data-params={JSON.stringify(view.params)}
              data-components={JSON.stringify(view.components)} data-fragments={JSON.stringify(view.fragments)}>{view.title} · {view.id}</option>)}
          </select>
        </label>
        <label class="form-label w-100">Published name
          <input class="form-control" list={`bp-setup-names-${setup.appId}`} name="item" autocomplete="off" />
        </label>
        <datalist id={`bp-setup-names-${setup.appId}`}></datalist>
        <div class="form-text">Choose a synced name or enter the published name from your service. Only use public parameter values.</div>
        <div data-route-params=""></div>
      </div>
      <label class="form-label w-100 mt-2">Appearance
        <select class="form-select" name="appearance">
          <option value="">BetterPortal default</option>
          <option value="host">Follow website</option>
          <option value="system">System (automatic)</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
      </label>
      <p class="form-text">The default uses the saved BetterPortal preference or your configured mode.
        Follow website tracks the nearest <code>data-bs-theme</code> or <code>data-theme</code> setting.</p>
      <h4 class="h6 mt-4">3. Install</h4>
      <p class="small">Place the script once in your website header. Put the container in the template or CMS HTML block.</p>
      <textarea class="form-control font-monospace small" rows={5} aria-label="Installation code" readonly placeholder="Enter the published name and any required parameters."></textarea>
      <div class="d-flex flex-wrap gap-2 mt-2">
        <button type="button" class="btn btn-primary btn-sm" data-copy="all" disabled>Copy snippet</button>
        <button type="button" class="btn btn-outline-primary btn-sm" data-copy="head" disabled>Copy header</button>
        <button type="button" class="btn btn-outline-primary btn-sm" data-copy="container" disabled>Copy container</button>
      </div>
      <div role="status" class="small mt-1"></div>
      <details class="small mt-2"><summary>Performance and content security policy</summary>
        <p>Preconnect to the theme origin on pages using the main view. Allow its scripts and styles in your website policy.</p>
        <code class="text-break">{new URL(setup.base).origin}</code>
        <p class="mt-2">Review these connection origins for <code>connect-src</code>. Allow only the services you use.</p>
        <ul>{setup.connections.map(origin => <li class="text-break">{origin}</li>)}</ul>
      </details>
      <h4 class="h6 mt-4">4. Verify setup</h4>
      <p class="small">Use the real website. Check the view, reload a detail page and try Back and Forward. Verify sign-in where required.</p>
      {setup.hosts.map((host, index) => {
        const url = new URL(setup.example || "/", host);
        const href = url.origin === host && !url.username && !url.password ? url.href : host;
        return <a class="text-break" data-verify="" href={href} hidden={index !== 0}
          target="_blank" rel="noopener noreferrer">Open {href}</a>;
      })}
      <script>{setupScript}</script>
    </> : null}
  </section>;
}
