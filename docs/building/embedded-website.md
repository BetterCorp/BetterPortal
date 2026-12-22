# Add BetterPortal to a website

This guide covers the Embedded release with the `theme.setup.embedded.v1` capability. The original 11.2.1 package returns a document at `/embed.js`. Upgrade before using the snippet.

Put the same snippet in your website template wherever the BetterPortal page should appear. Your website keeps its header, footer and styles. BetterPortal uses the website hostname to select the app, then reads the current path and query string to choose what to display.

```html
<script defer src="https://portal.example.com/embed.js"></script>
<div data-bp-embed></div>
```

Replace the example script address with the one from your setup wizard. You need the script only once. There is no app ID or page path to maintain in the HTML.

## Set it up

1. Open **Config Manager → Tenants & Apps**. Register the website hostname on the app, select **Embedded** as its shell and save. Keep the website's DNS pointing at your existing site.
2. On the app card, click **Setup wizard**. A sidebar opens on the right. Check the website domain and service status. Follow the links to fix missing permissions, mounts or Embedded renderers.
3. Choose **Current page**. Copy the script into the website header and the container into the page template. If you have only a custom HTML block, paste both together. Use one current-page container per document.
4. Open **Verify setup**. Test a real website link, reload it and try Back and Forward. Verify every domain you serve, including the bare domain if applicable.

The wizard appears for supported shells after their manifest syncs. Bootstrap1 and Bootstrap2 use their regular configuration screens.

## Try it with Hello View

Mount the public Hello View at `/hello` in BetterPortal. Configure your website to serve the template containing the snippet at that address. Open `https://www.example.com/hello?name=Sam`. The greeting should include Sam. Change the name in the address bar and reload. The same template should show the new name.

| Website address | What the main embed loads |
| --- | --- |
| `/hello?name=Sam` | Hello View with the name Sam |
| `/invoices?status=open&page=2` | Page two of open invoices if the invoices view is mounted |
| `/invoices/42?tab=payments` | Invoice 42 with the payments tab selected if the detail view supports it |

If the website uses `/apply/` but the service is mounted at `/service-name/apply`, open **Route Designer** and mount the application view at `/apply`. The loader accepts the trailing slash. The service can keep its own internal address. No change to the website snippet is needed.

Use a template or rewrite rule for the website addresses that belong to BetterPortal. A direct visit to a detail page must return the website template, even before JavaScript runs. Leave unrelated website pages alone. If the path has no matching app page, the embed shows that the page is unavailable. At the website root, mount a page at `/` if you want content there.

The current page receives the **entire query string**. BetterPortal reserves `_c` and `_f` for component and fragment selection. If a service mount fixes a query value, that mapping takes precedence over conflicting website values for the same key. Other keys keep their order and encoding. Keep secrets and unrelated private data out of those URLs. The part after `#` stays in the browser.

For a CMS, put the script in the site header and the container in a custom HTML block or reusable template. Some editors strip scripts or preview content on another hostname. Test on a registered website hostname.

## Show just a component or fragment

Choose **Component** or **Fragment** in the wizard and select a published item. Copy the generated container. A component can show an invoice summary in an existing layout. A fragment can show a smaller piece such as the payment status. The names below are examples for a view that provides both.

```html
<div data-bp-embed data-bp-component="summary"></div>
<div data-bp-embed data-bp-fragment="payment.status"></div>
```

On an invoice detail page these follow the current invoice and query. Use either one by itself, several together, or place them alongside the main page. They can update independently without changing the address bar. Pick a named view in the wizard when the item belongs to a different view. The wizard supplies the reference and prompts for any required parameters.

## Choose the appearance

Leave **Appearance** at **BetterPortal default** to use the same mode preference as the Bootstrap shells. A saved BetterPortal selection for this website takes priority. Otherwise Embedded uses the app's Embedded mode, then the tenant's Embedded mode, then the app theme configuration. Clear an override to inherit the next setting. **System** is an explicit choice that tracks the visitor's operating system.

To choose a different policy for a particular site or container, use the wizard's **Appearance** menu. You can use different policies on the same page.

| Appearance | Container attribute | What controls the colors |
| --- | --- | --- |
| BetterPortal default | Omit the attribute | Saved preference and configured defaults |
| Follow website | `data-bp-theme="host"` | Nearest website theme setting |
| System (automatic) | `data-bp-theme="system"` | Operating system |
| Light | `data-bp-theme="light"` | Always light |
| Dark | `data-bp-theme="dark"` | Always dark |

If your website already switches between light and dark, choose **Follow website**. Set the attribute on the website's `<html>` element or on a section around the embed.

```html
<section data-bs-theme="dark">
  <div data-bp-embed data-bp-theme="host"></div>
</section>
```

Embedded starts at the container and walks up the page. At each level it checks `data-bs-theme`, then `data-theme`. It accepts `light`, `dark`, `system` and `auto` (an alias for System), skipping unrecognized names. Without a matching value it uses the BetterPortal default.

For a custom site switcher, set the container's attribute directly. This example forces dark mode, then restores the default.

```js
const view = document.querySelector("[data-bp-embed]")
view.dataset.bpTheme = "dark"
// When the visitor chooses the BetterPortal default again
delete view.dataset.bpTheme
```

Changes apply in place without reloading the view or resetting forms. Embedded leaves the website's own styles and stored preference untouched. If you supply a custom background or accent, check contrast in both modes.

## Navigation and layout

