/**
 * Door mode between hosts: two signaling servers on separate ports that
 * share one database and no sibling directory, as two hosts of one
 * operator would. The door table is the one authority; a knock on one
 * server reaches a holder on the other through a "DoorSignal" row and a
 * NOTIFY, and so does every frame. When the holder's server dies, its door
 * turns into a grace once its rows go stale, and only the holder's key can
 * reclaim it then.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";

import {
  startSignalingWorker,
  type SignalingWorker,
} from "../db/signalingWorker";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "../db/throwawayPostgres";
import {
  arrive,
  doorLogin,
  newDoorKey,
  newLocator,
  openDoor,
  serveDoor,
  type DoorSession,
} from "./doorClient";

let database: ThrowawayDatabase | undefined;
const servers: SignalingWorker[] = [];
const sessions: DoorSession[] = [];
let next = 1;
const ip = () => `10.30.${String(next++)}.1`;
const on = async (server: SignalingWorker, address = ip()) => {
  const session = await doorLogin(server, { ip: address });
  sessions.push(session);
  return session;
};
const SECRET = { DOOR_TAG_SECRET: "a door tag secret both hosts share!" };

describeWithThrowawayPostgres("door mode across hosts", () => {
  beforeAll(async () => {
    database = await freshDatabase();
    for (let i = 0; i < 2; i++)
      servers.push(await startSignalingWorker(database.url, SECRET));
  }, 60_000);
  afterAll(async () => {
    for (const session of sessions.splice(0)) session.close();
    for (const server of servers.splice(0)) await server.stop();
    await database?.drop();
  });

  test("a knock on one host reaches the holder on the other, without a sibling link", async () => {
    const [a, b] = servers as [SignalingWorker, SignalingWorker];
    const holder = await on(a);
    const locator = newLocator();
    expect((await openDoor(holder, locator, newDoorKey())).type).toBe(
      "doorOpened",
    );
    const door = serveDoor(holder, "5555");
    expect((await arrive(await on(b), locator, "5555")).kind).toBe("admitted");
    // A wrong PIN across hosts: refused, and counted on the arrival's host.
    const guesser = await on(b);
    for (let i = 0; i < 3; i++)
      expect((await arrive(guesser, locator, "0000")).kind).toBe("refused");
    expect((await arrive(guesser, locator, "5555")).kind).toBe("busy");
    door.stop();
    // Every frame went through the database, and none was left there.
    const { rows } = await database!.client.query(
      `SELECT count(*)::int AS n FROM "DoorSignal"`,
    );
    expect(rows[0].n).toBe(0);
  });

  test("finding 3: a replace on the other host tells the old holder doorReplaced through the database", async () => {
    const [a, b] = servers as [SignalingWorker, SignalingWorker];
    const locator = newLocator();
    const key = newDoorKey();
    const holder = await on(a);
    expect((await openDoor(holder, locator, key)).type).toBe("doorOpened");
    // A member the room removed still holds the door key: the server cannot
    // tell, so its replace succeeds, and the holder is told at once.
    const removed = await on(b);
    expect((await openDoor(removed, locator, key)).type).toBe("doorHeld");
    expect(
      (await openDoor(removed, locator, key, { replace: true })).type,
    ).toBe("doorOpened");
    expect(
      await holder.next((f) => f.type === "doorReplaced", 5_000),
    ).toMatchObject({ type: "doorReplaced", locator, doorKey: key.publicKey });
  });

  test("a registration race between hosts leaves one door", async () => {
    const [a, b] = servers as [SignalingWorker, SignalingWorker];
    const locator = newLocator();
    const holders = await Promise.all(
      Array.from({ length: 6 }, (_, i) => on(i % 2 ? b : a)),
    );
    const outcomes = await Promise.all(
      holders.map((holder) => openDoor(holder, locator, newDoorKey())),
    );
    expect(outcomes.filter((o) => o.type === "doorOpened")).toHaveLength(1);
    const { rows } = await database!.client.query(
      `SELECT count(*)::int AS n FROM "Door" WHERE "graceUntil" IS NULL`,
    );
    expect(rows[0].n).toBeGreaterThanOrEqual(1);
  });

  test("the holder's host dies: the door turns into a grace that only its key reclaims", async () => {
    const crashing = await startSignalingWorker(database!.url, SECRET);
    const [, b] = servers as [SignalingWorker, SignalingWorker];
    const locator = newLocator();
    const key = newDoorKey();
    const holder = await on(crashing);
    expect((await openDoor(holder, locator, key)).type).toBe("doorOpened");
    crashing.process.kill("SIGKILL");
    await crashing.process.exited;

    // Until its rows go stale the door still names the dead host: the
    // holder, reconnected elsewhere, takes it over with its key.
    const back = await on(b);
    expect((await openDoor(back, locator, key)).type).toBe("doorHeld");
    expect((await openDoor(back, locator, key, { replace: true })).type).toBe(
      "doorOpened",
    );
    let door = serveDoor(back, "7777");
    expect((await arrive(await on(servers[0]!), locator, "7777")).kind).toBe(
      "admitted",
    );
    door.stop();

    // Kill that one too: without a takeover, the sweep turns the stale
    // row into a grace (30 s without renewal, then the next 5-s sweep).
    const second = await startSignalingWorker(database!.url, SECRET);
    const again = await on(second);
    expect((await openDoor(again, locator, key, { replace: true })).type).toBe(
      "doorOpened",
    );
    second.process.kill("SIGKILL");
    await second.process.exited;
    const deadline = Date.now() + 45_000;
    for (;;) {
      const { rows } = await database!.client.query(
        `SELECT count(*)::int AS n FROM "Door" WHERE "graceUntil" IS NOT NULL`,
      );
      if (rows[0].n > 0) break;
      if (Date.now() > deadline) throw new Error("no grace after the crash");
      await Bun.sleep(500);
    }
    // In the grace another key is held off, and the holder's own key
    // opens the door with no replace.
    const squatter = await on(b);
    const held = await openDoor(squatter, locator, newDoorKey());
    expect(held.type).toBe("doorHeld");
    expect(held.doorKey).toBe(key.publicKey);
    const reclaimed = await on(servers[0]!);
    expect((await openDoor(reclaimed, locator, key)).type).toBe("doorOpened");
    door = serveDoor(reclaimed, "7777");
    expect((await arrive(await on(b), locator, "7777")).kind).toBe("admitted");
    door.stop();
  }, 90_000);
});
