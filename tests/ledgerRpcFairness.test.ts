/**
 * The fairness rule of the ledger RPC's dispatch slots (DispatchSlots in
 * src/ledger/rpc.ts), in virtual time: calls take a fixed time, flooding
 * sources keep as many requests outstanding as they can and ask again at
 * once, and honest sources read one at a time. The clock and the timers are
 * the simulation's, so minutes of traffic run in a moment and every bound is
 * exact.
 */
import { expect, test } from "bun:test";

import {
  DispatchSlots,
  RPC_DISPATCH_DEADLINE_MS,
  RPC_IN_FLIGHT,
  RPC_SERVED_MARKS,
  RPC_SERVED_MARK_MS,
} from "../src/ledger/rpc";

type Levels = readonly [string, string, string];

/** Events in virtual time; timers DispatchSlots sets are events too. */
class Clock {
  now = 0;
  private seq = 0;
  private heap: { at: number; seq: number; run: () => void }[] = [];
  live = 0;
  after(ms: number, run: () => void): () => void {
    let done = false;
    this.live++;
    this.push(this.now + ms, () => {
      if (done) return;
      done = true;
      this.live--;
      run();
    });
    return () => {
      if (done) return;
      done = true;
      this.live--;
    };
  }
  push(at: number, run: () => void) {
    const heap = this.heap;
    heap.push({ at, seq: this.seq++, run });
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.less(heap[parent]!, heap[i]!)) break;
      [heap[parent], heap[i]] = [heap[i]!, heap[parent]!];
      i = parent;
    }
  }
  private less(a: { at: number; seq: number }, b: { at: number; seq: number }) {
    return a.at < b.at || (a.at === b.at && a.seq < b.seq);
  }
  pop() {
    const heap = this.heap;
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length && top) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && this.less(heap[l]!, heap[m]!)) m = l;
        if (r < heap.length && this.less(heap[r]!, heap[m]!)) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i]!, heap[m]!];
        i = m;
      }
    }
    return top;
  }
  get pending() {
    return this.heap.length;
  }
}

const settled = Symbol("pending");
/** The promise's value if it has settled, otherwise `settled`. */
const peek = async <T>(promise: Promise<T>) =>
  Promise.race([promise, Promise.resolve(settled)]);
const flush = async () => {
  for (let i = 0; i < 4; i++) await null;
};

interface Party {
  levels: Levels;
  dispatched: number;
  waiting: number;
  /** Virtual time of its last grant; -Infinity before the first. */
  served: number;
}

interface Honest {
  levels: Levels;
  /** Virtual time of its first read. */
  startMs: number;
  /** Virtual time between an answer and the next read. */
  pauseMs: number;
  /** After a refusal it waits Retry-After before trying again. */
  reads: number;
  latencies: number[];
  refusals: number;
  /** Tries each read took. */
  tries: number[];
}

interface Run {
  clock: Clock;
  slots: DispatchSlots;
  callMs: number;
  flooders: Party[];
  honest: Honest[];
  /** "ordered": flooders ask best-ranked first and stop at the first refusal
   * (exact when each flooder is alone at every level); "all": every flooder
   * that wants one asks after every event. */
  mode: "ordered" | "all";
  /** Requests each flooder keeps outstanding: 3 is all a source can have
   * queued (2 dispatched, 1 waiting); 1 asks again only once answered. */
  outstanding?: number;
  untilReads: number;
  maxMs: number;
  /** Called after every event, for invariants. */
  check?: () => void;
}

