/* @jsxImportSource @betterportal/framework */
import { js } from "jsx-htmx";
import type { HtmlRenderable, HttpMethod, ViewRenderContext } from "@betterportal/framework";
import type { ResponseData } from "../../../tenantManagement.js";

function tenantsScript(): HtmlRenderable {
  return js(`(() => {
    const filterTenantScopedOptions = (form, tenantId) => {
      form.querySelectorAll("select[data-bp-tenant-scoped]").forEach((select) => {
        select.querySelectorAll("option[data-bp-tenant-id]").forEach((option) => {
          option.hidden = option.getAttribute("data-bp-tenant-id") !== tenantId;
        });
      });
    };

    const syncRoleAuthority = (form, preferred) => {
      const authSelect = form.querySelector("[name=authServiceId]");
      const authoritySelect = form.querySelector("[name=roleAuthority]");
      const field = form.querySelector("[data-bp-role-authority-field]");
      if (!authSelect || !authoritySelect || !field) return;
      const supported = (authSelect.selectedOptions[0]?.dataset.bpRoleAuthorities || "betterportal").split(",").filter(Boolean);
      const fallback = supported.includes("provider") ? "provider" : (supported[0] || "betterportal");
      authoritySelect.value = preferred && supported.includes(preferred) ? preferred : fallback;
      field.hidden = !authSelect.value || supported.length < 2;
    };

    const syncRedirectView = (form, prefix, preferred = "") => {
      const serviceSelect = form.querySelector("[name=" + prefix + "ServiceId]");
      const viewSelect = form.querySelector("[name=" + prefix + "ViewId]");
      if (!serviceSelect || !viewSelect) return;
      viewSelect.replaceChildren(new Option("Use app default", ""));
      (form.bpPageViews || [])
        .filter((view) => view.serviceId === serviceSelect.value)
        .forEach((view) => viewSelect.add(new Option(view.title + " · " + view.path + " · " + view.viewId, view.viewId)));
      if (preferred && ![...viewSelect.options].some((option) => option.value === preferred)) {
        const unavailable = new Option(preferred + " — unavailable", preferred, true, true);
        unavailable.disabled = true;
        viewSelect.add(unavailable);
      }
      viewSelect.value = preferred;
      viewSelect.disabled = !serviceSelect.value;
    };

    const loadAuthRedirects = (form, data) => {
      form.bpPageViews = data.pageViews || [];
      form.querySelector("[data-bp-auth-redirects]").hidden = !data.authServiceId;
      ["afterLogin", "afterLogout"].forEach((prefix) => {
        const serviceSelect = form.querySelector("[name=" + prefix + "ServiceId]");
        if (!serviceSelect) return;
        serviceSelect.replaceChildren(new Option("Use app default", ""));
        [...new Map(form.bpPageViews.map((view) => [view.serviceId, view.serviceTitle])).entries()]
          .forEach(([serviceId, title]) => serviceSelect.add(new Option(title + " · " + serviceId, serviceId)));
        const target = data.authRedirects?.[prefix];
        if (target?.serviceId && ![...serviceSelect.options].some((option) => option.value === target.serviceId)) {
          const unavailable = new Option(target.serviceId + " — unavailable", target.serviceId, true, true);
          unavailable.disabled = true;
          serviceSelect.add(unavailable);
        }
        serviceSelect.value = target?.serviceId || "";
        syncRedirectView(form, prefix, target?.viewId || "");
      });
    };

    document.querySelectorAll("form").forEach((form) => {
      form.querySelector("[name=authServiceId]")?.addEventListener("change", (event) => {
        syncRoleAuthority(form);
        const redirects = form.querySelector("[data-bp-auth-redirects]");
        if (redirects) redirects.hidden = !event.currentTarget.value;
      });
      ["afterLogin", "afterLogout"].forEach((prefix) => {
        form.querySelector("[name=" + prefix + "ServiceId]")?.addEventListener("change", () => syncRedirectView(form, prefix));
      });
    });

    const addAppForm = document.getElementById("bp-add-app-form");
    const addTenantSelect = addAppForm?.querySelector("[name=tenantId]");
    addTenantSelect?.addEventListener("change", () => {
      filterTenantScopedOptions(addAppForm, addTenantSelect.value);
    });

    document.querySelectorAll("[data-bp-edit-tenant]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const data = JSON.parse(btn.dataset.bpEditTenant);
        const form = document.getElementById("bp-edit-tenant-form");
        if (!form) return;
        form.querySelector("[name=tenantId]").value = data.id;
        form.querySelector("[name=title]").value = data.title;
        form.querySelector("[name=slug]").value = data.slug;
        form.querySelector("input[type=checkbox][name=active]").checked = data.active;
        form.querySelector("[name=defaultRoleEnabled]").value = String(data.defaultRoleEnabled);
        if (window.htmx) window.htmx.process(form);
      });
    });

    document.querySelectorAll("[data-bp-edit-app]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const data = JSON.parse(btn.dataset.bpEditApp);
        const form = document.getElementById("bp-edit-app-form");
        if (!form) return;
        form.querySelector("[name=appId]").value = data.id;
        form.querySelector("[name=title]").value = data.title;
        form.querySelector("[name=slug]").value = data.slug;
        form.querySelector("[name=hostnames]").value = data.hostnames.join(", ");
        form.querySelector("[name=defaultRoleEnabled]").value = String(data.defaultRoleEnabled ?? "inherit");
        filterTenantScopedOptions(form, data.tenantId);
        const shellSelect = form.querySelector("[name=shellServiceId]");
        shellSelect.value = data.shellServiceId || "";
        const authSelect = form.querySelector("[name=authServiceId]");
        authSelect.value = data.authServiceId || "";
        form.querySelector("[name=seoVisibility]").value = data.seo?.visibility || "auto";
        form.querySelector("[name=seoServiceFailure]").value = data.seo?.serviceFailure || "omit-service";
        form.querySelector("[name=seoServiceCache]").value = data.seo?.serviceCache || "24h";
        form.querySelector("[name=seoCanonicalOrigin]").value = data.seo?.canonicalOrigin || "";
        syncRoleAuthority(form, data.roleAuthority);
        loadAuthRedirects(form, data);
        if (window.htmx) window.htmx.process(form);
      });
    });
  })()`);
}

