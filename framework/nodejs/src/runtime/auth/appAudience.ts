import type { AppAuthConfig, JwtClaims } from "../../contracts/auth.js";

/** Apply the current app's audience policy to already verified user claims. */
export function matchesAppAudience(
  claims: Pick<JwtClaims, "aud">, auth: Pick<AppAuthConfig, "expectedAudience"> | undefined
): boolean {
  if (!auth) return true;
  const { expectedAudience } = auth;
  return Array.isArray(claims.aud) ? claims.aud.includes(expectedAudience) : claims.aud === expectedAudience;
}