Use ordinary links within the main view. The website address follows the selected app page, so bookmarks, reload and browser Back and Forward work. Other website links keep their normal behavior. For an existing single-page router, choose **Website controls navigation** in the wizard and connect the router using the generated instructions. Call `window.BetterPortalEmbed.sync()` after the router commits a new URL.

Views grow with their content. Reserve enough space for the first screen to reduce page movement. Put any fallback link inside the container so it remains usable if the script fails.

```html
<div data-bp-embed class="portal">
  <a href="/contact">Contact us for assistance</a>
</div>
```

```css
.portal {
  min-block-size: 18rem;
  --bp-embed-accent: #1855a1;
  --bp-embed-radius: 0.5rem;
}
```

For fast startup, keep the script near the top of the document and use the wizard's optional head hints for the primary page. Add `data-bp-loading="lazy"` to secondary items far down the page. The main view starts immediately by default.

## Existing routers and dynamic pages

If your site already has a client router, select **Website controls navigation**. The generated container includes `data-bp-navigation="host"`. Claim the navigation event in your website code and call `sync()` when the router finishes. Without a handler the browser follows the link normally. For example, adapt this to your router's API.

```js
const primary = document.querySelector('[data-bp-navigation="host"]')
primary.addEventListener("bp:embed-navigate", event => {
  event.preventDefault()
  router.navigate(event.detail.path, { replace: event.detail.replace })
})
router.afterEach(() => window.BetterPortalEmbed.sync())
```

Adding a container starts it automatically. Removing it releases the view. Code that keeps a container in the document can call `BetterPortalEmbed.unmount(element)`, then `mount(element)` to resume. Call `refresh(element)` to read the current view again. Listen on the container for `bp:embed-ready`, `bp:embed-error` and `bp:embed-unmount`. Keep navigation details out of analytics because they include the query string.

## Service compatibility

The service supplies `_renderer.bootstrap5` views. The Embedded shell supplies light and dark Bootstrap CSS and uses a private HTMX runtime for each shadow root. Use Bootstrap cards, buttons, forms and tables directly. Website styles stay outside the view. You can also set `--bp-embed-font` and `--bp-embed-background` on the container.

Use ordinary in-app links, forms, BPRoute states, HTMX targets inside the view and scoped SSE updates. Use the same target IDs in different containers if needed. Inline scripts, event-handler attributes, global HTMX extensions, JavaScript expressions and document-level Bootstrap plugins are unavailable in inline views. A workflow requiring a document-level modal, provider-specific login scripts, or a full-page identity redirect needs a separately tested top-level flow. Test the actual auth provider before enabling private views. The supplied browser fixture exercises the default password form with simulated auth responses.

## Deployment and migration

- Install the new Embedded package and update Config Manager. Refresh the installed manifest and wait for the service configuration to sync. Verify `shell.service` is `embedded` and `shell.renderer` is `bootstrap5`. For services that only have `_renderer.embedded`, supply equivalent Bootstrap 5 renderers for pages, actions, components, fragments and error states before migrating. A missing renderer can produce HTTP 406.
- Route the script, assets and discovery endpoint directly to the Embedded deployment. Keep HTML fallback rewrites off these endpoints. Serve versioned JavaScript and CSS with compression. Preserve the active assets during upgrades and revalidate the short-lived loader when changing deployments.
- Use HTTPS and register the exact website origin. Different apps on the same hostname with different ports are ambiguous. Give them different hostnames. A CORS request to the theme carries the website Origin even if the website uses `no-referrer`. A request without both Origin and Referer fails closed.
- The website must serve the template at each mounted address. For example, on a static site hosted by nginx, use a location scoped to the invoice pages such as `location /invoices/ { try_files $uri /portal.html; }` and serve the index page at `/invoices` as well. Keep API routes and static assets outside this fallback.
- Allow the theme origin in `script-src`, `style-src` and `connect-src`. Add the necessary content and auth service origins to `connect-src`. Keep existing restrictions for unrelated origins. Check your views' image, font and media requirements. The script runs with website privileges. Use only a trusted deployment and trusted services.
- For authenticated HTML, require `Cache-Control: private, no-store`. Configure intermediaries to respect `Vary: Origin, Accept, Authorization`. Never share a personalized response between visitors. The browser does not need third-party cookies.
- For local verification, use a real HTTP loopback origin registered on the app. Avoid file URLs. Test two users and an anonymous visitor separately. Check a hard reload, form validation, provider return, sign-out, tab restoration, narrow screens and keyboard navigation.

## Troubleshooting

| Symptom | First check |
| --- | --- |
| No setup button | Confirm the saved shell advertises setup support, its manifest is synced and you have app access. |
| The fallback stays visible | Check that the CMS kept the script, the script returns JavaScript, and website policy allows it. |
| A direct link returns the website's 404 | Serve the website template at that URL. Check your CMS or rewrite rules. |
| The embed shows an unavailable page | Match the current pathname to an enabled app GET page and check renderer and viewer access. |
| A component is missing | Check the selected view, published name, required parameters and permissions in the wizard. |
| Setup fails on one domain | Compare scheme, hostname and port with the registered app. Check cross-origin requests and configuration sync. |
| Sign-in repeats | Check the provider, callback URL, allowed website origin, storage availability and login renderer. |

Use trusted services on pages that contain private views. Scripts on the website share its browser environment. Review third-party scripts on those pages. For a strict Content Security Policy, use the app's generated list of script, connection, style and media origins. Include only what the selected views and provider require.
