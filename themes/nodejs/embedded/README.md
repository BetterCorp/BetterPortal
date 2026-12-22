# BetterPortal Embedded theme

Use this shell to place a BetterPortal page, component or fragment inside an existing website. It also serves a standalone document. Both use the `bootstrap5` renderer.

```html
<script defer src="https://portal.example.com/embed.js"></script>
<div data-bp-embed></div>
```

Open **Tenants & Apps → Setup wizard** in Config Manager for the installation URL and website checks. See [website setup and migration](https://github.com/BetterCorp/BetterPortal/blob/master/docs/building/embedded-website.md). Keep the loader on the Embedded service origin. The website hostname selects the app and the current path and query select the page.

By default the view follows the saved BetterPortal preference or the configured app and tenant mode. Set `data-bp-theme="host"` on the container to follow the nearest `data-bs-theme` or `data-theme` on the website. `light`, `dark` and `system` are also available. Appearance changes preserve form state.

Run the workspace build before the package tests so the production assets, default login and Hello View renderers are available. The private HTMX adapter pins its inputs. Review the transformations and rerun browser tests on every HTMX upgrade.
