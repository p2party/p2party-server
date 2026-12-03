import { createHash } from "node:crypto";
import type pg from "pg";
import { prepareStore } from "../../../vendor/p2party-store/store.mjs";
import pilot from "../../../deploy/rendezvous/pilot.json";
import sdk from "../../../deploy/rendezvous/sdk.json";
import { PostgresStore } from "./postgres";
import type { StoreSession } from "./session";

export const storeProfile = () =>
  prepareStore(sdk.deliveryProfile, pilot.windowMs);
export type StoreProfile = Awaited<ReturnType<typeof storeProfile>>;
export const fingerprint = (seed: Uint8Array) => {
  if (seed.length !== 32)
    throw Error("Expected the original 32-byte store seed");
  return createHash("sha512")
    .update("p2party/store-seed/v1\0")
    .update(seed)
    .digest();
};
export const storeGeneration = (now: Date) => {
  const date = now.toISOString().slice(0, 10);
  return date.slice(0, 8) + (date.slice(8) < "15" ? "01" : "15");
};
export interface StoreIdentity {
  origin: string;
  generation: string;
  seed: Uint8Array;
  retentionWindows?: number;
}
export async function identityCore(
  session: StoreSession,
  profile: StoreProfile,
  id: StoreIdentity,
  start: bigint,
  nowMs: () => bigint,
  chain = "0",
) {
  if (
    new URL(id.origin).protocol !== "https:" ||
    new URL(id.origin).origin !== id.origin
  )
    throw Error("Expected canonical HTTPS store origin");
  if (
    !/^\d{4}-\d{2}-(01|15)$/.test(id.generation) ||
    storeGeneration(new Date(id.generation)) !== id.generation
  )
    throw Error("Invalid store descriptor generation");
  return profile.create({
    ...id,
    chainStart: start,
    nowMs,
    persistence: new PostgresStore(session, chain),
  });
}
export async function insertChain(
  c: pg.Client,
  id: StoreIdentity,
  start: bigint,
  hash: string,
  descriptorHash: Buffer,
) {
  return (
    await c.query(
      "INSERT INTO p2party_store.chain(origin,generation,seed_fingerprint,start_window,profile_hash,descriptor_hash) VALUES($1,$2,$3,$4,$5,$6) RETURNING id",
      [
        id.origin,
        id.generation,
        fingerprint(id.seed),
        start,
        hash,
        descriptorHash,
      ],
    )
  ).rows[0].id as string;
}
export async function openCore(
  session: StoreSession,
  profile: StoreProfile,
  id: StoreIdentity,
  nowMs = () => BigInt(Date.now()),
) {
  const held = await session.run(
    async (c) =>
      (
        await c.query(
          "SELECT id,seed_fingerprint,start_window,profile_hash,descriptor_hash FROM p2party_store.chain WHERE origin=$1 AND generation=$2",
          [id.origin, id.generation],
        )
      ).rows[0],
  );
  if (
    held &&
    (!held.seed_fingerprint.equals(fingerprint(id.seed)) ||
      held.profile_hash !== profile.profileHash)
  )
    throw Error(
      "Store identity or delivery profile differs from its stored chain",
    );
  const start = held
    ? BigInt(held.start_window)
    : nowMs() / BigInt(pilot.windowMs);
  if (held) {
    const core = await identityCore(
      session,
      profile,
      id,
      start,
      nowMs,
      held.id,
    );
    if (!core.descriptorHash.equals(held.descriptor_hash))
      throw Error("Stored descriptor differs from the configured store");
    return core;
  }
  const initial = await identityCore(session, profile, id, start, nowMs);
  const chain = await session.transaction((c) =>
    insertChain(c, id, start, profile.profileHash, initial.descriptorHash),
  );
  return identityCore(session, profile, id, start, nowMs, chain);
}
