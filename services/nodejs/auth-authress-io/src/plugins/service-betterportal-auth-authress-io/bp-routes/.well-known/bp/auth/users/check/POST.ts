import {
  authUserContract, checkAuthUsers, UserCheckRequestSchema, UserCheckResponseSchema, type ApiAuthRequirement
} from "@betterportal/framework";
import { createHandler } from "../../../../../../.bp-generated/route-runtime.js";

export { title, description } from "./index.js";
export const operationId = "auth.users.check";
export const auth: ApiAuthRequirement = { required: true, callers: ["service"],
  permissions: [{ serviceId: "org.betterportal.auth.authress-io", viewId: operationId, permissions: ["create"] }] };
export const apiContracts = [authUserContract("check")];
export const RequestSchema = UserCheckRequestSchema;
export const ResponseSchema = UserCheckResponseSchema;
export default createHandler({ request: RequestSchema, response: ResponseSchema }, ctx => checkAuthUsers(ctx));