function defaultRoleField(id: string, inherit = false): HtmlRenderable {
  return (
    <div class="mb-3">
      <label class="form-label" for={id}>Automatic default role</label>
      <select class="form-select" id={id} name="defaultRoleEnabled" aria-describedby={`${id}-help`}>
        {inherit ? <option value="inherit">Use tenant setting</option> : null}
        <option value="true">Enabled</option>
        <option value="false">Disabled</option>
      </select>
      <div class="form-text" id={`${id}-help`}>When enabled, signed-in users receive the default role alongside their assigned roles.</div>
    </div>
  );
}

function seoFields(): HtmlRenderable {
  return (
    <fieldset class="border rounded p-3 mb-3">
      <legend class="float-none w-auto px-2 fs-6">Robots &amp; sitemap</legend>
      <div class="mb-3">
        <label class="form-label">Visibility</label>
        <select class="form-select" name="seoVisibility">
          <option value="auto" selected>Auto</option>
          <option value="public">Public</option>
          <option value="private">Private</option>
        </select>
        <div class="form-text">Auto publishes only synced, anonymous GET page routes. Unknown or authenticated routes remain private.</div>
      </div>
      <div class="mb-3">
        <label class="form-label">Service failure policy</label>
        <select class="form-select" name="seoServiceFailure">
          <option value="omit-service" selected>Omit unavailable service</option>
          <option value="known-routes">Keep known static routes</option>
          <option value="error">Return 503</option>
        </select>
      </div>
      <div class="mb-3">
        <label class="form-label">Service SEO cache</label>
        <select class="form-select" name="seoServiceCache">
          <option value="none">No success cache</option>
          <option value="1h">1 hour</option>
          <option value="24h" selected>24 hours</option>
          <option value="7d">7 days</option>
        </select>
        <div class="form-text">Failed probes are cached for five minutes. Success data is not served stale after a failed refresh.</div>
      </div>
      <div>
        <label class="form-label">Canonical origin (optional)</label>
        <input
          type="url"
          class="form-control font-monospace"
          name="seoCanonicalOrigin"
          placeholder="https://example.com"
          pattern="https?://[^/]+/?"
        />
        <div class="form-text">Defaults to the configured hostname matched by the request.</div>
      </div>
    </fieldset>
  );
}

