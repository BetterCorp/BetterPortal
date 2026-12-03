import type { ApiAuthRequirement } from "@betterportal/framework";

export const operationId = "admin.preview-connections.revoke";
export const title = "Revoke preview service connections";
export const description = "Manage explicitly approved service connections within a selected preview deployment.";
export const auth: ApiAuthRequirement = {
  required: true,
  permissions: [
    { serviceId: "org.betterportal.config-manager", viewId: "preview-environments.index", permissions: ["update"] },
    { serviceId: "org.betterportal.config-manager", viewId: "services.index", permissions: ["delete"] }
  ]
};
export { cacheHints, ResponseSchema, DeleteQuerySchema as QuerySchema } from "../../previewConnections.js";
export { handleDelete as default } from "../../previewConnections.js";
