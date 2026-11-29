/**
 * Relays deliver where the target's database claim says its socket is
 * (pubsub.ts deliverByClaim), not to whichever socket this worker's
 * registry still holds: a socket replaced by a session on another worker
 * stays registered until its eviction is drained.
 */
import { afterEach, expect, test } from "bun:test";

import pg from "pg";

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
  newIdentity,
  roomLocator,
  startSignalingWorker,
  type SignalingWorker,
} from "./signalingWorker";

let database: ThrowawayDatabase | undefined;
const workers: SignalingWorker[] = [];
let holder: pg.Client | undefined;
afterEach(async () => {
  await holder?.query("ROLLBACK").catch(() => undefined);
  await holder?.end().catch(() => undefined);
  holder = undefined;
  for (const worker of workers.splice(0)) await worker.stop();
  await database?.drop();
  database = undefined;
});

describeWithThrowawayPostgres("relays follow the target's claim", () => {
  test("a frame for an identity whose new session is on another worker reaches that session, never the replaced socket still registered here", async () => {
    database = await freshDatabase();
    const first = await startSignalingWorker(database.url);
    workers.push(first);
    const second = await startSignalingWorker(database.url);
    workers.push(second);
    const target = newIdentity();
    const sender = await login(first, { ip: "198.51.100.1" });
    const older = await login(first, { id: target, ip: "198.51.100.2" });
    const locator = roomLocator();
    const room = await joinRoom(sender, locator);
    expect((await joinRoom(older, locator)).roomId).toBe(room.roomId);

    // Hold the queue: the first worker cannot hear of the replacement, so
    // the older socket stays registered and current there.
    holder = new pg.Client({ connectionString: database.url });
    await holder.connect();
    await holder.query("BEGIN");
    await holder.query('LOCK TABLE "PendingSignal" IN ACCESS EXCLUSIVE MODE');
    const newer = await login(second, { id: target, ip: "198.51.100.3" });
    sender.send(
      candidateFrame(sender, newer, room.roomId as string, "for-the-newer"),
    );
    // Long enough for a local delivery to have happened.
    await Bun.sleep(500);
    expect(older.received.some((f) => isCandidate(f, "for-the-newer"))).toBe(
      false,
    );
    await holder.query("ROLLBACK");
    await holder.end();
    holder = undefined;

    expect(
      await arrival(newer, (f) => isCandidate(f, "for-the-newer"), 5_000),
    ).toBeDefined();
    expect((await older.closedAt).code).toBe(1008);
    expect(older.received.some((f) => isCandidate(f, "for-the-newer"))).toBe(
      false,
    );
  }, 60_000);
});
