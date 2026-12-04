import pg from "pg";

import type { ProcessPrismaClient } from "../prismaClient";
import type { PostgresSslOptions } from "./ssl";
import { SERVER_ID } from "../serverId";
import { describeError } from "../utils/logError";
import { SIGNALING_PROTOCOL_VERSION } from "../utils/signalingProtocol";

/** A lease timing in milliseconds from the environment, validated at start. */
const milliseconds = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) < 100 || Number(raw) > 600_000)
    throw new Error(`${name} must be an integer from 100 to 600000`);
  return Number(raw);
};

/**
 * How often each worker renews its `Worker` row through the pool, and how
 * often it then sweeps expired workers (sweepExpiredWorkers). Three renewals
 * fit in one lease, so two can fail without the worker fencing itself.
 */
export const WORKER_HEARTBEAT_MS = milliseconds("WORKER_HEARTBEAT_MS", 10_000);
/**
 * A worker whose last successful renewal was requested longer ago than this,
 * by its own monotonic clock, stops acting on its claims: it closes its
 * sockets with 1012, refuses upgrades with 503, and serves again only once a
 * renewal succeeds, as a fresh worker whose old claims were retired. It is
 * shorter than the lease by 10 seconds, the time a fencing worker has to stop
 * before any other worker may treat its claims as abandoned.
 */
export const WORKER_SELF_FENCE_MS = milliseconds(
  "WORKER_SELF_FENCE_MS",
  20_000,
);
/**
 * A worker whose row was last renewed longer ago than this, by PostgreSQL's
 * clock, is expired: any worker's next sweep retires its claims, announces
 * their departures and deletes its queued rows and its row.
 */
export const WORKER_LEASE_MS = milliseconds("WORKER_LEASE_MS", 30_000);
if (!(
  WORKER_HEARTBEAT_MS < WORKER_SELF_FENCE_MS &&
  WORKER_SELF_FENCE_MS < WORKER_LEASE_MS
))
  throw new Error(
    "WORKER_HEARTBEAT_MS, WORKER_SELF_FENCE_MS and WORKER_LEASE_MS must increase in that order",
  );
const SWEEP_PEERS = 8;
type Query = Pick<ProcessPrismaClient, "$queryRaw">;
type Database = Pick<ProcessPrismaClient, "$transaction" | "$queryRaw">;

/**
 * Require this worker's lease to be live, and keep it from being retired
 * until the calling transaction ends. FOR KEY SHARE conflicts with the
 * sweeper's FOR UPDATE and with the row's deletion, so no worker retires this
 * one meanwhile, but not with the renewal's update of "lastSeenAt": a lease
 * renewal never waits for a login or a queued frame to commit, however many
 * are in flight (FOR SHARE made it wait for all of them).
 */
