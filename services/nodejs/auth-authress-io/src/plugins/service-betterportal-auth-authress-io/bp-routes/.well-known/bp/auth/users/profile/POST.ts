import {
  authUserContract, readAuthUser, UserRequestSchema, UserProfileSchema, type ApiAuthRequirement
} from "@betterportal/framework";
import { createHandler } from "../../../../../../.bp-generated/route-runtime.js";

export { title, description } from "./index.js";
export const operationId = "auth.users.profile";
export const auth: ApiAuthRequirement = { required: true, callers: ["service"],
  permissions: [{ serviceId: "org.betterportal.auth.authress-io", viewId: operationId, permissions: ["create"] }] };
export const apiContracts = [authUserContract("profile")];
export const RequestSchema = UserRequestSchema;
export const ResponseSchema = UserProfileSchema;
export default createHandler({ request: RequestSchema, response: ResponseSchema }, async ctx => {
  const user = await readAuthUser(ctx);
  return user ? { active: true, name: user.name, picture: user.picture } : { active: false };
});
