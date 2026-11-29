/**
 * A full identity table makes room (peerIdentity.ts
 * replaceInactiveIdentities): a new identity at the ceiling replaces the
 * least recently active identity that holds no live lease anywhere in the
 * fleet. Real workers, MAX_PERSISTENT_IDENTITIES lowered so the table fills.
 */
import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import {
  describeWithThrowawayPostgres,
  freshDatabase,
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
 * Fill the table with an attacker's idle identities: no claim, a membership
 * each (so the memberless tier cannot prune them) and a last login more
 * recent than `after`.
 */
const fillWithIdle = async (count: number, lastPing: number) => {
  const room = await database!.prisma.room.create({
    data: { identifier: randomBytes(64).toString("hex") },
  });
  for (let i = 0; i < count; i++)
    await database!.prisma.peer.create({
      data: {
        publicKey: randomBytes(32).toString("hex"),
        lastPing: BigInt(lastPing + i),
        rooms: { connect: { id: room.id } },
      },
    });
};

const identities = () => database!.prisma.peer.count();
const exists = async (peerId: string) =>
  (await database!.prisma.peer.count({ where: { id: peerId } })) === 1;

describeWithThrowawayPostgres("a full identity table", () => {
  test("a new honest identity logs in and joins a room when the table is full of idle identities", async () => {
    database = await freshDatabase();
    const worker = await start();
    await fillWithIdle(CEILING, Date.now() - 3_600_000);
    expect(await identities()).toBe(CEILING);

    const honest = await login(worker, { ip: "198.51.100.1" });
    sessions.push(honest);
    expect((await joinRoom(honest, roomLocator())).type).toBe("roomId");
    expect(await identities()).toBe(CEILING);
    expect(await exists(honest.id.peerId)).toBe(true);
  }, 60_000);

  test("an identity connected on another worker is never removed by a flood of new ones, and one removed while offline registers again and rejoins its room", async () => {
    database = await freshDatabase();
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
    offline.close();
    await offline.closedAt;
    await fillWithIdle(CEILING - 2, Date.now());
    expect(await identities()).toBe(CEILING);

    // The flood: new identities from many sources, each at the ceiling.
    for (let i = 0; i < CEILING + 5; i++) {
      const attacker = await login(flooded, { ip: `10.${String(i + 1)}.0.1` });
      attacker.close();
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
