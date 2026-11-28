import type { ProcessPrismaClient } from "../prismaClient";
import { SERVER_ID } from "../serverId";
import { describeError } from "../utils/logError";
import { SIGNALING_PROTOCOL_VERSION } from "../utils/signalingProtocol";

export const WORKER_HEARTBEAT_MS = 10_000;
export const WORKER_SELF_FENCE_MS = 20_000;
export const WORKER_LEASE_MS = 30_000;
const SWEEP_PEERS = 8;
type Query = Pick<ProcessPrismaClient, "$queryRaw">;
type Database = Pick<ProcessPrismaClient, "$transaction" | "$queryRaw">;

export async function requireLiveWorker(tx: Query, id: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT "serverId" AS id FROM "Worker" WHERE "serverId"=${id}
     AND "lastSeenAt" > now() - ${WORKER_LEASE_MS} * interval '1 millisecond'
     FOR SHARE`;
  if (!rows.length) throw Error("Signaling worker lease expired");
}

/** Lock one owner before its peer rows, as authentication does. Clearing a
 * claim and recording every room departure commit together, including when
 * another sweeper takes over. A replay finds no claim with that generation. */
async function retire(tx: Query, id: string) {
  const rows = await tx.$queryRaw<{ count: bigint }[]>`
    WITH departing AS MATERIALIZED (
      SELECT id, "socketGeneration" FROM "Peer" WHERE "serverId"=${id}
      ORDER BY id LIMIT ${SWEEP_PEERS} FOR UPDATE
    ), cleared AS (
      UPDATE "Peer" p SET "serverId"=NULL, "socketGeneration"=NULL, "updatedAt"=now()
      FROM departing d WHERE p.id=d.id AND p."serverId"=${id}
      RETURNING p.id, d."socketGeneration" AS generation
    ), frames AS (
      INSERT INTO "PendingSignal"(id,"targetServerId","targetPeerId",kind,payload)
      SELECT gen_random_uuid(), recipient."serverId", recipient.id, 'frame',
             json_build_object('type','peerLeft','roomId',members."B",'peerId',c.id,'reason','offline',
                               'socketGeneration',c.generation,'protocolVersion',${SIGNALING_PROTOCOL_VERSION}::integer)::text
      FROM cleared c JOIN "_PeerRooms" members ON members."A"=c.id
      JOIN "_PeerRooms" others ON others."B"=members."B" AND others."A"<>c.id
      JOIN "Peer" recipient ON recipient.id=others."A" AND recipient."serverId" <>${id}
      JOIN "Worker" live ON live."serverId"=recipient."serverId"
      WHERE c.generation IS NOT NULL AND live."lastSeenAt" > now() - ${WORKER_LEASE_MS} * interval '1 millisecond'
      RETURNING "targetServerId"
    ), wake AS MATERIALIZED (
      SELECT pg_notify('server_' || target, '') FROM (SELECT DISTINCT "targetServerId" AS target FROM frames) targets
    )
    SELECT (SELECT count(*) FROM cleared) AS count, (SELECT count(*) FROM wake) AS woken`;
  return Number(rows[0]!.count);
}

export async function retireWorker(db: Database, own?: string) {
  return db.$transaction(async (tx) => {
    const expired =
      own === undefined
        ? await tx.$queryRaw<
            { id: string }[]
          >`SELECT "serverId" AS id FROM "Worker"
          WHERE "lastSeenAt" <= now() - ${WORKER_LEASE_MS} * interval '1 millisecond'
          ORDER BY "lastSeenAt" LIMIT 1 FOR UPDATE SKIP LOCKED`
        : await tx.$queryRaw<
            { id: string }[]
          >`SELECT "serverId" AS id FROM "Worker" WHERE "serverId"=${own} FOR UPDATE`;
    if (!expired.length) return false;
    const id = expired[0]!.id;
    if ((await retire(tx, id)) === SWEEP_PEERS) return true;
    await tx.pendingSignal.deleteMany({ where: { targetServerId: id } });
    await tx.worker.delete({ where: { serverId: id } });
    return true;
  });
}

/** A monotonic local timer stops a disconnected process earlier than its SQL
 * lease expires. Only PostgreSQL decides whether a remote owner has expired.
 * A renewal is credited at request start, never on a delayed response. */
export async function startWorkerLease(db: Database, onFence: () => void) {
  let deadline = -Infinity,
    serving = false,
    stopped = false,
    busy = false;
  function allowsTraffic() {
    if (serving && performance.now() >= deadline) {
      serving = false;
      onFence();
    }
    return serving && !stopped;
  }
  async function renew() {
    if (busy || stopped) return;
    busy = true;
    try {
      const active = allowsTraffic();
      if (!active) {
        while (await retireWorker(db, SERVER_ID)) {
          if (stopped) return;
        }
      }
      const start = performance.now();
      const result = active
        ? await db.$queryRaw<
            { id: string }[]
          >`UPDATE "Worker" SET "lastSeenAt"=now()
              WHERE "serverId"=${SERVER_ID} AND "lastSeenAt" > now()-${WORKER_LEASE_MS}*interval '1 millisecond'
              RETURNING "serverId" AS id`
        : await db.$queryRaw<
            { id: string }[]
          >`INSERT INTO "Worker"("serverId") VALUES(${SERVER_ID}) RETURNING "serverId" AS id`;
      if (
        !result.length ||
        stopped ||
        performance.now() >= start + WORKER_SELF_FENCE_MS ||
        (active && !allowsTraffic())
      ) {
        if (serving) {
          serving = false;
          onFence();
        }
        return;
      }
      deadline = start + WORKER_SELF_FENCE_MS;
      serving = true;
    } finally {
      busy = false;
    }
  }
  await renew();
  if (!allowsTraffic())
    throw Error("Failed to acquire the signaling worker lease");
  let inFlight: Promise<void> | undefined;
  const tick = setInterval(() => {
    if (busy) return;
    inFlight = renew().catch((error) =>
      console.error("p2party: worker heartbeat failed", describeError(error)),
    );
  }, WORKER_HEARTBEAT_MS);
  const fence = setInterval(allowsTraffic, 250);
  tick.unref();
  fence.unref();
  return {
    allowsTraffic,
    stop() {
      stopped = true;
      clearInterval(tick);
      clearInterval(fence);
      return inFlight;
    },
  };
}