export function render(data: ResponseData, ctx: ViewRenderContext): HtmlRenderable {
  const destination = (method: HttpMethod, query: Record<string, string> = {}): string => {
    const target = ctx.route({ path: "/tenants", method, query })?.absoluteViewPath;
    if (!target) throw new Error("Tenant action route is unavailable");
    return target;
  };

  return (
    <div class="container-fluid px-0">
      <h2 class="mb-4">{data.title}</h2>

      {/* -- Tenants -- */}
      <div class="d-flex justify-content-between align-items-center mb-3">
        <h4 class="mb-0">Tenants</h4>
        <button class="btn btn-sm btn-primary" data-bs-toggle="offcanvas" data-bs-target="#bp-add-tenant-panel">+ Add Tenant</button>
      </div>

      {data.tenants.length === 0 ? (
        <div class="alert alert-secondary mb-4">No tenants configured</div>
      ) : (
        <div class="table-responsive mb-4">
          <table class="table table-sm table-hover align-middle">
            <thead><tr><th>ID</th><th>Slug</th><th>Title</th><th>Services</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {data.tenants.map((t) => (
                <tr>
                  <td class="fw-semibold font-monospace small">{t.id}</td>
                  <td>{t.slug}</td>
                  <td>{t.title}</td>
                  <td><span class="badge text-bg-secondary">{t.serviceCount}</span></td>
                  <td><span class={`badge ${t.active ? "text-bg-success" : "text-bg-secondary"}`}>{t.active ? "active" : "inactive"}</span></td>
                  <td>
                    <div class="btn-group btn-group-sm">
                      <button
                        class="btn btn-outline-primary"
                        data-bs-toggle="offcanvas"
                        data-bs-target="#bp-edit-tenant-panel"
                        data-bp-edit-tenant={JSON.stringify(t)}
                      >Edit</button>
                      <button
                        class="btn btn-outline-danger"
                        hx-delete={destination("DELETE", { entity: "tenant", id: t.id })}
                        hx-confirm={`Delete tenant ${t.id} and all its apps?`}
                        hx-target="#bp-main"
                        hx-swap="innerHTML"
                      >x</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* -- Apps -- */}
      <div class="d-flex justify-content-between align-items-center mb-3">
        <h4 class="mb-0">Apps</h4>
        <button class="btn btn-sm btn-primary" data-bs-toggle="offcanvas" data-bs-target="#bp-add-app-panel">+ Add App</button>
      </div>

      {data.apps.length === 0 ? (
        <div class="alert alert-secondary">No apps configured</div>
      ) : (
        <div class="row g-3 mb-4">
          {data.apps.map((app) => (
            <div class="col-12 col-lg-6">
              <div class="card border-0 shadow-sm h-100">
                <div class="card-body">
                  <div class="d-flex justify-content-between align-items-start mb-2">
                    <div>
                      <h5 class="mb-0">{app.title}</h5>
                      <div class="small text-secondary font-monospace">{app.id}</div>
                    </div>
                    <div class="d-flex gap-1">
                      <span class="badge text-bg-secondary">{app.shellServiceId ? "shell" : "no shell"}</span>
                      <span class="badge text-bg-secondary">{app.authServiceId ? "auth" : "no auth"}</span>
                    </div>
                  </div>
                  <div class="small mb-1"><strong>Tenant:</strong> {app.tenantId}</div>
                  <div class="small mb-1"><strong>Hostnames:</strong> {app.hostnames.join(", ")}</div>
                  <div class="small mb-1"><strong>Shell:</strong> <span class="font-monospace">{app.shellServiceId ?? "not selected"}</span></div>
                  {app.shellService && app.shellRenderer ? (
                    <div class="small mb-1"><strong>Contract:</strong> {app.shellService} · <span class="font-monospace">{app.shellRenderer}</span></div>
                  ) : app.shellServiceId ? (
                    <div class="small text-warning mb-1">Shell manifest unavailable</div>
                  ) : null}
                  <div class="small mb-1"><strong>Auth:</strong> <span class="font-monospace">{app.authServiceId ?? "not selected"}</span></div>
                  <div class="small mb-2"><strong>Routes:</strong> {app.routeCount}</div>
                  <div class="small mb-2"><strong>SEO:</strong> {app.seo.visibility} · {app.seo.serviceFailure} · {app.seo.serviceCache}</div>
                  <div class="btn-group btn-group-sm">
                    <button
                      class="btn btn-outline-primary"
                      data-bs-toggle="offcanvas"
                      data-bs-target="#bp-edit-app-panel"
                      data-bp-edit-app={JSON.stringify(app)}
                    >Edit</button>
                    {app.shellSetup === "embedded" ? (
                      <button type="button" class="btn btn-outline-primary"
                        data-bs-toggle="offcanvas" data-bs-target={`#bp-setup-${app.id}`} aria-controls={`bp-setup-${app.id}`}
                        hx-get={ctx.route({ path: "/tenants", method: "GET", component: "setup", query: { setupAppId: app.id } })?.absoluteViewPath}
                        hx-target={`#bp-setup-body-${app.id}`} hx-swap="innerHTML" hx-push-url="false">Setup wizard</button>
                    ) : null}
                    <button
                      class="btn btn-outline-danger"
                      hx-delete={destination("DELETE", { entity: "app", id: app.id })}
                      hx-confirm={`Delete app ${app.id}?`}
                      hx-target="#bp-main"
                      hx-swap="innerHTML"
                    >Delete</button>
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {data.apps.filter(app => app.shellSetup === "embedded").map(app => (
        <aside class="offcanvas offcanvas-end w-100" style="max-width: 34rem" tabindex={-1}
          id={`bp-setup-${app.id}`} aria-labelledby={`bp-setup-title-${app.id}`}>
          <div class="offcanvas-header">
            <h3 class="offcanvas-title h5" id={`bp-setup-title-${app.id}`}>Setup wizard · {app.title}</h3>
            <button type="button" class="btn-close" data-bs-dismiss="offcanvas" aria-label="Close setup"></button>
          </div>
          <div class="offcanvas-body" id={`bp-setup-body-${app.id}`}><p role="status">Loading setup…</p></div>
        </aside>
      ))}

      {/* -- Add Tenant -- */}
      <div class="offcanvas offcanvas-end" tabindex={-1} id="bp-add-tenant-panel">
        <div class="offcanvas-header">
          <h5 class="offcanvas-title">Add Tenant</h5>
          <button type="button" class="btn-close" data-bs-dismiss="offcanvas"></button>
        </div>
        <div class="offcanvas-body">
          <form id="bp-add-tenant-form" hx-post={destination("POST")} hx-target="#bp-main" hx-swap="innerHTML">
            <input type="hidden" name="entity" value="tenant" />
            <div class="mb-3">
              <label class="form-label">Tenant Name</label>
              <input type="text" class="form-control" name="title" placeholder="My Organization" required />
              <div class="form-text">ID is generated automatically.</div>
            </div>
            {defaultRoleField("bp-add-tenant-default-role")}
            <div class="alert alert-danger d-none" id="bp-tenant-error"></div>
            <button type="submit" class="btn btn-primary w-100">Create Tenant</button>
          </form>
        </div>
      </div>

      {/* -- Edit Tenant -- */}
      <div class="offcanvas offcanvas-end" tabindex={-1} id="bp-edit-tenant-panel">
        <div class="offcanvas-header">
          <h5 class="offcanvas-title">Edit Tenant</h5>
          <button type="button" class="btn-close" data-bs-dismiss="offcanvas"></button>
        </div>
        <div class="offcanvas-body">
          <form id="bp-edit-tenant-form" hx-put={destination("PUT")} hx-target="#bp-main" hx-swap="innerHTML">
            <input type="hidden" name="entity" value="tenant" />
            <input type="hidden" name="tenantId" />
            <div class="mb-3">
              <label class="form-label">Title</label>
              <input type="text" class="form-control" name="title" required />
            </div>
            <div class="mb-3">
              <label class="form-label">Slug</label>
              <input type="text" class="form-control font-monospace" name="slug" required />
            </div>
            <div class="form-check form-switch mb-3">
              <input type="hidden" name="active" value="false" />
              <input class="form-check-input" type="checkbox" name="active" value="true" id="bp-tenant-active" />
              <label class="form-check-label" for="bp-tenant-active">Active</label>
            </div>
            {defaultRoleField("bp-edit-tenant-default-role")}
            <div class="alert alert-danger d-none" id="bp-edit-tenant-error"></div>
            <button type="submit" class="btn btn-primary w-100">Save</button>
          </form>
        </div>
      </div>

      {/* -- Add App -- */}
      <div class="offcanvas offcanvas-end" tabindex={-1} id="bp-add-app-panel">
        <div class="offcanvas-header">
          <h5 class="offcanvas-title">Add App</h5>
          <button type="button" class="btn-close" data-bs-dismiss="offcanvas"></button>
        </div>
        <div class="offcanvas-body">
          <form id="bp-add-app-form" hx-post={destination("POST")} hx-target="#bp-main" hx-swap="innerHTML">
            <input type="hidden" name="entity" value="app" />
            <div class="mb-3">
              <label class="form-label">Tenant</label>
              <select class="form-select" name="tenantId" required>
                <option value="">Select tenant...</option>
                {data.tenants.map((t) => (<option value={t.id}>{t.title}</option>))}
              </select>
            </div>
            <div class="mb-3">
              <label class="form-label">App Name</label>
              <input type="text" class="form-control" name="title" placeholder="Web App" required />
            </div>
            <div class="mb-3">
              <label class="form-label">Hostname</label>
              <input type="text" class="form-control" name="hostname" placeholder="localhost:3100" required />
            </div>
            <div class="mb-3">
              <label class="form-label">Shell service</label>
              <select class="form-select" name="shellServiceId" data-bp-tenant-scoped="">
                <option value="">No shell selected</option>
                {data.shellServices.map((service) => (
                  <option value={service.id} data-bp-tenant-id={service.tenantId}>{service.title} · {service.service} · {service.renderer}</option>
                ))}
              </select>
            </div>
            <div class="mb-3">
              <label class="form-label">Auth provider</label>
              <select class="form-select" name="authServiceId" data-bp-tenant-scoped="">
                <option value="">No auth provider</option>
                {data.authServices.map((service) => (
                  <option
                    value={service.id}
                    data-bp-tenant-id={service.tenantId}
                    data-bp-role-authorities={service.roleAuthorities.join(",")}
                  >{service.title}</option>
                ))}
              </select>
            </div>
            <div class="mb-3" data-bp-role-authority-field="" hidden>
              <label class="form-label">Role management</label>
              <select class="form-select" name="roleAuthority">
                <option value="provider">Auth provider</option>
                <option value="betterportal">BetterPortal</option>
              </select>
            </div>
            {defaultRoleField("bp-add-app-default-role", true)}
            {seoFields()}
            <div class="alert alert-danger d-none" id="bp-app-error"></div>
            <button type="submit" class="btn btn-primary w-100">Create App</button>
          </form>
        </div>
      </div>

      {/* -- Edit App -- */}
      <div class="offcanvas offcanvas-end" tabindex={-1} id="bp-edit-app-panel">
        <div class="offcanvas-header">
          <h5 class="offcanvas-title">Edit App</h5>
          <button type="button" class="btn-close" data-bs-dismiss="offcanvas"></button>
        </div>
        <div class="offcanvas-body">
          <form id="bp-edit-app-form" hx-put={destination("PUT")} hx-target="#bp-main" hx-swap="innerHTML">
            <input type="hidden" name="entity" value="app" />
            <input type="hidden" name="appId" />
            <div class="mb-3">
              <label class="form-label">Title</label>
              <input type="text" class="form-control" name="title" required />
            </div>
            <div class="mb-3">
              <label class="form-label">Slug</label>
              <input type="text" class="form-control font-monospace" name="slug" required />
            </div>
            <div class="mb-3">
              <label class="form-label">Hostnames (comma-separated)</label>
              <input type="text" class="form-control" name="hostnames" placeholder="localhost:3100, example.com" required />
            </div>
            <div class="mb-3">
              <label class="form-label">Shell service</label>
              <select class="form-select" name="shellServiceId" data-bp-tenant-scoped="">
                <option value="">No shell selected</option>
                {data.shellServices.map((service) => (
                  <option value={service.id} data-bp-tenant-id={service.tenantId}>{service.title} · {service.service} · {service.renderer}</option>
                ))}
              </select>
              <div class="form-text">Only services with a synced shell manifest are available.</div>
            </div>
            <div class="mb-3">
              <label class="form-label">Auth provider</label>
              <select class="form-select" name="authServiceId" data-bp-tenant-scoped="">
                <option value="">No auth provider</option>
                {data.authServices.map((service) => (
                  <option
                    value={service.id}
                    data-bp-tenant-id={service.tenantId}
                    data-bp-role-authorities={service.roleAuthorities.join(",")}
                  >{service.title}</option>
                ))}
              </select>
              <div class="form-text">Only auth-capable services registered for this app's tenant should be selected.</div>
            </div>
            <div class="mb-3" data-bp-role-authority-field="" hidden>
              <label class="form-label">Role management</label>
              <select class="form-select" name="roleAuthority">
                <option value="provider">Auth provider</option>
                <option value="betterportal">BetterPortal</option>
              </select>
            </div>
            <fieldset class="border rounded p-3 mb-3" data-bp-auth-redirects="" hidden>
              <legend class="float-none w-auto px-2 fs-6">Auth navigation</legend>
              <div class="mb-3">
                <label class="form-label">After sign-in service</label>
                <select class="form-select" name="afterLoginServiceId">
                  <option value="">Use app default</option>
                </select>
              </div>
              <div class="mb-3">
                <label class="form-label">After sign-in view</label>
                <select class="form-select" name="afterLoginViewId" disabled>
                  <option value="">Use app default</option>
                </select>
              </div>
              <div class="mb-3">
                <label class="form-label">After sign-out service</label>
                <select class="form-select" name="afterLogoutServiceId">
                  <option value="">Use app default</option>
                </select>
              </div>
              <div>
                <label class="form-label">After sign-out view</label>
                <select class="form-select" name="afterLogoutViewId" disabled>
                  <option value="">Use app default</option>
                </select>
              </div>
              <div class="form-text mt-2">Blank uses the app's default route. Only enabled GET page views with one unique path are selectable; stale targets remain visible for repair.</div>
            </fieldset>
            {defaultRoleField("bp-edit-app-default-role", true)}
            {seoFields()}
            <div class="alert alert-danger d-none" id="bp-edit-app-error"></div>
            <button type="submit" class="btn btn-primary w-100">Save</button>
          </form>
        </div>
      </div>

      <script>{tenantsScript()}</script>
    </div>
  );
}
