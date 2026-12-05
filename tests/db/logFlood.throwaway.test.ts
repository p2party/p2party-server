/**
 * SEC-SRV-11: floods cannot bury the log. A real worker on a throwaway
 * database with its output captured, as the audit's p6-log probe ran it.
 * Lines are counted whatever they say. Each counted kind of event is
 * reported at once the first time and then at most once a minute
 * (logCounters.ts), so one flooding socket first makes both reports; within
 * that minute a flood then writes nothing, and every line written while it
 * runs is the honest visit's.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";

import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";
import {
  openDoor,
  login,
  measurement,
  roomLocator,
  startSignalingWorker,
  type SignalingWorker,
} from "./signalingWorker";

let database: ThrowawayDatabase | undefined;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database?.drop();
});

/** Wait until the worker has written nothing for `quietMs`. */
const quiet = async (worker: SignalingWorker, quietMs = 1500) => {
  const deadline = Date.now() + 20_000;
  let seen = worker.lines.length;
  let since = Date.now();
  while (Date.now() - since < quietMs) {
    if (Date.now() > deadline) throw new Error("worker never went quiet");
    await Bun.sleep(100);
    if (worker.lines.length !== seen) {
      seen = worker.lines.length;
      since = Date.now();
    }
  }
};

/** One honest client: logs in, opens a door, leaves. */
const honestVisit = async (worker: SignalingWorker, ip: string) => {
  const session = await login(worker, { ip });
  const joined = await openDoor(worker.host, session);
  session.close();
  await session.closedAt;
  return joined.type;
};

/** `sockets` sockets that never authenticate, each sending one malformed frame. */
const flood = async (worker: SignalingWorker, sockets = 200) => {
  let closed = 0;
  for (let batch = 0; batch < Math.ceil(sockets / 20); batch++)
    await Promise.all(
      Array.from(
        { length: Math.min(20, sockets - batch * 20) },
        (_, i) =>
          new Promise<void>((resolve) => {
            const ws = new WebSocket(`ws://${worker.host}/ws`, {
              headers: { "x-real-ip": `192.0.${batch}.${100 + i}` },
            } as unknown as string[]);
            ws.onmessage = () => {
              ws.send('{"type":"room","protocolVersion":7}');
            };
            ws.onclose = () => {
              closed++;
              resolve();
            };
          }),
      ),
    );
  return closed;
};

describeWithThrowawayPostgres("log floods", () => {
  test("200 unauthenticated sockets with one bad frame each add no line within the report interval, and an honest login during them is served and writes all its lines", async () => {
    const worker = await startSignalingWorker(database!.url, {}, true);
    try {
      await quiet(worker);
      // One flooding socket makes the first report of each kind.
      let before = worker.lines.length;
      expect(await flood(worker, 1)).toBe(1);
      await quiet(worker);
      const reports = worker.lines.length - before;
      expect(reports).toBe(2);
      // What one honest visit writes on its own.
      before = worker.lines.length;
      expect(await honestVisit(worker, "198.51.100.1")).toBe("doorOpened");
      await Bun.sleep(500);
      const honestLines = worker.lines.length - before;
      expect(honestLines).toBeGreaterThan(0);
      await quiet(worker);

      before = worker.lines.length;
      const flooding = flood(worker);
      const honest = honestVisit(worker, "198.51.100.2");
      expect(await flooding).toBe(200);
      expect(await honest).toBe("doorOpened");
      await Bun.sleep(1000);
      const written = worker.lines.slice(before);
      measurement(
        `log floods: 200 sockets and one honest visit made ${String(written.length)} line(s), the visit alone ${String(honestLines)}: ${JSON.stringify(written)}`,
      );
      // Exactly the honest visit's lines: the flood added none, and none of
      // the visit's is missing.
      expect(written.length).toBe(honestLines);
    } finally {
      await worker.stop();
    }
  }, 60_000);
});
