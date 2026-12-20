/* @jsxImportSource @betterportal/framework */

export function webhookPanel(tenantId: string, appId: string | undefined, apiBase: string) {
  return (
    <details class="card shadow-sm mb-4" data-bp-webhooks="" data-tenant={tenantId} data-app={appId ?? ""} data-api={apiBase}>
      <summary class="card-header">Webhooks</summary>
      <section class="card-body">
        <p class="text-secondary small">Global administrators can manage all registrations. Delivery history stays on the publisher and may cover only one replica.</p>
        <div class="d-flex flex-wrap gap-2 mb-3" data-controls=""></div>
        <div class="mb-3" data-list=""></div>
        <form class="row g-2 align-items-end" hidden>
          <div class="col-md-3">
            <label class="form-label">Event
              <select class="form-select" name="event" required></select>
            </label>
          </div>
          <div class="col-md-6">
            <label class="form-label w-100">Public HTTPS destination
              <input class="form-control" type="url" name="url" required pattern="https://.+" />
            </label>
          </div>
          <div class="col-md-3 mb-2"><button type="submit" class="btn btn-primary">Add target</button></div>
          <div class="col-12" data-permissions=""></div>
        </form>
        <p role="status" class="small mt-3 mb-1" data-message=""></p>
        <pre class="text-wrap text-break" data-output=""></pre>
      </section>
    </details>
  );
}

