import { createHash } from "node:crypto";

export const bearerPattern = /^[A-Za-z0-9_-]{43}$/;
export function validBearer(value: string) {
  return (
    bearerPattern.test(value) &&
    Buffer.from(value, "base64url").toString("base64url") === value
  );
}
export const bookingBearerDigest = (key: string) =>
  createHash("sha256").update(Buffer.from(key, "base64url")).digest();
