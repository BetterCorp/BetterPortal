import type { ApiAuthRequirement } from "@betterportal/framework";

export const operationId = "admin.preview-connections.view";
export const title = "View preview service connections";
export const description = "Manage explicitly approved service connections within a selected preview deployment.";
export const auth: ApiAuthRequirement = {
  required: true,
  permissions: [
    { serviceId: "org.betterportal.config-manager", viewId: "preview-environments.index", permissions: ["read"] },
    { serviceId: "org.betterportal.config-manager", viewId: "services.index", permissions: ["read"] }
  ]
};
export const dependencies = [
  { operationId: "admin.preview-connections.approve", method: "POST" },
  { operationId: "admin.preview-connections.revoke", method: "DELETE" }
] as const;
export { cacheHints, ResponseSchema, QuerySchema } from "../../previewConnections.js";
export { handleGet as default } from "../../previewConnections.js";
