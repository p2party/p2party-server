import { describe, expect, spyOn, test } from "bun:test";

import {
  PENDING_SIGNAL_MAX_AGE_MS,
  PENDING_SIGNAL_SWEEP_BATCH,
  PENDING_SIGNAL_SWEEP_MAX_BATCHES,
  SERVER_ID,
  routingSessionName,
  startRoutingMaintenance,
  sweepStalePendingSignals,
} from "../src/pubsub";

const DEAD = "11111111-1111-4111-8111-111111111111";
const LIVE = "22222222-2222-4222-8222-222222222222";

interface PeerRow {
  id: string;
  serverId: string | null;
}
interface SignalRow {
  id: string;
  createdAt: Date;
  targetServerId: string;
  targetPeerId: string;
  payload: string;
}

/**
 * An in-memory stand-in for the two Prisma delegates the routing code uses.
 * It implements exactly the queries the code sends and throws on anything
 * else, so an unexpected query shape fails the test instead of matching every
 * row. A findMany without a bounded `take` throws too: no routing query may
 * load every row. Each delete statement's size is recorded.
 */
const routingStore = (
  peers: PeerRow[],
  signals: SignalRow[],
  deleteSizes: number[] = [],
) => {
  const keysOnly = (value: object, allowed: string[]) => {
    for (const key of Object.keys(value))
      if (!allowed.includes(key)) throw new Error(`unexpected filter ${key}`);
  };
  const signalMatches = (
    row: SignalRow,
    where: {
      id?: { in: string[] };
      createdAt?: { lt: Date };
      targetServerId?: { in: string[] };
    },
  ) => {
    keysOnly(where, ["id", "createdAt", "targetServerId"]);
    if (where.id) keysOnly(where.id, ["in"]);
    if (where.createdAt) keysOnly(where.createdAt, ["lt"]);
    if (where.targetServerId) keysOnly(where.targetServerId, ["in"]);
    return (
      (where.id === undefined || where.id.in.includes(row.id)) &&
      (where.createdAt === undefined ||
        row.createdAt.getTime() < where.createdAt.lt.getTime()) &&
      (where.targetServerId === undefined ||
        where.targetServerId.in.includes(row.targetServerId))
    );
  };
  return {
    peer: {
      groupBy: async (args: unknown) => {
        expect(args).toEqual({
          by: ["serverId"],
          where: { serverId: { not: null } },
        });
        return [
          ...new Set(peers.map((p) => p.serverId).filter((id) => id !== null)),
        ].map((serverId) => ({ serverId }));
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { serverId: { in: string[] } };
        data: { serverId: null; socketGeneration: null };
      }) => {
        keysOnly(where, ["serverId"]);
        keysOnly(where.serverId, ["in"]);
        expect(data).toEqual({ serverId: null, socketGeneration: null });
        let count = 0;
        for (const peer of peers)
          if (
            peer.serverId !== null &&
            where.serverId.in.includes(peer.serverId)
          ) {
            peer.serverId = null;
            count++;
          }
        return { count };
      },
    },
    pendingSignal: {
      groupBy: async (args: unknown) => {
        expect(args).toEqual({ by: ["targetServerId"] });
        return [...new Set(signals.map((s) => s.targetServerId))].map(
          (targetServerId) => ({ targetServerId }),
        );
      },
      findMany: async (args: {
        where: { createdAt: { lt: Date } };
        select: { id: true };
        orderBy: { createdAt: "asc" };
        take: number;
      }) => {
        keysOnly(args, ["where", "select", "orderBy", "take"]);
        expect(args.select).toEqual({ id: true });
        expect(args.orderBy).toEqual({ createdAt: "asc" });
        if (!(args.take > 0 && args.take <= 1_000))
          throw new Error(`unbounded findMany (take ${String(args.take)})`);
        return signals
          .filter((row) => signalMatches(row, args.where))
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
          .slice(0, args.take)
          .map(({ id }) => ({ id }));
      },
      deleteMany: async ({
        where,
      }: {
        where: Parameters<typeof signalMatches>[1];
      }) => {
        const before = signals.length;
        const kept = signals.filter((row) => !signalMatches(row, where));
        signals.splice(0, signals.length, ...kept);
        deleteSizes.push(before - kept.length);
        return { count: before - kept.length };
      },
    },
  } as never;
};

const signal = (
  id: string,
  targetServerId: string,
  createdAt: number,
): SignalRow => ({
  id,
  createdAt: new Date(createdAt),
  targetServerId,
  targetPeerId: "00000000-0000-4000-8000-0000000000aa",
  payload: '{"type":"candidate"}',
});

