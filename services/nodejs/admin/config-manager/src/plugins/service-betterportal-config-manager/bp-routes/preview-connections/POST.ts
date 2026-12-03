import type { ApiAuthRequirement } from "@betterportal/framework";

export const operationId = "admin.preview-connections.approve";
export const title = "Approve preview service connections";
export const description = "Manage explicitly approved service connections within a selected preview deployment.";
export const auth: ApiAuthRequirement = {
  required: true,
  permissions: [
    { serviceId: "org.betterportal.config-manager", viewId: "preview-environments.index", permissions: ["update"] },
    { serviceId: "org.betterportal.config-manager", viewId: "services.index", permissions: ["create"] }
  ]
};
export { cacheHints, ResponseSchema, RequestSchema } from "../../previewConnections.js";
export { handlePost as default } from "../../previewConnections.js";
