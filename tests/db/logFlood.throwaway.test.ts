/**
 * SEC-SRV-11: floods cannot bury the log. A real worker on a throwaway
 * database with its output captured, as the audit's p6-log probe ran it.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";

import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";
import { eventually, startSignalingWorker } from "./signalingWorker";

let database: ThrowawayDatabase | undefined;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database?.drop();
});

describeWithThrowawayPostgres("log floods", () => {
  test("200 unauthenticated sockets with one bad frame each make a bounded number of lines", async () => {
    const worker = await startSignalingWorker(database!.url, {}, true);
    try {
      const before = worker.lines.length;
      let closed = 0;
      for (let batch = 0; batch < 10; batch++)
        await Promise.all(
          Array.from(
            { length: 20 },
            (_, i) =>
              new Promise<void>((resolve) => {
                const ws = new WebSocket(`ws://${worker.host}/ws`, {
                  headers: { "x-real-ip": `192.0.${batch}.${100 + i}` },
                } as unknown as string[]);
                ws.onmessage = () => {
                  ws.send('{"type":"room","protocolVersion":5}');
                };
                ws.onclose = () => {
                  closed++;
                  resolve();
                };
              }),
          ),
        );
      expect(closed).toBe(200);
      await Bun.sleep(1000);
      // The flood's lines: refused frames and closed sockets, in either
      // form. Startup and driver lines can land at any moment.
      const lines = worker.lines
        .slice(before)
        .filter((line) => /refused|disconnected|authenticat/.test(line));
      console.info(
        `log floods: 200 sockets made ${String(lines.length)} line(s): ${JSON.stringify(lines)}`,
      );
      // One report line per kind, at once, for the first event of each.
      expect(lines.length).toBeLessThanOrEqual(2);
      await eventually(
        () =>
          lines.some((line) => line.includes("closed before authenticating")),
        1000,
        "close report",
      );
    } finally {
      await worker.stop();
    }
  }, 60_000);
});