describe("routing state retention", () => {
  test("pending signals older than 120 s are swept", async () => {
    const now = 1_800_000_000_000;
    const signals = [
      signal("fresh-self", SERVER_ID, now),
      signal("119s-live", LIVE, now - 119_000),
      signal("exactly-120s", SERVER_ID, now - 120_000),
      signal("121s-live", LIVE, now - 121_000),
      signal("week-old-dead", DEAD, now - 7 * 86_400_000),
    ];
    const store = routingStore([], signals);

    expect(PENDING_SIGNAL_MAX_AGE_MS).toBe(120_000);
    expect(await sweepStalePendingSignals(store, now)).toBe(2);
    // Whatever server a row is addressed to, it does not outlive 120 s.
    expect(signals.map(({ id }) => id)).toEqual([
      "fresh-self",
      "119s-live",
      "exactly-120s",
    ]);

    // The periodic sweep: run the scheduled task at later instants.
    let clock = now;
    let task: (() => Promise<void>) | undefined;
    let period = 0;
    const timer = startRoutingMaintenance(
      async () => {
        await sweepStalePendingSignals(store, clock);
      },
      (run, ms) => {
        task = run;
        period = ms;
        return 0 as never;
      },
    );
    await Bun.sleep(0);
    expect(timer).toBe(0 as never);
    // A row therefore lives at most twice the maximum age.
    expect(period).toBeGreaterThan(0);
    expect(period).toBeLessThanOrEqual(PENDING_SIGNAL_MAX_AGE_MS);
    clock = now + period;
    await task!();
    // The 119 s row passed 120 s one period later; the fresh one has not.
    expect(signals.map(({ id }) => id)).toEqual(["fresh-self"]);
    clock = now + 120_001;
    await task!();
    expect(signals).toEqual([]);
  });

  test("startup cleanup returns immediately and the next scheduled pass retries a timeout", async () => {
    let attempts = 0;
    let rejectFirst!: (error: Error) => void;
    let tick!: () => Promise<void>;
    const failed = spyOn(console, "error").mockImplementation(() => {});
    try {
      const timer = startRoutingMaintenance(
        async () => {
          attempts++;
          if (attempts === 1)
            await new Promise<void>((_, reject) => {
              rejectFirst = reject;
            });
        },
        (run) => {
          tick = run;
          return 1 as never;
        },
      );
      expect(timer).toBe(1 as never);
      await tick();
      expect(attempts).toBe(1);
      rejectFirst(new Error("query timeout"));
      await Bun.sleep(0);
      await tick();
      expect(attempts).toBe(2);
      expect(failed).toHaveBeenCalledTimes(1);
    } finally {
      failed.mockRestore();
    }
  });

  test("the sweep deletes in bounded batches, oldest first", async () => {
    const now = 1_800_000_000_000;
    const stale = 2 * PENDING_SIGNAL_SWEEP_BATCH + 500;
    const signals = [
      ...Array.from({ length: stale }, (_, i) =>
        signal(`stale-${String(i)}`, i % 2 ? DEAD : LIVE, now - 121_000 - i),
      ),
      signal("fresh", LIVE, now),
    ];
    const deleteSizes: number[] = [];
    expect(
      await sweepStalePendingSignals(
        routingStore([], signals, deleteSizes),
        now,
      ),
    ).toBe(stale);
    expect(signals.map(({ id }) => id)).toEqual(["fresh"]);
    // Three statements, none larger than one batch.
    expect(deleteSizes).toEqual([
      PENDING_SIGNAL_SWEEP_BATCH,
      PENDING_SIGNAL_SWEEP_BATCH,
      500,
    ]);

    // A backlog larger than one run is drained over several runs, each run
    // bounded at PENDING_SIGNAL_SWEEP_MAX_BATCHES statements.
    const backlog =
      PENDING_SIGNAL_SWEEP_MAX_BATCHES * PENDING_SIGNAL_SWEEP_BATCH + 7;
    const big = Array.from({ length: backlog }, (_, i) =>
      signal(`old-${String(i)}`, DEAD, now - 200_000 - i),
    );
    const sizes: number[] = [];
    const store = routingStore([], big, sizes);
    expect(await sweepStalePendingSignals(store, now)).toBe(
      PENDING_SIGNAL_SWEEP_MAX_BATCHES * PENDING_SIGNAL_SWEEP_BATCH,
    );
    expect(sizes).toHaveLength(PENDING_SIGNAL_SWEEP_MAX_BATCHES);
    // The oldest went first.
    expect(big.map(({ id }) => id).sort()).toEqual(
      Array.from({ length: 7 }, (_, i) => `old-${String(i)}`).sort(),
    );
    expect(await sweepStalePendingSignals(store, now)).toBe(7);
    expect(big).toEqual([]);
  });

  test("a routing session name fits PostgreSQL's application_name limit", () => {
    // NAMEDATALEN - 1: a longer name would be truncated and never match.
    expect(
      Buffer.byteLength(routingSessionName(SERVER_ID)),
    ).toBeLessThanOrEqual(63);
    expect(routingSessionName(SERVER_ID)).toEndWith(SERVER_ID);
  });
});
