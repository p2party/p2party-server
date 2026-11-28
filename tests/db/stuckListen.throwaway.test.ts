/**
 * A cross-worker hand-off never waits on the sender's LISTEN connection
 * (pubsub.ts queueForServer): the row and its wake-up are one statement on
 * the pool. Here the sender's LISTEN backend is frozen with SIGSTOP, which
 * stands in for a half-open connection that never answers.
 */
import { afterEach, expect, test } from "bun:test";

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
  measurement,
  roomLocator,
  startSignalingWorker,
  type SignalingWorker,
} from "./signalingWorker";

/**
 * Four candidates must all arrive within this many milliseconds of being
 * sent. It is under the receiver's 5-second safety poll, so they must come by
 * their wake-ups and not by polling, and far under the LISTEN connection's
 * 10-second read timeout, which each frame used to wait for in turn (the
 * review measured arrivals at 4.8, 14.8, 24.8 and 34.8 s). A healthy hand-off
 * takes milliseconds (the review measured 11 ms); the rest is room for a
 * loaded machine.
 */
const HAND_OFF_BUDGET_MS = 2_000;

let database: ThrowawayDatabase | undefined;
const workers: SignalingWorker[] = [];
let frozen: number | undefined;

afterEach(async () => {
  if (frozen !== undefined) {
    try {
      process.kill(frozen, "SIGCONT");
    } catch {
      // The backend is already gone.
    }
    frozen = undefined;
  }
  for (const worker of workers.splice(0)) await worker.stop();
  await database?.drop();
  database = undefined;
});

describeWithThrowawayPostgres(
  "a frozen LISTEN connection on the sender",
  () => {
    test("cross-worker candidates arrive within the normal budget", async () => {
      database = await freshDatabase();
      const receiving = await startSignalingWorker(database.url);
      workers.push(receiving);
      const sending = await startSignalingWorker(database.url);
      workers.push(sending);
      const a = await login(receiving, { ip: "198.51.100.1" });
      const b = await login(sending, { ip: "198.51.100.2" });
      const locator = roomLocator();
      const joined = await joinRoom(a, locator);
      expect(joined.type).toBe("roomId");
      expect((await joinRoom(b, locator)).roomId).toBe(joined.roomId);
      const roomId = joined.roomId as string;

      // The baseline, before anything is frozen.
      const before = Date.now();
      b.send(candidateFrame(b, a, roomId, "baseline"));
      const baseline = await arrival(
        a,
        (frame) => isCandidate(frame, "baseline"),
        HAND_OFF_BUDGET_MS,
      );
      expect(baseline).toBeDefined();

      const { rows } = await database.client.query<{ pid: number }>(
        "SELECT pid FROM pg_stat_activity WHERE application_name = $1",
        [`p2party-signaling:${sending.serverId}`],
      );
      expect(rows).toHaveLength(1);
      frozen = rows[0]!.pid;
      process.kill(frozen, "SIGSTOP");

      const start = Date.now();
      for (let i = 0; i < 4; i++)
        b.send(candidateFrame(b, a, roomId, `frozen-${String(i)}`));
      const arrivals: (number | undefined)[] = [];
      for (let i = 0; i < 4; i++) {
        const at = await arrival(
          a,
          (frame) => isCandidate(frame, `frozen-${String(i)}`),
          Math.max(0, start + HAND_OFF_BUDGET_MS - Date.now()),
        );
        arrivals.push(at === undefined ? undefined : at - start);
      }
      measurement(
        `stuck LISTEN: baseline ${String(baseline! - before)} ms, frozen arrivals ${JSON.stringify(arrivals)} ms`,
      );
      for (const at of arrivals) {
        expect(at).toBeDefined();
        expect(at!).toBeLessThanOrEqual(HAND_OFF_BUDGET_MS);
      }
      expect(b.ws.readyState).toBe(WebSocket.OPEN);
    }, 60_000);
  },
);
