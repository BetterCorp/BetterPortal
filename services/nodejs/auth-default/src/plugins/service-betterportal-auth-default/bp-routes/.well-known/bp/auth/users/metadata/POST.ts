import {
  authUserContract, readAuthUser, UserRequestSchema, UserMetadataSchema, type ApiAuthRequirement
} from "@betterportal/framework";
import { createHandler } from "../../../../../../.bp-generated/route-runtime.js";

export { title, description } from "./index.js";
export const operationId = "auth.users.metadata";
export const auth: ApiAuthRequirement = { required: true, callers: ["service"],
  permissions: [{ serviceId: "org.betterportal.auth.default", viewId: operationId, permissions: ["create"] }] };
export const apiContracts = [authUserContract("metadata")];
export const RequestSchema = UserRequestSchema;
export const ResponseSchema = UserMetadataSchema;
export default createHandler({ request: RequestSchema, response: ResponseSchema }, async ctx => ({
  metadata: (await readAuthUser(ctx))?.metadata ?? {}
}));
