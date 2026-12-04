import { createHash, createHmac } from "node:crypto";

export const bearerPattern = /^[A-Za-z0-9_-]{43}$/;
export function validBearer(value: string) {
  return (
    bearerPattern.test(value) &&
    Buffer.from(value, "base64url").toString("base64url") === value
  );
}
export const bookingBearerDigest = (key: string) =>
  createHash("sha512").update(Buffer.from(key, "base64url")).digest();
export const bookingAccess = (key: string, purpose: string) =>
  createHmac("sha512", Buffer.from(key, "base64url"))
    .update(`p2party/rendezvous/access/v2/${purpose}`)
    .digest()
    .subarray(0, 32)
    .toString("base64url");
