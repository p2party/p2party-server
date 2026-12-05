/**
 * A reference for the SDK's `pickForRoom` (08-one-room-spec.md, section 5);
 * not a test file. The server does not pick: every member and arrival ranks
 * the signal-role instances of the signed directory by the room's locator,
 * so all reach the same instance with no traffic between instances. The
 * failover test (doorFailover) ranks real descriptors with it, and
 * pickForRoom.test.ts pins vectors the SDK's implementation must reproduce.
 *
 * score = SHA-512("p2party/pick-for-room/v1\0" ‖ locator ‖ utf8(origin) ‖
 *                 "\0" ‖ utf8(operator.key)),
 * compared as unsigned big-endian; the highest score ranks first (rendezvous
 * hashing, as research/reports/2026-12-04-server-scalability section 7(c)
 * proposed). Only descriptors with `roles.signal` take part, once per
 * origin, and origins in `down` are skipped.
 */
import { createHash } from "node:crypto";

export interface RankedDescriptor {
  origin: string;
  operator: { key: string };
  roles: { signal?: { url: string } };
}

const PREFIX = Buffer.from("p2party/pick-for-room/v1\0", "utf8");

export const roomScore = (
  locator: Uint8Array,
  origin: string,
  operatorKey: string,
): Buffer =>
  createHash("sha512")
    .update(PREFIX)
    .update(locator)
    .update(origin, "utf8")
    .update("\0", "utf8")
    .update(operatorKey, "utf8")
    .digest();

export function pickForRoom<T extends RankedDescriptor>(
  directory: readonly T[],
  role: "signal",
  locator: Uint8Array,
  down: ReadonlySet<string> = new Set(),
): T[] {
  const seen = new Set<string>();
  const scored: { descriptor: T; score: Buffer }[] = [];
  for (const descriptor of directory) {
    if (!descriptor.roles[role] || seen.has(descriptor.origin)) continue;
    seen.add(descriptor.origin);
    if (down.has(descriptor.origin)) continue;
    scored.push({
      descriptor,
      score: roomScore(locator, descriptor.origin, descriptor.operator.key),
    });
  }
  return scored
    .sort((a, b) => Buffer.compare(b.score, a.score))
    .map(({ descriptor }) => descriptor);
}
