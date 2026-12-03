import { createHash, createHmac } from "node:crypto";
import type { Pool, PoolClient } from "pg";

export const bearerPattern = /^[A-Za-z0-9_-]{43}$/;
export function validBearer(value: string) {
  return (
    bearerPattern.test(value) &&
    Buffer.from(value, "base64url").toString("base64url") === value
  );
}
export type BookingVersion = 1 | 2;
// Stored IDs are the full digest. The width identifies the immutable derivation
// selected when a booking was created, including still-uncollected paid quotes.
export const bookingVersion = (stored: Buffer): BookingVersion => {
  if (stored.length === 64) return 2;
  if (stored.length === 32) return 1;
  throw Error("Unsupported stored booking digest");
};
export const bookingBearerDigest = (key: string, version: BookingVersion = 2) =>
  createHash(version === 2 ? "sha512" : "sha256")
    .update(Buffer.from(key, "base64url"))
    .digest();
export const bookingAccess = (
  key: string,
  purpose: string,
  version: BookingVersion,
) =>
  createHmac(version === 2 ? "sha512" : "sha256", Buffer.from(key, "base64url"))
    .update(`p2party/rendezvous/access/v${version}/${purpose}`)
    .digest()
    .subarray(0, 32)
    .toString("base64url");
export async function storedBearerId(
  db: Pool | PoolClient,
  table: "bookings" | "seats" | "tickets",
  key: string,
  legacyPossible: boolean,
) {
  const modern = bookingBearerDigest(key);
  if (!legacyPossible) return modern;
  // Existing v2 tokens avoid the historical hash even on an upgraded database.
  const query = `SELECT id FROM p2party_rendezvous.${table} WHERE id=$1`;
  if ((await db.query(query, [modern])).rowCount) return modern;
  const legacy = bookingBearerDigest(key, 1);
  return (await db.query(query, [legacy])).rowCount ? legacy : modern;
}