const simulate = async (run: Run) => {
  const { clock, slots, callMs, flooders, honest } = run;
  const grant = (party: { levels: Levels }, after: () => void) => {
    clock.push(clock.now + callMs, () => {
      slots.release(party.levels);
      after();
    });
  };
  const outstanding = run.outstanding ?? 3;
  const wants = (f: Party) =>
    f.waiting === 0 && f.dispatched + f.waiting < outstanding;
  const ask = async (f: Party): Promise<boolean> => {
    const request = slots.acquire(f.levels);
    const now = await peek(request);
    if (now === false) return false;
    if (now === true) {
      f.dispatched++;
      f.served = clock.now;
      grant(f, () => {
        f.dispatched--;
      });
      return true;
    }
    f.waiting = 1;
    void request.then((granted) => {
      f.waiting = 0;
      if (!granted) return;
      f.dispatched++;
      f.served = clock.now;
      grant(f, () => {
        f.dispatched--;
      });
    });
    return true;
  };
  const reask = async () => {
    if (run.mode === "all") {
      for (let round = 0; round < 3; round++)
        for (const f of flooders) if (wants(f)) await ask(f);
      return;
    }
    for (;;) {
      let best: Party | undefined;
      for (const f of flooders)
        if (
          wants(f) &&
          (!best ||
            f.dispatched < best.dispatched ||
            (f.dispatched === best.dispatched && f.served < best.served))
        )
          best = f;
      if (!best || !(await ask(best))) return;
      await flush();
    }
  };
  const read = (h: Honest, startedAt: number, tries: number) => {
    const request = slots.acquire(h.levels);
    void request.then((granted) => {
      if (!granted) {
        h.refusals++;
        clock.push(clock.now + 1000, () => {
          read(h, clock.now, tries + 1);
        });
        return;
      }
      grant(h, () => {
        h.latencies.push(clock.now - startedAt);
        h.tries.push(tries + 1);
        h.reads++;
        if (h.reads < run.untilReads)
          clock.push(clock.now + h.pauseMs, () => {
            read(h, clock.now, 0);
          });
      });
    });
  };
  for (const h of honest)
    clock.push(h.startMs, () => {
      read(h, clock.now, 0);
    });
  await reask();
  await flush();
  while (clock.pending && clock.now <= run.maxMs) {
    if (honest.every((h) => h.reads >= run.untilReads)) break;
    const event = clock.pop()!;
    clock.now = event.at;
    event.run();
    await flush();
    await reask();
    await flush();
    run.check?.();
  }
};

const newSlots = (clock: Clock, options: Record<string, unknown> = {}) =>
  new DispatchSlots({
    clock: { now: () => clock.now, after: (ms, run) => clock.after(ms, run) },
    ...options,
  });

const prefixes = (n: number, tag = "f"): Party[] =>
  Array.from({ length: n }, (_, i) => ({
    levels: [
      `${tag}${String(i)}`,
      `${tag}${String(i)}/a`,
      `${tag}${String(i)}/c`,
    ],
    dispatched: 0,
    waiting: 0,
    served: -Infinity,
  }));
/**
 * An honest source. It starts once the flood has had its first round: until
 * each flooding prefix has been served once, none has a mark and they rank
 * by arrival (the comment on DispatchSlots).
 */
const honestAt = (levels: Levels, pauseMs: number, startMs = 1000): Honest => ({
  levels,
  startMs,
  pauseMs,
  reads: 0,
  latencies: [],
  refusals: 0,
  tries: [],
});

/** Its fair share: one turn in F + 1 of the 8 slots, in virtual ms. */
const fairShare = (flooding: number, callMs: number) =>
  ((flooding + 1) * callMs) / RPC_IN_FLIGHT;

for (const outstanding of [1, 3])
  for (const callMs of [1, 5])
    for (const flooding of [48, 96, 400])
      test(`lone honest source, ${String(flooding)} flooding prefixes keeping ${String(outstanding)} outstanding, ${String(callMs)} ms calls: 100 reads twice its fair share apart, none refused, each within 2 calls`, async () => {
        const clock = new Clock();
        const h = honestAt(
          ["h", "h/a", "h/c"],
          Math.ceil(2 * fairShare(flooding, callMs)),
        );
        await simulate({
          clock,
          slots: newSlots(clock),
          callMs,
          flooders: prefixes(flooding),
          honest: [h],
          mode: "ordered",
          outstanding,
          untilReads: 100,
          maxMs: 200_000,
        });
        expect(h.reads).toBe(100);
        expect(h.refusals).toBe(0);
        expect(Math.max(...h.latencies)).toBeLessThanOrEqual(2 * callMs);
      });

test("lone honest source, 400 flooding prefixes, 5 ms calls: 100 reads a Retry-After (1 s) apart, none refused, each within 2 calls", async () => {
  const clock = new Clock();
  const h = honestAt(["h", "h/a", "h/c"], 1000);
  await simulate({
    clock,
    slots: newSlots(clock),
    callMs: 5,
    flooders: prefixes(400),
    honest: [h],
    mode: "ordered",
    untilReads: 100,
    maxMs: 200_000,
  });
  expect(h.reads).toBe(100);
  expect(h.refusals).toBe(0);
  expect(Math.max(...h.latencies)).toBeLessThanOrEqual(10);
});