export async function requireLiveWorker(tx: Query, id: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT "serverId" AS id FROM "Worker" WHERE "serverId"=${id}
     AND "lastSeenAt" > now() - ${WORKER_LEASE_MS} * interval '1 millisecond'
     FOR KEY SHARE`;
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
      UPDATE "Peer" p SET "serverId"=NULL, "socketGeneration"=NULL,
        "lastSocketGeneration"=d."socketGeneration",
        "updatedAt"=now() AT TIME ZONE 'UTC'
      FROM departing d WHERE p.id=d.id AND p."serverId"=${id}
      RETURNING p.id, d."socketGeneration" AS generation
    ), frames AS (
      INSERT INTO "PendingSignal"(id,"createdAt","targetServerId","targetPeerId",kind,payload)
      SELECT gen_random_uuid(), now() AT TIME ZONE 'UTC', recipient."serverId", recipient.id, 'frame',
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

/**
 * Give every server id that a claim names but no `Worker` row does an
 * expired row, so the next retireWorker retires it like any expired worker.
 * Every claim is written by a worker holding a live lease, but a failed
 * login's undo can restore the claim of a worker retired meanwhile; without
 * this its row would keep a dead worker's id forever, and retention, pruning
 * and departures would all skip it. A live worker inserts its row before it
 * claims anything, so its id is never adopted. Returns how many were adopted.
 */
export async function adoptOrphanedClaims(db: Query): Promise<number> {
  const rows = await db.$queryRaw<{ adopted: bigint }[]>`
    WITH adopted AS (
      INSERT INTO "Worker" ("serverId", "startedAt", "lastSeenAt")
      SELECT DISTINCT p."serverId", to_timestamp(0), to_timestamp(0)
      FROM "Peer" p
      WHERE p."serverId" IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM "Worker" w WHERE w."serverId" = p."serverId")
      ON CONFLICT ("serverId") DO NOTHING
      RETURNING 1
    ) SELECT count(*) AS adopted FROM adopted`;
  return Number(rows[0]?.adopted ?? 0);
}

/**
 * One sweep of the fleet's expired workers, as every worker runs it after
 * each successful renewal: adopt orphaned claims, then retire expired
 * workers, eight claims a transaction, until none is left. Two sweepers never
 * retire the same worker at once (FOR UPDATE SKIP LOCKED on its row), and
 * each claim is cleared, and its departures queued, by exactly one
 * transaction. `keepGoing` stops it between transactions.
 */
export async function sweepExpiredWorkers(
  db: Database,
  keepGoing: () => boolean = () => true,
): Promise<void> {
  await adoptOrphanedClaims(db);
  while (keepGoing() && (await retireWorker(db))) {}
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

/** The statements a renewal runs; a dedicated connection in production. */
export interface LeaseConnection {
  /** Extend this worker's live lease; whether its row was still live. */
  renew(serverId: string): Promise<boolean>;
  /** Insert this worker's row as a fresh lease; whether it was inserted. */
  acquire(serverId: string): Promise<boolean>;
  close(): Promise<void>;
}

/** The pool itself as the lease connection: what tests that inject a fake use. */
export const poolLeaseConnection = (db: Query): LeaseConnection => ({
  renew: async (serverId) =>
    (
      await db.$queryRaw<
        { id: string }[]
      >`UPDATE "Worker" SET "lastSeenAt"=now()
        WHERE "serverId"=${serverId} AND "lastSeenAt" > now()-${WORKER_LEASE_MS}*interval '1 millisecond'
        RETURNING "serverId" AS id`
    ).length > 0,
  acquire: async (serverId) =>
    (
      await db.$queryRaw<
        { id: string }[]
      >`INSERT INTO "Worker"("serverId") VALUES(${serverId}) RETURNING "serverId" AS id`
    ).length > 0,
  close: async () => undefined,
});

/**
 * The lease renewal's own PostgreSQL connection, as the LISTEN connection has
 * its own (pubsub.ts). On the request pool a renewal waited behind every
 * query queued there: a login storm or a slow database queued a thousand
 * operations, the renewal waited past WORKER_SELF_FENCE_MS, and the worker
 * fenced itself and closed every socket with 1012, which turned overload into
 * a full disconnect and a reconnect storm. Here it waits only for the
 * database. The connection is opened on first use and opened again after it
 * fails; each statement is bounded by `timeoutMs`, so a hung one fails in
 * time for the next heartbeat instead of holding it.
 */
export const dedicatedLeaseConnection = (
  connection: { connectionString: string; ssl: PostgresSslOptions },
  timeoutMs: number = WORKER_HEARTBEAT_MS,
): LeaseConnection => {
  let client: Promise<pg.Client> | undefined;
  const open = (): Promise<pg.Client> => {
    const opening = (client ??= (async () => {
      const next = new pg.Client({
        connectionString: connection.connectionString,
        ssl: connection.ssl,
        keepAlive: true,
        connectionTimeoutMillis: timeoutMs,
        query_timeout: timeoutMs,
        statement_timeout: timeoutMs,
        application_name: "p2party-worker-lease",
      });
      const lost = () => {
        if (client === opening) client = undefined;
        void next.end().catch(() => undefined);
      };
      next.on("error", lost);
      next.on("end", lost);
      try {
        await next.connect();
      } catch (error) {
        lost();
        throw error;
      }
      return next;
    })());
    return opening;
  };
  const run = async (sql: string, values: unknown[]): Promise<boolean> => {
    const opening = open();
    const db = await opening;
    try {
      return ((await db.query(sql, values)).rowCount ?? 0) > 0;
    } catch (error) {
      // A failed statement on a healthy connection leaves it usable, but a
      // timeout may leave it mid-statement: start over on a fresh one.
      if (client === opening) client = undefined;
      void db.end().catch(() => undefined);
      throw error;
    }
  };
  return {
    renew: (serverId) =>
      run(
        `UPDATE "Worker" SET "lastSeenAt"=now() WHERE "serverId"=$1
           AND "lastSeenAt" > now()-$2::integer*interval '1 millisecond' RETURNING "serverId"`,
        [serverId, WORKER_LEASE_MS],
      ),
    acquire: (serverId) =>
      run(`INSERT INTO "Worker"("serverId") VALUES($1) RETURNING "serverId"`, [
        serverId,
      ]),
    close: async () => {
      const current = client;
      client = undefined;
      if (current) await (await current.catch(() => undefined))?.end();
    },
  };
};

/** A monotonic local timer stops a disconnected process earlier than its SQL
 * lease expires. Only PostgreSQL decides whether a remote owner has expired.
 * A renewal is credited at request start, never on a delayed response. The
 * renewal itself runs on `lease`, never queued behind the request pool;
 * sweeps and retirements, which nothing waits on, use the pool. */
export async function startWorkerLease(
  db: Database,
  onFence: () => void,
  lease: LeaseConnection = poolLeaseConnection(db),
  /**
   * How long a worker that fenced itself waits, once its new lease row
   * commits, before it serves again: as a fresh worker it must give the
   * others time to read its row (pubsub.ts, FLEET_NOTICE_MS).
   */
  noticeMs = 0,
) {
  let deadline = -Infinity,
    serving = false,
    stopped = false,
    busy = false,
    started = false;
  /** Fence once, with one line: no socket of this worker is served until a renewal succeeds. */
  function fenceNow(why: string) {
    if (!serving) return;
    serving = false;
    console.warn(
      `p2party: worker lease ${why}; closing sockets with 1012 and refusing upgrades until a renewal succeeds`,
    );
    onFence();
  }
  function allowsTraffic() {
    if (serving && performance.now() >= deadline)
      fenceNow(`not renewed within ${String(WORKER_SELF_FENCE_MS)} ms`);
    return serving && !stopped;
  }
  let sweeping = false;
  /** Sweep expired workers without holding up the next renewal. */
  function sweep() {
    if (sweeping || stopped) return;
    sweeping = true;
    void sweepExpiredWorkers(db, () => !stopped && allowsTraffic())
      .catch((error: unknown) =>
        console.error(
          "p2party: expired worker sweep failed; retrying after the next renewal",
          describeError(error),
        ),
      )
      .finally(() => {
        sweeping = false;
      });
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
      const renewed = active
        ? await lease.renew(SERVER_ID)
        : await lease.acquire(SERVER_ID);
      if (
        !renewed ||
        stopped ||
        performance.now() >= start + WORKER_SELF_FENCE_MS ||
        (active && !allowsTraffic())
      ) {
        fenceNow(renewed ? "renewed too late" : "expired in the database");
        return;
      }
      deadline = start + WORKER_SELF_FENCE_MS;
      if (!active && started) {
        // Within the self-fence bound, whatever the timings (they are scaled
        // down in tests); the production bound is ten times the notice.
        const notice = Math.min(noticeMs, WORKER_SELF_FENCE_MS / 4);
        if (notice > 0) await Bun.sleep(notice);
        if (stopped) return;
        console.info(
          "p2party: worker lease renewed; serving again as a fresh worker",
        );
      }
      serving = true;
      started = true;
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
    inFlight = renew().then(
      () => {
        if (allowsTraffic()) sweep();
      },
      (error: unknown) =>
        console.error("p2party: worker heartbeat failed", describeError(error)),
    );
  }, WORKER_HEARTBEAT_MS);
  const watchdog = setInterval(allowsTraffic, 250);
  tick.unref();
  watchdog.unref();
  return {
    allowsTraffic,
    stop() {
      stopped = true;
      clearInterval(tick);
      clearInterval(watchdog);
      return Promise.resolve(inFlight).finally(() =>
        lease.close().catch(() => undefined),
      );
    },
  };
}
