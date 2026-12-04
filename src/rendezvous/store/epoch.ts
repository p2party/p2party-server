import type pg from "pg";
import {
  decodePublicCheckpoint,
  PROTOTYPE_DESCRIPTOR_PATH,
  PROTOTYPE_ROUTE_PREFIX,
  PROTOTYPE_STORE_PROTOCOL,
} from "../../../vendor/p2party-store/store.mjs";
import pilot from "../../../deploy/rendezvous/pilot.json";
import {
  identityCore,
  type StoreIdentity,
  type StoreProfile,
} from "./identity";
import { PostgresStore } from "./postgres";
import type { StoreSession } from "./session";

const previousPath = PROTOTYPE_ROUTE_PREFIX + "/previous-epoch-checkpoint";
const transitionPath = PROTOTYPE_ROUTE_PREFIX + "/epoch-transition";
export function publicHistoryPath(path: string) {
  return path === previousPath || path === transitionPath;
}

// The original signer persisted its canonical signed packet inside the finalized
// window before writing any optional HTTP response caches. Copy only that packet.
export async function archiveCheckpoints(
  c: pg.Client,
  origin: string,
  generation: string,
  prior: boolean,
) {
  const { rows } = await c.query(
    `WITH archived AS (
       INSERT INTO p2party_store.epoch_checkpoint(origin,generation,win,checkpoint)
       SELECT s.origin,s.generation,w.win,decode(convert_from(w.state,'UTF8')::jsonb->'finalized'->>'checkpoint','hex')
       FROM p2party_store.chain s JOIN p2party_store.window w ON w.chain=s.id
       WHERE s.origin=$1 AND s.generation ${prior ? "<" : "="} $2 AND s.protocol_epoch=1 AND w.finalized
       RETURNING *
     ) SELECT a.win,a.checkpoint,s.descriptor_hash,s.profile_hash,s.start_window
       FROM archived a JOIN p2party_store.chain s ON s.origin=a.origin AND s.generation=a.generation`,
    [origin, generation],
  );
  for (const row of rows) {
    const checkpoint = decodePublicCheckpoint(row.checkpoint);
    if (
      checkpoint.version !== 1 ||
      checkpoint.ingressWindow !== BigInt(row.win) ||
      checkpoint.chainStartIngressWindow !== BigInt(row.start_window) ||
      !row.descriptor_hash.equals(checkpoint.descriptorHash) ||
      Buffer.from(checkpoint.deliveryProfileHash).toString("hex") !==
        row.profile_hash
    )
      throw Error("Stored public checkpoint contradicts its historical chain");
  }
}

type Core = Awaited<ReturnType<typeof identityCore>>;
export async function advanceEpoch(
  session: StoreSession,
  profile: StoreProfile,
  id: StoreIdentity,
  nowMs: () => bigint,
  chain: string,
) {
  // The session owns this origin's advisory lock. Overlapping the old last
  // open window would let either protocol reuse a (chain, window) coordinate.
  const ceiling = (
    await session.run((c) =>
      c.query(
        "SELECT greatest((SELECT max(win) FROM p2party_store.window WHERE chain=$1),(SELECT max(win) FROM p2party_store.witness_window WHERE chain=$1)) AS win",
        [chain],
      ),
    )
  ).rows[0].win;
  const current = nowMs() / BigInt(pilot.windowMs);
  const start =
    ceiling === null || BigInt(ceiling) < current
      ? current
      : BigInt(ceiling) + 1n;
  const core = await identityCore(session, profile, id, start, nowMs, chain);
  await session.transaction(async (c) => {
    await archiveCheckpoints(c, id.origin, id.generation, false);
    const previous = (
      await c.query(
        "SELECT win,checkpoint FROM p2party_store.epoch_checkpoint WHERE origin=$1 AND generation=$2 ORDER BY win DESC LIMIT 1",
        [id.origin, id.generation],
      )
    ).rows[0];
    if (previous) {
      const statement = await core.signTransition(previous.checkpoint);
      if (!(await core.verifyTransition(statement, previous.checkpoint)))
        throw Error("Store epoch transition did not verify");
      const descriptor = await core.fetch(
        new Request(id.origin + PROTOTYPE_DESCRIPTOR_PATH),
      );
      if (!descriptor.ok)
        throw Error("New store descriptor unavailable during cutover");
      await c.query(
        "INSERT INTO p2party_store.epoch_transition(origin,generation,previous_window,statement,next_descriptor) VALUES($1,$2,$3,$4,$5)",
        [
          id.origin,
          id.generation,
          previous.win,
          statement,
          Buffer.from(await descriptor.arrayBuffer()),
        ],
      );
    }
    const moved = await c.query(
      "UPDATE p2party_store.chain SET protocol_epoch=2,start_window=$2,profile_hash=$3,descriptor_hash=$4 WHERE id=$1 AND protocol_epoch=1",
      [chain, start, profile.profileHash, core.descriptorHash],
    );
    if (moved.rowCount !== 1) throw Error("Store epoch changed during cutover");
  });
  return withPublicHistory(session, id, core, chain, start, nowMs);
}

export async function withPublicHistory(
  session: StoreSession,
  id: StoreIdentity,
  core: Core,
  chain: string,
  start: bigint,
  nowMs: () => bigint,
) {
  const proof = (
    await session.run((c) =>
      c.query(
        `SELECT t.statement,c.checkpoint FROM p2party_store.epoch_transition t
     JOIN p2party_store.epoch_checkpoint c ON c.origin=t.origin AND c.generation=t.generation AND c.win=t.previous_window
     WHERE t.origin=$1 AND t.generation=$2`,
        [id.origin, id.generation],
      ),
    )
  ).rows[0];
  if (
    proof &&
    !(await core.verifyTransition(proof.statement, proof.checkpoint))
  )
    throw Error("Stored epoch transition does not verify against this signer");
  let hasOldWindows = Boolean(
    (
      await session.run((c) =>
        c.query(
          "SELECT 1 FROM p2party_store.window WHERE chain=$1 AND win<$2 LIMIT 1",
          [chain, start],
        ),
      )
    ).rowCount,
  );
  const oldStore = new PostgresStore(session, chain);
  return {
    ...core,
    async sweep() {
      if (hasOldWindows) {
        const floor =
          nowMs() / BigInt(pilot.windowMs) - BigInt(core.retentionWindows) - 1n;
        if (floor > 0n) {
          const removed = await oldStore.deleteWindowsBefore(
            floor < start ? floor : start,
            128,
          );
          if (floor >= start && removed < 128) hasOldWindows = false;
        }
      }
      return core.sweep();
    },
    fetch(request: Request) {
      const url = new URL(request.url);
      if (!publicHistoryPath(url.pathname)) return core.fetch(request);
      if (!proof || request.method !== "GET" || url.search)
        return Promise.resolve(new Response(null, { status: 404 }));
      return Promise.resolve(
        new Response(
          url.pathname === previousPath ? proof.checkpoint : proof.statement,
          {
            headers: {
              "content-type": "application/octet-stream",
              "x-p2party-store": PROTOTYPE_STORE_PROTOCOL,
              "cache-control": "no-store",
            },
          },
        ),
      );
    },
  };
}
