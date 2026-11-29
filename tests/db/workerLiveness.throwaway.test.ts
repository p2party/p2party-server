/**
 * Liveness is a lease in PostgreSQL, renewed and swept by every worker on its
 * own heartbeat (src/db/workerLease.ts). These run real workers with the
 * lease timings scaled down, so "lease + one sweep" takes seconds; the
 * default timings are pinned in tests/serverConfig.test.ts.
 */
import { afterEach, expect, test } from "bun:test";

import pg from "pg";

import {
  adoptOrphanedClaims,
  sweepExpiredWorkers,
} from "../../src/db/workerLease";
import { pruneExpiredMemberships } from "../../src/utils/roomRetention";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";
import {
  arrival,
  candidateFrame,
  isCandidate,
  joinRoom,
  login,
  roomLocator,
  startSignalingWorker,
  upgradeStatus,
  type Frame,
  type Session,
  type SignalingWorker,
} from "./signalingWorker";

const HEARTBEAT_MS = 300;
const SELF_FENCE_MS = 900;
const LEASE_MS = 1_500;
const TIMINGS = {
  WORKER_HEARTBEAT_MS: String(HEARTBEAT_MS),
  WORKER_SELF_FENCE_MS: String(SELF_FENCE_MS),
  WORKER_LEASE_MS: String(LEASE_MS),
};
/**
 * Commit, queue and event-loop delays on top of a bound. A sweep is a few
 * short transactions and a departure one queued row and its wake-up; a
 * second is room for a loaded machine, and still shorter than one lease.
 */
const MARGIN_MS = 1_000;

let database: ThrowawayDatabase | undefined;
const workers: SignalingWorker[] = [];
const sessions: Session[] = [];
let holder: pg.Client | undefined;

afterEach(async () => {
  if (holder) {
    await holder.query("ROLLBACK").catch(() => undefined);
    await holder.end().catch(() => undefined);
    holder = undefined;
  }
  for (const session of sessions.splice(0)) session.close();
  for (const worker of workers.splice(0)) await worker.stop();
  await database?.drop();
  database = undefined;
});

const start = async (settings: Record<string, string> = {}) => {
  const worker = await startSignalingWorker(database!.url, {
    ...TIMINGS,
    ...settings,
  });
  workers.push(worker);
  return worker;
};

const enter = async (worker: SignalingWorker, ip: string) => {
  const session = await login(worker, { ip });
  sessions.push(session);
  return session;
};

const departureOf =
  (session: Session) =>
  (frame: Frame): boolean =>
    frame.type === "peerLeft" &&
    frame.peerId === session.id.peerId &&
    frame.reason === "offline";

const claimOf = async (session: Session) =>
  database!.prisma.peer.findUniqueOrThrow({
    where: { id: session.id.peerId },
    select: { serverId: true, socketGeneration: true },
  });