export const webhookScript = `
(() => {
  const panel = root.querySelector("[data-bp-webhooks]");
  if (!panel || panel.__bpBound) return;
  panel.__bpBound = true;
  const {tenant, app, api} = panel.dataset;
  const list = panel.querySelector("[data-list]");
  const controls = panel.querySelector("[data-controls]");
  const message = panel.querySelector("[data-message]");
  const output = panel.querySelector("[data-output]");
  const form = panel.querySelector("form");
  const permissions = panel.querySelector("[data-permissions]");
  const event = form.elements.namedItem("event");
  const operation = async (fn) => {
    output.textContent = "";
    message.textContent = "";
    try { await fn(); } catch (error) { message.textContent = error.message || "Webhook request failed"; }
  };
  const registry = async (path, method = "GET", data) => {
    const response = await window.BetterPortalAuth.fetch(api + "/webhooks/" + path, {
      method, redirect: "error", cache: "no-store",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data)
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || "Webhook request failed");
    return body;
  };
  const button = (parent, title, action) => {
    const btn = document.createElement("button");
    btn.className = "btn btn-sm btn-outline-secondary";
    btn.type = "button";
    btn.textContent = title;
    btn.onclick = () => operation(async () => {
      btn.disabled = true;
      try { await action(); } finally { btn.disabled = false; }
    });
    parent.append(btn);
  };
  const details = async (item, path) => {
    const test = path === "test";
    const grant = await registry("targets/" + encodeURIComponent(item.id) + "/ticket", "POST",
      { action: test ? "webhook.test" : "webhook.read" });
    const query = new URLSearchParams({ tenantId: tenant, serviceId: item.serviceId });
    if (item.appId) query.set("appId", item.appId);
    const url = new URL(grant.origin);
    if (url.protocol !== "https:" && url.hostname !== "localhost") throw new Error("Publisher requires HTTPS");
    const result = await fetch(url.origin + "/.well-known/bp/webhooks/targets/" + encodeURIComponent(item.id) + "/" + path + "?" + query, {
      method: test ? "POST" : "GET", credentials: "omit", cache: "no-store", redirect: "error",
      headers: { "X-BP-Webhook-Ticket": grant.ticket, Accept: "application/json" }
    });
    if (!result.ok) throw new Error("Publisher returned HTTP " + result.status);
    output.textContent = JSON.stringify(await result.json(), null, 2);
  };
  const load = async () => {
    const settings = (await registry("settings")).find(entry => entry.id === tenant);
    if (!settings) throw new Error("Tenant unavailable");
    const current = settings.apps.find(entry => entry.id === app);
    const scope = "tenantId=" + encodeURIComponent(tenant);
    const [targets, tenantEvents, appEvents] = await Promise.all([
      registry("targets?" + scope), registry("events?" + scope),
      current ? registry("events?" + scope + "&appId=" + encodeURIComponent(app)) : []
    ]);
    controls.replaceChildren();
    const toggle = (label, enabled, appId) => button(controls,
      (enabled ? "Disable " : "Enable ") + label, async () => {
        if (enabled && !confirm("Disable affected registrations? They must each be re-enabled manually.")) return;
        await registry("settings", "PATCH", { tenantId: tenant, appId, enabled: !enabled });
        await load();
      });
    toggle("tenant webhooks", settings.enabled);
    if (current) toggle("user webhooks for " + current.title, current.enabled, app);
    button(controls, "Refresh", load);
    list.replaceChildren();
    for (const item of targets.filter(target => !target.appId || target.appId === app)) {
      const row = document.createElement("div");
      row.className = "d-flex gap-2 align-items-center flex-wrap border-bottom py-2";
      const label = document.createElement("span");
      label.className = "me-auto text-break";
      const source = (item.appId ? appEvents : tenantEvents).find(service => service.serviceId === item.serviceId);
      label.textContent = [item.ownerId || (item.appId ? "App" : "Tenant"), source?.title || item.serviceId,
        item.eventId, new URL(item.url).host, item.enabled ? "Enabled" : item.disabledReason || "Disabled",
        (item.permissions || []).join(", ")].filter(Boolean).join(" · ");
      row.append(label);
      button(row, "Status", () => details(item, "status"));
      button(row, "History", () => details(item, "deliveries"));
      if (item.enabled) button(row, "Test", () => details(item, "test"));
      const path = "targets/" + encodeURIComponent(item.id);
      if (item.enabled || (settings.enabled && !item.ownerId)) {
        button(row, item.enabled ? "Disable" : "Enable", async () => {
          await registry(path, "PATCH", { enabled: !item.enabled });
          await load();
        });
      }
      button(row, "Delete", async () => {
        if (!confirm("Delete this webhook target?")) return;
        await registry(path, "DELETE");
        await load();
      });
      list.append(row);
    }
    if (!list.childElementCount) list.textContent = "No registrations for this tenant or selected app.";
    const choices = [];
    const add = (services, scope, appId) => {
      for (const service of services) for (const hook of service.webhooks) {
        choices.push({ service, hook, scope, appId });
      }
    };
    add(tenantEvents, "Tenant");
    if (current) add(appEvents, current.title, app);
    event.replaceChildren();
    choices.forEach(({service, hook, scope}, i) => event.add(new Option(scope + " · " + service.title + " · " + hook.title, String(i))));
    form.hidden = !settings.enabled || choices.length === 0;
    event.onchange = () => {
      permissions.replaceChildren();
      if (form.hidden) return;
      const {service, hook} = choices[event.selectedIndex];
      permissions.textContent = "Optional data permissions ";
      for (const grant of service.permissions) {
        const label = document.createElement("label");
        label.className = "me-3";
        const box = document.createElement("input");
        box.type = "checkbox"; box.value = grant.id;
        box.disabled = box.checked = (hook.permissions || []).includes(grant.id);
        label.append(box, " " + grant.title);
        permissions.append(label);
      }
    };
    event.onchange();
    form.onsubmit = e => {
      e.preventDefault();
      operation(async () => {
        const {service, hook, appId} = choices[event.selectedIndex];
        const created = await registry("targets", "POST", {
          tenantId: tenant, appId, serviceId: service.serviceId, eventId: hook.id, url: form.elements.namedItem("url").value,
          permissions: [...permissions.querySelectorAll("input:checked")].map(box => box.value)
        });
        form.reset();
        message.textContent = "Store the signing secret now. It is shown only once.";
        output.textContent = created.secret;
        await load();
      });
    };
  };
  panel.addEventListener("toggle", () => {
    if (panel.open) operation(load);
    else output.textContent = "";
  });
})();`;
