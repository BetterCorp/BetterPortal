import {
  authUserContract, searchAuthUsers, UserSearchSchema, UserSearchResultSchema, type ApiAuthRequirement
} from "@betterportal/framework";
import { createHandler } from "../../../../../../.bp-generated/route-runtime.js";

export { title, description } from "./index.js";
export const operationId = "auth.users.search";
export const auth: ApiAuthRequirement = { required: true, callers: ["service"],
  permissions: [{ serviceId: "org.betterportal.auth.default", viewId: operationId, permissions: ["create"] }] };
export const apiContracts = [authUserContract("search")];
export const RequestSchema = UserSearchSchema;
export const ResponseSchema = UserSearchResultSchema;
export default createHandler({ request: RequestSchema, response: ResponseSchema }, ctx => searchAuthUsers(ctx));
