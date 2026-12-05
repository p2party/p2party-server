/**
 * A full accounting table never locks new sources out. A real worker on a
 * throwaway database with its tables scaled down by configuration; clients
 * stand in for sources through X-Real-IP (signalingWorker.ts).
 */
import { afterAll, beforeAll, expect, test } from "bun:test";

import { admissionLimits } from "../../src/utils/admission";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";
import {
  openDoor,
  login,
  roomLocator,
  startSignalingWorker,
  upgradeStatus,
  type SignalingWorker,
} from "./signalingWorker";

const TRACKED = 200;

let database: ThrowawayDatabase | undefined;
let worker: SignalingWorker | undefined;
beforeAll(async () => {
  database = await freshDatabase();
  worker = await startSignalingWorker(database.url, {
    MAX_TRACKED_ADDRESSES: String(TRACKED),
  });
});
afterAll(async () => {
  await worker?.stop();
  await database?.drop();
});

/** Upgrade attempts from `ips`, fifty at a time; their statuses. */
const flood = async (ips: readonly string[]): Promise<number[]> => {
  const statuses: number[] = [];
  for (let i = 0; i < ips.length; i += 50)
    statuses.push(
      ...(await Promise.all(
        ips.slice(i, i + 50).map((ip) => upgradeStatus(worker!, ip)),
      )),
    );
  return statuses;
};

describeWithThrowawayPostgres("full accounting tables", () => {
  test("with the address and aggregate tables full, a never-seen source logs in and joins a room, and tracked sources keep their limits", async () => {
    // A tracked source spends its attempts before the flood. Only admitted
    // attempts count, so one refused while its 32 sockets are still open
    // is tried again once they close.
    let admitted = 0;
    const deadline = Date.now() + 20_000;
    while (admitted < admissionLimits.attemptsPerIpPerMinute) {
      expect(Date.now()).toBeLessThan(deadline);
      if ((await upgradeStatus(worker!, "192.0.2.7")) === 101) admitted++;
      else await Bun.sleep(100);
    }
    await Bun.sleep(500);
    expect(await upgradeStatus(worker!, "192.0.2.7")).toBe(429);

    // Fill the address table: 8 IPv6 /48s, 60 fresh /64s each, every one
    // within its aggregate's attempt budget.
    const addresses = await flood(
      Array.from(
        { length: 8 * 60 },
        (_, i) =>
          `2001:db8:${(i % 8).toString(16)}:${Math.floor(i / 8).toString(16)}::1`,
      ),
    );
    expect(addresses.filter((status) => status === 101).length).toBe(480);
    // Fill the aggregate table from the same /32: one attempt from each of
    // 300 more of its /48s.
    const aggregates = await flood(
      Array.from(
        { length: 300 },
        (_, i) => `2001:db8:${(0x100 + i).toString(16)}::1`,
      ),
    );
    expect(aggregates.every((status) => status === 101)).toBe(true);

    // Never seen: its /24 and its address have no entry, and fit none.
    const fresh = await login(worker!, { ip: "203.0.113.77" });
    expect((await openDoor(worker!.host, fresh)).type).toBe("doorOpened");
    fresh.close();
    // Never seen, in a tracked /24: counted on that /24 alone.
    const neighbour = await login(worker!, { ip: "192.0.2.99" });
    expect((await openDoor(worker!.host, neighbour)).type).toBe("doorOpened");
    neighbour.close();

    // No entry was evicted, so no budget was reset.
    expect(await upgradeStatus(worker!, "192.0.2.7")).toBe(429);
  }, 120_000);
});
