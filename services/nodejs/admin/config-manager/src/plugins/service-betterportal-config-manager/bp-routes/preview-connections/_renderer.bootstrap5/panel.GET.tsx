/* @jsxImportSource @betterportal/framework */
import type { HtmlRenderable, ViewRenderContext, HttpMethod } from "@betterportal/framework";
import type { ResponseData } from "../../../previewConnections.js";
import { renderServiceConnections } from "../../../serviceConnections.js";

export function render(data: ResponseData, ctx: ViewRenderContext): HtmlRenderable {
  const selected = data.connections;
  if (!selected) return <div class="alert alert-warning" role="alert">{data.error ?? "Preview deployment was not found."}</div>;
  const destination = (method: HttpMethod, query: Record<string, string> = {}): string | undefined => {
    const target = ctx.route({ path: "/preview-connections", method, query })?.absoluteViewPath;
    return target ?? undefined;
  };
  return <section data-bp-preview-deployment={selected.deploymentId}>
    <h4 class="h6">{selected.name}</h4>
    <p class="small text-break">{selected.hostname}</p>
    <p class="text-secondary small">Compatible connections within this deployment are approved automatically during provisioning and manifest sync. Ambiguous or revoked connections require explicit approval.</p>
    {data.notice ? <div class="alert alert-success" role="status">{data.notice}</div> : null}
    {data.error ? <div class="alert alert-danger" role="alert">{data.error}</div> : null}
    {renderServiceConnections(selected.connections, selected.appId, "", {
      approve: () => data.actions?.approve ? destination("POST") : undefined,
      revoke: bindingId => data.actions?.revoke ? destination("DELETE", { deploymentId: selected.deploymentId, bindingId }) : undefined,
      values: { deploymentId: selected.deploymentId },
      target: "#bp-preview-connections-body", swap: "innerHTML"
    })}
  </section>;
}
