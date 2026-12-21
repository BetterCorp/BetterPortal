import * as av from "anyvali";
const UuidV7Schema = av.string().pattern("^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$");
export const ManagedRoleGrant = av.object({
  tenantId: UuidV7Schema, appId: UuidV7Schema, sourceServiceId: UuidV7Schema,
  bindingId: UuidV7Schema,
  // Each internal hyphen consumes the first character of its next segment.
  prefix: av.string().pattern("^[a-z](?:[a-z0-9]|-[a-z0-9])*-$").maxLength(100)
}).unknownKeys("reject");