// As many flooding prefixes as a level keeps marks. With the honest source
// that is one key more than the marks hold: the key served longest ago has
// lost its mark, and it would rank first with it too. At 7.8 ms calls one
// turn in F + 1 comes every 1025 * 7.8 / 8 = 999.4 ms, sooner than
// Retry-After.
for (const outstanding of [1, 3])
  for (const callMs of [1, 5, 7.8])
    test(`lone honest source, ${String(RPC_SERVED_MARKS)} flooding prefixes keeping ${String(outstanding)} outstanding, ${String(callMs)} ms calls: 20 reads a Retry-After (1 s) apart, none refused, each within 2 calls`, async () => {
      const clock = new Clock();
      // Past the first round: RPC_SERVED_MARKS * 7.8 / 8 = 998.4 ms at most.
      const h = honestAt(["h", "h/a", "h/c"], 1000, 2000);
      await simulate({
        clock,
        slots: newSlots(clock),
        callMs,
        flooders: prefixes(RPC_SERVED_MARKS),
        honest: [h],
        mode: "ordered",
        outstanding,
        untilReads: 20,
        maxMs: 200_000,
      });
      expect(h.reads).toBe(20);
      expect(h.refusals).toBe(0);
      // Sums of 7.8 are not exact in floating point.
      expect(Math.max(...h.latencies)).toBeLessThanOrEqual(2 * callMs + 1e-6);
    }, 60_000);

test("a flood of prefixes never served before ranks by arrival for its first round: a read arriving then may be refused once, then is served", async () => {
  const clock = new Clock();
  const h = honestAt(["h", "h/a", "h/c"], 1000, 1);
  await simulate({
    clock,
    slots: newSlots(clock),
    callMs: 5,
    flooders: prefixes(400),
    honest: [h],
    mode: "ordered",
    untilReads: 20,
    maxMs: 200_000,
  });
  expect(h.reads).toBe(20);
  expect(h.refusals).toBeLessThanOrEqual(1);
  expect(h.tries[0]).toBeLessThanOrEqual(2);
  expect(Math.max(...h.tries.slice(1))).toBe(1);
});

for (const flooding of [10, 16])
  test(`two honest sources of one coarse prefix against ${String(flooding)} flooding prefixes are both served on every read`, async () => {
    const clock = new Clock();
    const callMs = 5;
    // Their prefix's turn comes once in flooding + 1; each takes every
    // second one, so each waits at most one round for it.
    const round = ((flooding + 1) * callMs) / RPC_IN_FLIGHT;
    const both = [
      honestAt(["h1", "h1/a", "shared/c"], 0),
      honestAt(["h2", "h2/a", "shared/c"], 0),
    ];
    await simulate({
      clock,
      slots: newSlots(clock),
      callMs,
      flooders: prefixes(flooding),
      honest: both,
      mode: "all",
      // As the review drove it: each asks again as soon as its slot is back.
      outstanding: 1,
      untilReads: 200,
      maxMs: 60_000,
    });
    for (const h of both) {
      expect(h.reads).toBe(200);
      expect(h.refusals).toBe(0);
      expect(Math.max(...h.latencies)).toBeLessThanOrEqual(
        2 * round + 2 * callMs,
      );
    }
  });

test("an honest source whose aggregate holds 12 flooding sources gets its turn among 13; a source elsewhere is unaffected", async () => {
  const clock = new Clock();
  const callMs = 5;
  const neighbours: Party[] = Array.from({ length: 12 }, (_, i) => ({
    levels: [`n${String(i)}`, "shared/a", "shared/c"],
    dispatched: 0,
    waiting: 0,
    served: -Infinity,
  }));
  // The aggregate's 4 slots go round 13 sources: one turn each per
  // 13 * 5 / 4 = 16.25 ms.
  const share = (13 * callMs) / 4;
  const inside = honestAt(["h", "shared/a", "shared/c"], share);
  const elsewhere = honestAt(["e", "e/a", "e/c"], 0);
  await simulate({
    clock,
    slots: newSlots(clock),
    callMs,
    flooders: neighbours,
    honest: [inside, elsewhere],
    mode: "all",
    untilReads: 100,
    maxMs: 60_000,
  });
  expect(inside.reads).toBeGreaterThan(0);
  expect(elsewhere.reads).toBeGreaterThan(0);
  expect(inside.refusals).toBe(0);
  expect(Math.max(...inside.latencies)).toBeLessThanOrEqual(2 * callMs);
  expect(elsewhere.refusals).toBe(0);
  expect(Math.max(...elsewhere.latencies)).toBe(callMs);
});

