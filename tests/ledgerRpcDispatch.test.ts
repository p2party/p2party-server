/**
 * Dispatch slots of the ledger RPC: configuration answers take none, the
 * rest are limited per source, aggregate and coarse prefix, wait fairly when
 * the total is busy, and give their slot back at a deadline. In memory, with
 * a store whose reads take a few milliseconds, as an indexed read does.
 */
import { expect, test } from "bun:test";

import { ledgerRpc } from "../src/ledger/rpc";
import { LedgerStore } from "../src/ledger/store";

const post = (body: object) =>
  new Request("http://localhost/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const head = () => post({ jsonrpc: "2.0", id: 1, method: "demos_getHead" });
const chainId = () => post({ jsonrpc: "2.0", id: 1, method: "eth_chainId" });
const unit = (tag: string) =>
  post({
    jsonrpc: "2.0",
    id: 1,
    method: "demos_getUnit",
    params: ["0x" + tag.padStart(128, "0")],
  });
const config = { rpcChainId: 77, corsOrigins: [], chainId: "0x01" };

/** A store whose reads each take `ms`. */
const timedStore = (ms: number) =>
  ({
    config,
    head: async () => {
      await Bun.sleep(ms);
      return { chainId: "0x01", height: "0x3" };
    },
  }) as unknown as LedgerStore;

type Handle = ReturnType<typeof ledgerRpc>;
interface Source {
  source: string;
  aggregate: string;
  coarse: string;
}

/**
 * Each source keeps three reads outstanding, all a source can have queued
 * (two dispatched and one waiting), re-sending each as soon as it is
 * answered, until `until`. After an answer it yields for a millisecond, as
 * a network round trip would.
 */
const flood = (handle: Handle, sources: readonly Source[], until: number) =>
  Promise.all(
    sources.flatMap(({ source, aggregate, coarse }) =>
      Array.from({ length: 3 }, async () => {
        while (Date.now() < until) {
          await handle(head(), source, aggregate, coarse);
          await Bun.sleep(1);
        }
      }),
    ),
  );

/** Time and status of one request. */
const timed = async (response: Promise<Response>) => {
  const started = performance.now();
  const { status } = await response;
  return { status, ms: performance.now() - started };
};

const sourcesOf = (coarse: number, aggregates: number, perAggregate: number) =>
  Array.from({ length: coarse }, (_, c) =>
    Array.from({ length: aggregates }, (_, a) =>
      Array.from({ length: perAggregate }, (_, s) => ({
        source: `c${String(c)}.a${String(a)}.s${String(s)}`,
        aggregate: `c${String(c)}.a${String(a)}`,
        coarse: `c${String(c)}`,
      })),
    ),
  ).flat(2);

test("while four sources in one aggregate, then sixteen in one coarse prefix, then sources in four coarse prefixes flood reads, another source's read is answered within a second and eth_chainId at once", async () => {
  const handle = ledgerRpc(timedStore(5));
  const honest = { source: "h", aggregate: "h", coarse: "h" };
  for (const [label, sources] of [
    ["four sources in one aggregate", sourcesOf(1, 1, 4)],
    [
      "sixteen sources in four aggregates of one coarse prefix",
      sourcesOf(1, 4, 4),
    ],
    ["sixty-four sources in four coarse prefixes", sourcesOf(4, 4, 4)],
  ] as const) {
    const until = Date.now() + 10_000;
    const flooding = flood(handle, sources, until);
    await Bun.sleep(200);
    let probes = 0;
    while (Date.now() < until - 300) {
      const read = await timed(
        handle(head(), honest.source, honest.aggregate, honest.coarse),
      );
      expect(`${label}: read ${String(read.status)}`).toBe(
        `${label}: read 200`,
      );
      expect(read.ms).toBeLessThan(1000);
      const flooder = sources[probes % sources.length]!;
      for (const from of [honest, flooder]) {
        const answer = await timed(
          handle(chainId(), from.source, from.aggregate, from.coarse),
        );
        expect(`${label}: eth_chainId ${String(answer.status)}`).toBe(
          `${label}: eth_chainId 200`,
        );
        expect(answer.ms).toBeLessThan(100);
      }
      probes++;
      await Bun.sleep(200);
    }
    await flooding;
    expect(probes).toBeGreaterThan(20);
  }
}, 60_000);

test("with every slot held, the next freed slot goes to a waiting source that holds none, ahead of a flooding source's earlier waiter", async () => {
  // demos_getUnit reads wait on a gate per tag, so each holder is released
  // by name.
  const gates = new Map<string, () => void>();
  const handle = ledgerRpc({
    config,
    unit: (id: Buffer) =>
      new Promise((done) => {
        gates.set(id.toString("hex").replace(/^0+/, ""), () => {
          done(null);
        });
      }),
  } as unknown as LedgerStore);
  const at = (name: string) => [name, `agg-${name}`, `coarse-${name}`] as const;
  const answered: string[] = [];
  const send = (tag: string, name: string) =>
    handle(unit(tag), ...at(name)).then((response) => {
      answered.push(`${tag} ${String(response.status)}`);
      return response;
    });
  // The flooder holds one slot; four others hold the remaining seven.
  const holders = [
    send("f1", "flooder"),
    ...["a", "b", "c"].flatMap((name) => [
      send(`${name}1`, name),
      send(`${name}2`, name),
    ]),
    send("d1", "d"),
  ];
  await Bun.sleep(20);
  expect(gates.size).toBe(8);
  // The flooder asks again first, then a source holding nothing.
  const flooderWaits = send("f2", "flooder");
  await Bun.sleep(5);
  const honestWaits = send("e1", "honest");
  await Bun.sleep(20);
  expect(answered).toEqual([]);
  // One of another source's slots frees: it goes to the honest source.
  gates.get("a1")!();
  await Bun.sleep(20);
  expect(gates.has("e1")).toBe(true);
  expect(gates.has("f2")).toBe(false);
  // Served most recently loses a tie: a newcomer queues, then the flooder's
  // slot frees, so the flooder holds none either; the newcomer goes first
  // although the flooder's waiter came earlier.
  const second = send("9a", "newcomer");
  await Bun.sleep(5);
  gates.get("f1")!();
  await Bun.sleep(20);
  expect(gates.has("9a")).toBe(true);
  expect(gates.has("f2")).toBe(false);
  gates.get("b1")!();
  await Bun.sleep(20);
  expect(gates.has("f2")).toBe(true);
  for (const release of gates.values()) release();
  for (const response of await Promise.all([
    ...holders,
    flooderWaits,
    honestWaits,
    second,
  ]))
    expect(response.status).toBe(200);
});

test("a batch whose calls stall gives its slot back at the deadline and starts no further call", async () => {
  let started = 0;
  let stall = true;
  const handle = ledgerRpc({
    config,
    unit: async () => {
      started++;
      if (stall) await new Promise(() => {});
      return null;
    },
  } as unknown as LedgerStore);
  const batch = post(
    Array.from({ length: 8 }, (_, i) => ({
      jsonrpc: "2.0",
      id: i,
      method: "demos_getUnit",
      params: ["0x" + "ab".repeat(64)],
    })) as unknown as object,
  );
  const begun = performance.now();
  const outcome = await Promise.race([
    handle(batch, "s").then((response) => ({
      status: response.status,
      retry: response.headers.get("retry-after"),
      ms: performance.now() - begun,
    })),
    Bun.sleep(7000).then(() => "no answer within 7 s"),
  ]);
  expect(outcome).toMatchObject({ status: 503, retry: "1" });
  expect((outcome as { ms: number }).ms).toBeGreaterThan(3900);
  expect((outcome as { ms: number }).ms).toBeLessThan(5000);
  expect(started).toBe(1);
  // The slot is back: the same source's next two reads are dispatched at once.
  stall = false;
  for (const response of await Promise.all([
    handle(unit("ab"), "s"),
    handle(unit("ab"), "s"),
  ]))
    expect(response.status).toBe(200);
  expect(started).toBe(3);
}, 15_000);

test("a request that waits past the bound answers 429 with Retry-After", async () => {
  const handle = ledgerRpc({
    config,
    head: () => new Promise(() => {}),
  } as unknown as LedgerStore);
  // Eight holders stall until the deadline; nine wait behind them, and the
  // deadline frees only eight slots before the ninth's wait ends.
  for (let i = 0; i < 8; i++) void handle(head(), `held${String(i)}`);
  await Bun.sleep(20);
  for (let i = 0; i < 8; i++) void handle(head(), `waits${String(i)}`);
  await Bun.sleep(20);
  const begun = performance.now();
  const response = await handle(head(), "last");
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("1");
  expect(performance.now() - begun).toBeGreaterThan(4400);
}, 15_000);

test("through the handler: 96 flooding prefixes asking again at once, more than slots plus queue, and an honest source reading every 250 ms is never refused", async () => {
  const handle = ledgerRpc(timedStore(5));
  const flooders = sourcesOf(96, 1, 1);
  let stop = false;
  // Each keeps three reads outstanding and asks again as soon as one is
  // answered, refused or not, yielding to the event loop in between.
  const lanes = flooders.flatMap(({ source, aggregate, coarse }) =>
    Array.from({ length: 3 }, async () => {
      while (!stop) {
        await handle(head(), source, aggregate, coarse);
        await new Promise((resolve) => setImmediate(resolve));
      }
    }),
  );
  // Past the flood's first round, when its prefixes have been served once.
  await Bun.sleep(1000);
  const latencies: number[] = [];
  const statuses = new Map<number, number>();
  for (let i = 0; i < 100; i++) {
    const read = await timed(handle(head(), "h", "h", "h"));
    statuses.set(read.status, (statuses.get(read.status) ?? 0) + 1);
    latencies.push(read.ms);
    // Its fair share is 97 * t / 8: 61 ms at the store's 5 ms, and still
    // under 250 ms with calls slowed to 20 ms by a loaded machine.
    await Bun.sleep(250);
  }
  stop = true;
  await Promise.all(lanes);
  expect(Object.fromEntries(statuses)).toEqual({ 200: 100 });
  // Two calls of 5 ms, and room for an event loop busy with 288 lanes.
  expect(Math.max(...latencies)).toBeLessThan(100);
}, 60_000);

test("a disconnected waiter frees its queue place without taking a dispatch slot", async () => {
  const { DispatchSlots } = await import("../src/ledger/rpc");
  const slots = new DispatchSlots({ limit: 1, waitingLimit: 1 });
  const active = ["active", "a", "A"] as const;
  const waiting = ["waiting", "b", "B"] as const;
  expect(await slots.acquire(active)).toBe(true);
  const controller = new AbortController();
  const first = slots.acquire(waiting, controller.signal);
  controller.abort();
  expect(await first).toBe(false);
  const second = slots.acquire(waiting);
  slots.release(active);
  expect(await second).toBe(true);
  slots.release(waiting);
});

test("a cancelled submission stops at the lookup before verifying or changing ledger state", async () => {
  const controller = new AbortController();
  const reason = new Error("caller disconnected");
  let reads = 0;
  const store: LedgerStore = Object.create(LedgerStore.prototype);
  Object.defineProperty(store, "pool", {
    value: {
      query: async () => {
        reads++;
        controller.abort(reason);
        return { rows: [] };
      },
    },
  });
  await expect(
    store.submit(Buffer.alloc(98), undefined, controller.signal),
  ).rejects.toBe(reason);
  await expect(
    store.submit(Buffer.alloc(98), undefined, controller.signal),
  ).rejects.toBe(reason);
  expect(reads).toBe(1);
});