describeWithThrowawayPostgres("worker liveness as a lease", () => {
  test("a killed worker's peers are announced offline once to every member on the survivors, within lease + one sweep", async () => {
    database = await freshDatabase();
    const doomed = await start();
    const second = await start();
    const third = await start();
    const a = await enter(doomed, "198.51.100.1");
    const b = await enter(second, "198.51.100.2");
    const c = await enter(third, "198.51.100.3");
    const locator = roomLocator();
    const room = await joinRoom(a, locator);
    expect((await joinRoom(b, locator)).roomId).toBe(room.roomId);
    expect((await joinRoom(c, locator)).roomId).toBe(room.roomId);

    doomed.process.kill("SIGKILL");
    const killed = Date.now();
    await doomed.process.exited;
    workers.splice(workers.indexOf(doomed), 1);

    // The lease runs from the doomed worker's last renewal, at most a
    // heartbeat before the kill; the next sweep of either survivor is at most
    // a heartbeat after it expires.
    const bound = LEASE_MS + HEARTBEAT_MS + MARGIN_MS;
    for (const member of [b, c]) {
      const at = await arrival(member, departureOf(a), bound);
      expect(at).toBeDefined();
      expect(at! - killed).toBeLessThanOrEqual(bound);
    }
    // Both survivors keep sweeping; neither announces it again.
    await Bun.sleep(4 * HEARTBEAT_MS);
    for (const member of [b, c])
      expect(member.received.filter(departureOf(a))).toHaveLength(1);
    expect(await claimOf(a)).toEqual({
      serverId: null,
      socketGeneration: null,
    });
    expect(
      await database.prisma.worker.count({
        where: { serverId: doomed.serverId },
      }),
    ).toBe(0);

    // A frame for the dead worker's peer is not queued for anyone: its claim
    // is gone, and the sender has already been told the peer is offline.
    b.send(candidateFrame(b, a, room.roomId as string, "after-departure"));
    await Bun.sleep(4 * HEARTBEAT_MS);
    expect(await database.prisma.pendingSignal.count()).toBe(0);
    expect(b.ws.readyState).toBe(WebSocket.OPEN);
  }, 60_000);

  test("a worker whose LISTEN session drops keeps its claims through another worker's start and many sweeps", async () => {
    database = await freshDatabase();
    const first = await start();
    const second = await start();
    const a = await enter(first, "198.51.100.1");
    const b = await enter(second, "198.51.100.2");
    const locator = roomLocator();
    const room = await joinRoom(a, locator);
    await joinRoom(b, locator);
    const before = await claimOf(a);
    expect(before.serverId).toBe(first.serverId);

    await database.client.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1",
      [`p2party-signaling:${first.serverId}`],
    );
    // A third worker starts, as on a deploy, a scale-out or a sibling's
    // restart, and every worker sweeps for longer than two leases.
    await start();
    await Bun.sleep(2 * LEASE_MS + 2 * HEARTBEAT_MS);

    expect(await claimOf(a)).toEqual(before);
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
    expect(b.received.filter(departureOf(a))).toHaveLength(0);
    b.send(candidateFrame(b, a, room.roomId as string, "still-routed"));
    expect(
      await arrival(a, (frame) => isCandidate(frame, "still-routed"), 2_000),
    ).toBeDefined();
  }, 60_000);

  test("a worker that cannot renew fences itself: 1012 to its sockets, 503 to upgrades, and it serves again once a renewal succeeds", async () => {
    database = await freshDatabase();
    const fenced = await start();
    const other = await start();
    const a = await enter(fenced, "198.51.100.1");
    const b = await enter(other, "198.51.100.2");
    const locator = roomLocator();
    await joinRoom(a, locator);
    await joinRoom(b, locator);

    // Hold the fenced worker's row: its renewals wait on the lock and none
    // succeeds, while its own clock keeps running.
    holder = new pg.Client({ connectionString: database.url });
    await holder.connect();
    await holder.query("BEGIN");
    await holder.query(
      'SELECT 1 FROM "Worker" WHERE "serverId" = $1 FOR UPDATE',
      [fenced.serverId],
    );
    const held = Date.now();
    const closed = await Promise.race([
      a.closedAt,
      Bun.sleep(SELF_FENCE_MS + HEARTBEAT_MS + MARGIN_MS).then(() => undefined),
    ]);
    expect(closed?.code).toBe(1012);
    expect(Date.now() - held).toBeLessThanOrEqual(
      SELF_FENCE_MS + HEARTBEAT_MS + MARGIN_MS,
    );
    expect(await upgradeStatus(fenced, "198.51.100.9")).toBe(503);

    await holder.query("ROLLBACK");
    await holder.end();
    holder = undefined;
    // The next renewals retire its old claims as a fresh worker would, then
    // it serves again.
    let served: Session | undefined;
    const deadline = Date.now() + LEASE_MS + 4 * HEARTBEAT_MS + MARGIN_MS;
    while (!served && Date.now() < deadline) {
      served = await enter(fenced, "198.51.100.4").catch(async () => {
        await Bun.sleep(HEARTBEAT_MS);
        return undefined;
      });
    }
    expect(served).toBeDefined();
    expect((await claimOf(a)).serverId).toBeNull();
    // b, on the other worker, is told once that a went offline.
    expect(await arrival(b, departureOf(a), 2_000)).toBeDefined();
    await Bun.sleep(4 * HEARTBEAT_MS);
    expect(b.received.filter(departureOf(a))).toHaveLength(1);
  }, 60_000);
});

describeWithThrowawayPostgres("claims no worker row names", () => {
  test("are adopted and retired, so retention prunes the identity", async () => {
    database = await freshDatabase();
    const orphanServer = crypto.randomUUID();
    const id = "00000000-0000-4000-8000-0000000000f1";
    const old = new Date(Date.now() - 400 * 24 * 3600 * 1000);
    await database.prisma.peer.create({
      data: {
        id,
        publicKey: "f1".repeat(32),
        lastPing: BigInt(old.getTime()),
        createdAt: old,
        serverId: orphanServer,
        socketGeneration: crypto.randomUUID(),
      },
    });
    // Retention skips a row with a claim on it.
    expect(await pruneExpiredMemberships(database.prisma)).toBe(0);
    expect(await adoptOrphanedClaims(database.prisma)).toBe(1);
    await sweepExpiredWorkers(database.prisma);
    expect(
      await database.prisma.peer.findUniqueOrThrow({
        where: { id },
        select: { serverId: true },
      }),
    ).toEqual({ serverId: null });
    expect(await database.prisma.worker.count()).toBe(0);
    // Releasing the orphaned claim gives a returning member the full retention window.
    expect(await pruneExpiredMemberships(database.prisma)).toBe(0);
    expect(
      await pruneExpiredMemberships(
        database.prisma,
        Date.now() + 91 * 86_400_000,
      ),
    ).toBe(1);
  }, 30_000);
});