test("an honest source whose coarse prefix holds 20 flooding aggregates gets its turn among 21; a source elsewhere is unaffected", async () => {
  const clock = new Clock();
  const callMs = 5;
  const neighbours: Party[] = Array.from({ length: 20 }, (_, i) => ({
    levels: [`n${String(i)}`, `n${String(i)}/a`, "shared/c"],
    dispatched: 0,
    waiting: 0,
    served: -Infinity,
  }));
  // The prefix's 6 slots go round 21 aggregates: one turn each per
  // 21 * 5 / 6 = 17.5 ms.
  const share = (21 * callMs) / 6;
  const inside = honestAt(["h", "h/a", "shared/c"], share);
  const elsewhere = honestAt(["e", "e/a", "e/c"], 0);
  await simulate({
    clock,
    slots: newSlots(clock),
    callMs,
    flooders: neighbours,
    honest: [inside, elsewhere],
    mode: "all",
    untilReads: 100,
    maxMs: 60_000,
  });
  expect(inside.reads).toBeGreaterThan(0);
  expect(elsewhere.reads).toBeGreaterThan(0);
  expect(inside.refusals).toBe(0);
  expect(Math.max(...inside.latencies)).toBeLessThanOrEqual(2 * callMs);
  expect(elsewhere.refusals).toBe(0);
  expect(Math.max(...elsewhere.latencies)).toBe(callMs);
});

for (const outstanding of [1, 3])
  test(`calls that run to the deadline, 40 flooding prefixes keeping ${String(outstanding)} outstanding: every honest read is served within its fair share of tries`, async () => {
    const clock = new Clock();
    const callMs = RPC_DISPATCH_DEADLINE_MS;
    const flooding = 40;
    const h = honestAt(["h", "h/a", "h/c"], 0);
    await simulate({
      clock,
      slots: newSlots(clock),
      callMs,
      flooders: prefixes(flooding),
      honest: [h],
      mode: "ordered",
      outstanding,
      untilReads: 20,
      maxMs: 3_600_000,
    });
    expect(h.reads).toBe(20);
    // One turn in flooding + 1: (41 * 4 s) / 8 = 20.5 s, tried once a second
    // at least (Retry-After), so at most 21 tries.
    const fairShare = Math.ceil(
      ((flooding + 1) * callMs) / RPC_IN_FLIGHT / 1000,
    );
    expect(Math.max(...h.tries)).toBeLessThanOrEqual(fairShare);
  });

