import { describeError } from "./logError";
import { prisma } from "../prismaClient";
import type { ProcessPrismaClient } from "../prismaClient";

import { admissionLimits } from "./admission";
import { SIGNALING_PROTOCOL_VERSION } from "./signalingProtocol";
import { WORKER_LEASE_MS } from "../db/workerLease";
import {
  MAINTENANCE_TASKS,
  underMaintenanceLock,
  type MaintenanceDatabase,
} from "../db/maintenance";

const EMPTY_ROOM_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Remove old empty rooms after rechecking concurrent membership changes. */
export const pruneEmptyRooms = async (
  database: Pick<ProcessPrismaClient, "room"> = prisma,
  now = Date.now(),
): Promise<void> => {
  const cutoff = new Date(now - EMPTY_ROOM_RETENTION_MS);
  const rooms = await database.room.findMany({
    where: { peers: { none: {} }, updatedAt: { lt: cutoff } },
    select: { id: true },
    take: 1000,
  });
  if (rooms.length)
    await database.room.deleteMany({
      // Recheck emptiness and age in the delete itself, including another worker's joins.
      where: {
        id: { in: rooms.map(({ id }) => id) },
        peers: { none: {} },
        updatedAt: { lt: cutoff },
      },
    });
};

/** Expired offline identities and their membership/challenge rows disappear together.
 * The database rechecks the offline claim and authentication time at deletion.
 */
export const pruneExpiredMemberships = async (
  database: Pick<ProcessPrismaClient, "peer"> = prisma,
  now = Date.now(),
  ttlDays = admissionLimits.membershipTtlDays,
): Promise<number> => {
  const cutoff = now - ttlDays * EMPTY_ROOM_RETENTION_MS;
  const expired = {
    serverId: null,
    // Legacy rows may have no recorded ping. The first retention pass must
    // still give a newly created identity its full retention window.
    createdAt: { lt: new Date(cutoff) },
    lastPing: { lt: BigInt(cutoff) },
  };
  const peers = await database.peer.findMany({
    where: expired,
    select: { id: true },
    orderBy: [{ lastPing: "asc" }, { id: "asc" }],
    take: 1000,
  });
  if (!peers.length) return 0;
  const { count } = await database.peer.deleteMany({
    where: { ...expired, id: { in: peers.map(({ id }) => id) } },
  });
  return count;
};

/**
 * How long an offline identity keeps its room memberships: one hour.
 *
 * An identity that holds a membership is never removed to make room at the
 * identity ceiling (peerIdentity.ts replaceInactiveIdentities), so without
 * this a party could pin the ceiling for good with identities that join a
 * room and go offline. The value is set against the creation budgets: at
 * the fleet's NEW_IDENTITIES_PER_MINUTE (1,200), identities created and left
 * offline keep their memberships for at most this long, so at most 1,200 ×
 * 60 = 72,000 of them hold one at a time, below the 100,000 of
 * MAX_PERSISTENT_IDENTITIES: the rest are memberless and can be replaced.
 * One address (6 a minute) holds at most 360 such identities, one /24 or /48
 * (12) 720, one /16 or /32 (60) 3,600. Keep it below MAX_PERSISTENT_IDENTITIES
 * / NEW_IDENTITIES_PER_MINUTE minutes (83 at the defaults) if either changes.
 * An honest member offline for longer loses its memberships, and its client
 * rejoins its rooms when it comes back.
 */
export const MEMBERSHIP_RETENTION_MS = 60 * 60 * 1000;
/** Identities one retention statement takes. */
const MEMBERSHIP_RETENTION_BATCH = 1000;

/**
 * Remove the room memberships of identities offline (no routing claim) for
 * longer than MEMBERSHIP_RETENTION_MS by the database's clock ("updatedAt"
 * is bumped at every claim and release and holds UTC), and, in the same
 * statement, queue for every other member of each room on a live worker the
 * `peerLeft` an ordinary leave sends (reason "left", naming the identity's
 * last socket). Leader-free: two workers running it at once take disjoint
 * identities (FOR UPDATE SKIP LOCKED), and each membership is deleted, and
 * its departures queued, by exactly one statement. Returns how many
 * memberships were removed; a full batch leaves the rest to the next run.
 */
export const expireIdleMemberships = async (
  database: Pick<ProcessPrismaClient, "$queryRaw"> = prisma,
): Promise<number> => {
  const rows = await database.$queryRaw<{ removed: bigint }[]>`
    WITH idle AS (
      SELECT p.id, p."lastSocketGeneration" AS generation FROM "Peer" p
      WHERE p."serverId" IS NULL
        AND p."updatedAt" < (now() AT TIME ZONE 'UTC') - ${MEMBERSHIP_RETENTION_MS} * interval '1 millisecond'
        AND EXISTS (SELECT 1 FROM "_PeerRooms" m WHERE m."A" = p.id)
      ORDER BY p."updatedAt", p.id
      LIMIT ${MEMBERSHIP_RETENTION_BATCH}
      FOR UPDATE SKIP LOCKED
    ), removed AS (
      DELETE FROM "_PeerRooms" m USING idle i WHERE m."A" = i.id
      RETURNING m."A" AS peer, m."B" AS room, i.generation
    ), frames AS (
      INSERT INTO "PendingSignal" (id, "createdAt", "targetServerId", "targetPeerId", kind, payload)
      SELECT gen_random_uuid(), now() AT TIME ZONE 'UTC', recipient."serverId", recipient.id, 'frame',
             json_build_object('type', 'peerLeft', 'roomId', r.room, 'peerId', r.peer, 'reason', 'left',
                               'socketGeneration', r.generation, 'protocolVersion', ${SIGNALING_PROTOCOL_VERSION}::integer)::text
      FROM removed r
      JOIN "_PeerRooms" others ON others."B" = r.room AND others."A" <> r.peer
      JOIN "Peer" recipient ON recipient.id = others."A"
      JOIN "Worker" live ON live."serverId" = recipient."serverId"
      WHERE r.generation IS NOT NULL
        AND live."lastSeenAt" > now() - ${WORKER_LEASE_MS} * interval '1 millisecond'
      RETURNING "targetServerId"
    ), woken AS MATERIALIZED (
      SELECT pg_notify('server_' || target, '')
      FROM (SELECT DISTINCT "targetServerId" AS target FROM frames) targets
    )
    SELECT (SELECT count(*) FROM removed) AS removed, (SELECT count(*) FROM woken) AS woken`;
  return Number(rows[0]?.removed ?? 0);
};

/**
 * One retention tick over the shared tables, under the retention task's
 * advisory lock (src/db/maintenance.ts): one worker does it, the others skip
 * while it holds the lock. Returns whether this worker did it.
 */
export const runRoomRetention = (
  db: MaintenanceDatabase = prisma,
): Promise<boolean> =>
  underMaintenanceLock(db, MAINTENANCE_TASKS.retention, async (tx) => {
    await expireIdleMemberships(tx);
    await pruneExpiredMemberships(tx);
    await pruneEmptyRooms(tx);
  });

export const startRoomRetention = (): ReturnType<typeof setInterval> => {
  const run = () => {
    void runRoomRetention().catch((error: unknown) =>
      console.error("Room retention failed", describeError(error)),
    );
  };
  run();
  const timer = setInterval(run, 60 * 1000);
  timer.unref();
  return timer;
};
