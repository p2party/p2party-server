/**
 * A full identity table makes room (peerIdentity.ts
 * replaceInactiveIdentities): a new identity at the ceiling replaces the
 * least recently active identity that holds no live lease anywhere in the
 * fleet, is offline past the reconnect grace, is in no room and has nothing
 * queued. Real workers, MAX_PERSISTENT_IDENTITIES lowered so the table fills.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import {
  describeWithThrowawayPostgres,
  freshDatabase,
  holdRetentionForAdmissionTest,
  type ThrowawayDatabase,
} from "./throwawayPostgres";
import {
  joinRoom,
  login,
  newIdentity,
  roomLocator,
  startSignalingWorker,
  type Session,
  type SignalingWorker,
} from "./signalingWorker";

const CEILING = 30;

let database: ThrowawayDatabase | undefined;
const workers: SignalingWorker[] = [];
const sessions: Session[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  for (const worker of workers.splice(0)) await worker.stop();
  await database?.drop();
  database = undefined;
});

const start = async () => {
  const worker = await startSignalingWorker(database!.url, {
    MAX_PERSISTENT_IDENTITIES: String(CEILING),
  });
  workers.push(worker);
  return worker;
};

/**
 * Fill the table with an attacker's idle identities: no claim, in no room,
 * offline for over 90 days by the database's clock, each last login more recent
 * than `lastPing`.
 */
const fillWithIdle = async (count: number, lastPing: number) => {
  for (let i = 0; i < count; i++)
    await database!.client.query(
      `INSERT INTO "Peer" (id, "publicKey", "lastPing", "createdAt", "updatedAt")
       VALUES (gen_random_uuid(), $1, $2, (now() AT TIME ZONE 'UTC') - interval '200 days', (now() AT TIME ZONE 'UTC') - interval '91 days')`,
      [randomBytes(32).toString("hex"), lastPing - 91 * 86400000 + i],
    );
};

/** As if `peerId` went offline `days` ago, by the database's clock. */
const offlineSince = (peerId: string, days: number) =>
  database!.client.query(
    `UPDATE "Peer" SET "createdAt" = (now() AT TIME ZONE 'UTC') - interval '200 days', "lastPing" = floor(extract(epoch FROM now()) * 1000)::bigint - $2::bigint * 86400000, "updatedAt" = (now() AT TIME ZONE 'UTC') - $2::integer * interval '1 day' WHERE id = $1`,
    [peerId, days],
  );

const identities = () => database!.prisma.peer.count();
const exists = async (peerId: string) =>
  (await database!.prisma.peer.count({ where: { id: peerId } })) === 1;

describeWithThrowawayPostgres("a full identity table", () => {
  beforeEach(async () => {
    database = await freshDatabase();
    await holdRetentionForAdmissionTest(database);
  });
  test("a new honest identity logs in and joins a room when the table is full of idle identities", async () => {
    const worker = await start();
    await fillWithIdle(CEILING, Date.now() - 3_600_000);
    expect(await identities()).toBe(CEILING);

    const honest = await login(worker, { ip: "198.51.100.1" });
    sessions.push(honest);
    expect((await joinRoom(honest, roomLocator())).type).toBe("roomId");
    expect(await identities()).toBe(CEILING);
    expect(await exists(honest.id.peerId)).toBe(true);
  }, 60_000);

  test("an identity connected on another worker is never removed by a flood of new ones, and one removed while offline registers again and rejoins the room it had left", async () => {
    const flooded = await start();
    const other = await start();
    // Both honest identities log in before the flood, so their last logins
    // are the oldest of all: without the lease rule, they would go first.
    const connected = await login(other, { ip: "198.51.100.1" });
    sessions.push(connected);
    const offlineId = newIdentity();
    const offline = await login(flooded, { id: offlineId, ip: "198.51.100.2" });
    const locator = roomLocator();
    const room = await joinRoom(offline, locator);
    expect(room.type).toBe("roomId");
    // It leaves its room (the app keeps it open, to rejoin later) and goes
    // offline for longer than the reconnect grace.
    offline.send({
      type: "leaveRoom",
      fromPeerId: offlineId.peerId,
      roomLocator: locator,
      roomLeaveId: crypto.randomUUID(),
      protocolVersion: 5,
    });
    await offline.next("roomLeft");
    offline.close();
    await offline.closedAt;
    await Bun.sleep(300);
    await offlineSince(offlineId.peerId, 95);
    await fillWithIdle(CEILING - 2, Date.now());
    expect(await identities()).toBe(CEILING);

    // The flood: new identities from many sources, each at the ceiling.
    // Each closes and then counts as offline past the grace, so the next one
    // may replace it.
    for (let i = 0; i < CEILING + 5; i++) {
      const attacker = await login(flooded, { ip: `10.${String(i + 1)}.0.1` });
      attacker.close();
      await attacker.closedAt;
      await Bun.sleep(50);
      await offlineSince(attacker.id.peerId, 91);
    }
    expect(await identities()).toBeLessThanOrEqual(CEILING);
    expect(await exists(connected.id.peerId)).toBe(true);
    expect(connected.ws.readyState).toBe(WebSocket.OPEN);
    // The offline identity was pushed out ...
    expect(await exists(offlineId.peerId)).toBe(false);

    // ... and at its next login it registers again and rejoins its room,
    // as the SDK does after every reconnect.
    const back = await login(flooded, { id: offlineId, ip: "198.51.100.2" });
    sessions.push(back);
    expect(await exists(offlineId.peerId)).toBe(true);
    const rejoined = await joinRoom(back, locator);
    expect(rejoined).toMatchObject({ type: "roomId", roomId: room.roomId });
    expect(await exists(connected.id.peerId)).toBe(true);
  }, 120_000);
});