test("marks: at most M a level, none older than W, and past M flooding prefixes an honest source is no longer protected", async () => {
  expect(RPC_SERVED_MARKS).toBe(1024);
  expect(RPC_SERVED_MARK_MS).toBe(600_000);
  const marksOf = (slots: DispatchSlots) =>
    (slots as unknown as { marks: Map<string, number>[] }).marks;
  const runWith = async (
    marks: number,
    flooding: number,
    mode: "ordered" | "all",
    maxMs: number,
  ) => {
    const clock = new Clock();
    const slots = newSlots(clock, { marks });
    // Twice its fair share apart: 2 * 61 * 5 / 8 = 77 ms.
    const h = honestAt(["h", "h/a", "h/c"], 77);
    let largest = 0;
    await simulate({
      clock,
      slots,
      callMs: 5,
      flooders: prefixes(flooding),
      honest: [h],
      mode,
      untilReads: 30,
      maxMs,
      check: () => {
        for (const map of marksOf(slots)) largest = Math.max(largest, map.size);
      },
    });
    return { h, largest };
  };
  // 60 prefixes fill 8 dispatched and 32 waiting with more to spare.
  // Two virtual seconds are enough to see it.
  const small = await runWith(8, 60, "all", 3000);
  expect(small.largest).toBeLessThanOrEqual(8);
  // The documented degradation: marks evicted before they are used again,
  // the flood ranks by arrival, and the honest source is refused at once.
  expect(small.h.refusals).toBeGreaterThan(0);
  expect(small.h.reads).toBe(0);
  const full = await runWith(RPC_SERVED_MARKS, 60, "ordered", 600_000);
  expect(full.h.reads).toBe(30);
  expect(full.largest).toBeLessThanOrEqual(61);
  expect(full.h.refusals).toBe(0);

  // A mark older than W is gone.
  const clock = new Clock();
  const slots = newSlots(clock);
  const old: Levels = ["old", "old/a", "old/c"];
  expect(await slots.acquire(old)).toBe(true);
  slots.release(old);
  expect(marksOf(slots)[0]!.has("old")).toBe(true);
  clock.now += RPC_SERVED_MARK_MS + 1;
  const next: Levels = ["next", "next/a", "next/c"];
  expect(await slots.acquire(next)).toBe(true);
  slots.release(next);
  for (const map of marksOf(slots))
    expect(map.has("old") || map.has("old/a") || map.has("old/c")).toBe(false);
}, 60_000);

test("randomised accounting with marks: no count passes a limit, everything but the marks is empty at the end, and no timer is left", async () => {
  let seed = Number(process.env.DISPATCH_SEED ?? 20261128);
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (n: number) => Math.floor(random() * n);
  const shapes: ((i: number) => Levels)[] = [
    () => ["one", "one/a", "one/c"],
    (i) => [`s${String(i % 9)}`, "agg", "agg/c"],
    (i) => [`s${String(i % 9)}`, `a${String(i % 5)}`, "coarse"],
    (i) => [`s${String(i)}`, `a${String(i)}`, `c${String(i % 300)}`],
  ];
  const clock = new Clock();
  const slots = newSlots(clock, { marks: 64 });
  const internals = slots as unknown as {
    total: number;
    held: Map<string, number>[];
    waitingAt: Map<string, number>[];
    waiters: unknown[];
    marks: Map<string, number>[];
  };
  const limits = [2, 4, 6];
  const waitingLimits = [1, 4, 8];
  const holding: Levels[] = [];
  for (let step = 0; step < 6000; step++) {
    clock.now += pick(20);
    while (
      clock.pending &&
      (clock as unknown as { heap: { at: number }[] }).heap[0]!.at <= clock.now
    ) {
      const event = clock.pop()!;
      event.run();
    }
    if (random() < 0.45 && holding.length) {
      slots.release(holding.splice(pick(holding.length), 1)[0]!);
    } else {
      const shape = shapes[pick(shapes.length)]!;
      const levels = shape(pick(1000));
      void slots.acquire(levels).then((granted) => {
        if (granted) holding.push(levels);
      });
    }
    await flush();
    expect(internals.total).toBeLessThanOrEqual(RPC_IN_FLIGHT);
    expect(internals.waiters.length).toBeLessThanOrEqual(32);
    internals.held.forEach((map, level) => {
      let sum = 0;
      for (const count of map.values()) {
        expect(count).toBeLessThanOrEqual(limits[level]!);
        sum += count;
      }
      expect(sum).toBe(internals.total);
    });
    internals.waitingAt.forEach((map, level) => {
      let sum = 0;
      for (const count of map.values()) {
        expect(count).toBeLessThanOrEqual(waitingLimits[level]!);
        sum += count;
      }
      expect(sum).toBe(internals.waiters.length);
    });
    for (const map of internals.marks) expect(map.size).toBeLessThanOrEqual(64);
  }
  // Every waiter is served or times out; every holder gives its slot back.
  while (holding.length || internals.waiters.length) {
    while (holding.length) slots.release(holding.pop()!);
    await flush();
    const event = clock.pop();
    if (event) {
      clock.now = Math.max(clock.now, event.at);
      event.run();
    }
    await flush();
  }
  expect(internals.total).toBe(0);
  for (const map of [...internals.held, ...internals.waitingAt])
    expect(map.size).toBe(0);
  expect(clock.live).toBe(0);
});
