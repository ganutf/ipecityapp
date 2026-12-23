import { timingSafeEqual } from "node:crypto";

/** Compare an `Authorization: Bearer <secret>` header with a secret in constant time. */
export function verifyBearerSecret(authHeader: string | undefined, secret: string | undefined): boolean {
  if (!secret || !authHeader || !authHeader.startsWith("Bearer ")) return false;
  const provided = Buffer.from(authHeader.slice(7), "utf8");
  const expected = Buffer.from(secret, "utf8");
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}
