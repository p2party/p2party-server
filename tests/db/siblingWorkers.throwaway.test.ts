/**
 * Signaling processes of one host share SIGNALING_SIBLING_DIR and hand each
 * other frames over local Unix sockets (src/siblings.ts, src/pubsub.ts), so
 * a pair split between them is served without a PendingSignal row. Session
 * fencing stays PostgreSQL's: a newer session on one sibling replaces the
 * older one on the other at once. SIGNALING_WORKERS=N starts N such
 * processes on one port (src/signalingWorkers.ts).
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";

import {
  arrival,
  candidateFrame,
  eventually,
  isCandidate,
  joinRoom,
  login,
  newIdentity,
  roomLocator,
  startSignalingWorker,
  type Session,
  type SignalingWorker,
} from "./signalingWorker";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";

let database: ThrowawayDatabase | undefined;
const workers: SignalingWorker[] = [];
const sessions: Session[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  for (const worker of workers.splice(0)) await worker.stop();
  await database?.drop();
  database = undefined;
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const siblingDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "p2party-sibling-workers-"));
  dirs.push(dir);
  return dir;
};

/** Count every PendingSignal row written, delivered or not. */
const countQueuedRows = async (db: ThrowawayDatabase) => {
  await db.client.query(`
    CREATE TABLE queued_rows (n integer);
    CREATE FUNCTION count_queued_row() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO queued_rows VALUES (1); RETURN NULL; END $$;
    CREATE TRIGGER count_queued_row AFTER INSERT ON "PendingSignal"
      FOR EACH ROW EXECUTE FUNCTION count_queued_row();`);
  return async () =>
    Number(
      (await db.client.query("SELECT count(*) AS n FROM queued_rows")).rows[0]
        .n,
    );
};

describeWithThrowawayPostgres("sibling signaling processes", () => {
  test("relay frames, introductions and replacements between siblings without a queued row", async () => {
    database = await freshDatabase();
    const queued = await countQueuedRows(database);
    const dir = siblingDir();
    const a = await startSignalingWorker(database.url, {
      SIGNALING_SIBLING_DIR: dir,
    });
    workers.push(a);
    const b = await startSignalingWorker(database.url, {
      SIGNALING_SIBLING_DIR: dir,
    });
    workers.push(b);
    await eventually(
      () => readdirSync(dir).filter((f) => f.endsWith(".sock")).length === 2,
      5_000,
      "both siblings listening",
    );

    const alice = await login(a, { ip: "198.51.100.1" });
    const bob = await login(b, { ip: "198.51.100.2", id: newIdentity() });
    sessions.push(alice, bob);
    const room = roomLocator();
    const roomId = (await joinRoom(alice, room)).roomId as string;
    expect((await joinRoom(bob, room)).roomId).toBe(roomId);

    // An introduction from a peers request reaches the member on the sibling.
    alice.send({
      type: "peers",
      fromPeerId: alice.id.peerId,
      roomId,
      rosterRequestId: crypto.randomUUID(),
      protocolVersion: 7,
    });
    const introduced = await bob.next("peerConnection");
    expect((introduced.peer as { id: string }).id).toBe(alice.id.peerId);

    // Relayed frames both ways, in order.
    for (let i = 0; i < 20; i++) {
      alice.send(candidateFrame(alice, bob, roomId, `a${String(i)}`));
      bob.send(candidateFrame(bob, alice, roomId, `b${String(i)}`));
    }
    expect(
      await arrival(bob, (f) => isCandidate(f, "a19"), 5_000),
    ).toBeDefined();
    expect(
      await arrival(alice, (f) => isCandidate(f, "b19"), 5_000),
    ).toBeDefined();
    const order = bob.received
      .filter((f) => f.type === "candidate")
      .map((f) => (f.candidate as { candidate: string }).candidate);
    expect(order).toEqual(
      Array.from({ length: 20 }, (_, i) => `candidate:a${String(i)}`),
    );
    expect(await queued()).toBe(0);

    // Bob's identity logs in on Alice's process: the newer session replaces
    // the older one on the sibling at once.
    const started = Date.now();
    const bobAgain = await login(a, { ip: "198.51.100.3", id: bob.id });
    sessions.push(bobAgain);
    const replaced = await bob.closedAt;
    expect(replaced.code).toBe(1008);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await queued()).toBe(0);

    // The rejoined session relays to Alice on the same process again.
    expect((await joinRoom(bobAgain, room)).roomId).toBe(roomId);
    bobAgain.send(candidateFrame(bobAgain, alice, roomId, "again"));
    expect(
      await arrival(alice, (f) => isCandidate(f, "again"), 5_000),
    ).toBeDefined();
  }, 60_000);

  test("a room filled through two siblings at once admits exactly its capacity", async () => {
    database = await freshDatabase();
    const dir = siblingDir();
    const settings = { SIGNALING_SIBLING_DIR: dir, MAX_PEERS_PER_ROOM: "5" };
    const a = await startSignalingWorker(database.url, settings);
    workers.push(a);
    const b = await startSignalingWorker(database.url, settings);
    workers.push(b);
    const members = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        login(i % 2 ? b : a, { ip: `198.51.${String(110 + i)}.1` }),
      ),
    );
    sessions.push(...members);
    const room = roomLocator();
    const answers = await Promise.all(
      members.map((member) => joinRoom(member, room)),
    );
    expect(answers.filter((answer) => answer.type === "roomId")).toHaveLength(
      5,
    );
    const { rows } = await database.client.query(
      'SELECT count(*)::int AS n FROM "_PeerRooms"',
    );
    expect(rows[0].n).toBe(5);
  }, 60_000);

  test("SIGNALING_WORKERS=2 runs two processes on one port that answer as one service", async () => {
    database = await freshDatabase();
    const service = await startSignalingWorker(database.url, {
      SIGNALING_WORKERS: "2",
    });
    workers.push(service);
    const children = () =>
      Bun.spawnSync(["pgrep", "-P", String(service.process.pid)])
        .stdout.toString()
        .trim()
        .split("\n")
        .filter(Boolean);
    await eventually(() => children().length === 1, 15_000, "second worker");
    const serverIds = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const health = (await (
        await fetch(`http://${service.host}/health`)
      ).json()) as { serverId: string };
      serverIds.add(health.serverId);
    }
    expect([...serverIds]).toEqual([service.serverId]);
    const session = await login(service, { ip: "198.51.100.9" });
    sessions.push(session);
    expect((await joinRoom(session, roomLocator())).type).toBe("roomId");

    // A worker that exits is started again.
    const [first] = children();
    process.kill(Number(first), "SIGKILL");
    await eventually(
      () => children().length === 1 && children()[0] !== first,
      15_000,
      "worker restarted",
    );

    // Stopping the service stops every worker.
    const remaining = children();
    service.process.kill("SIGTERM");
    await service.process.exited;
    await eventually(
      () =>
        remaining.every(
          (pid) => Bun.spawnSync(["kill", "-0", pid]).exitCode !== 0,
        ),
      10_000,
      "workers stopped",
    );
    workers.splice(workers.indexOf(service), 1);
  }, 60_000);
});
