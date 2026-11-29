import { describe, expect, test } from "bun:test";

import {
  closeSocketMessageQueue,
  createInboundBudget,
  enqueueSocketMessage,
  INBOUND_OVERLOAD_CLOSE_REASON,
  INBOUND_PAUSE_GRACE_MS,
  MAX_QUEUED_MESSAGE_BYTES_PER_SOCKET,
  type InboundTimers,
} from "../../src/utils/socketMessageQueue";
import {
  MAX_ICE_CANDIDATE_CHARS,
  MAX_SIGNALING_MESSAGE_CHARS,
} from "../../src/utils/signalingProtocol";

/** Timers that fire only when the test says so. */
const manualTimers = () => {
  const pending = new Map<number, { run: () => void; at: number }>();
  let now = 0;
  let next = 0;
  const timers: InboundTimers = {
    setTimeout: (run, ms) => {
      pending.set(++next, { run, at: now + ms });
      return next;
    },
    clearTimeout: (handle) => {
      pending.delete(handle as number);
    },
  };
  return {
    timers,
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...pending])
        if (timer.at <= now) {
          pending.delete(id);
          timer.run();
        }
    },
    live: () => pending.size,
  };
};

const socket = () => {
  const events: string[] = [];
  const ws = {
    data: {} as Record<string, unknown>,
    readyState: 1,
    close: (code?: number, reason?: string) => {
      events.push(`close ${String(code)} ${String(reason)}`);
      ws.readyState = 3;
    },
    pause: () => {
      events.push("pause");
    },
    resume: () => {
      events.push("resume");
    },
  };
  return { ws, events };
};

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe("the inbound queue's bounds", () => {
  test("one socket may queue one maximum frame beside 64 candidate-sized ones, 768 KiB", () => {
    expect(MAX_QUEUED_MESSAGE_BYTES_PER_SOCKET).toBe(
      MAX_SIGNALING_MESSAGE_CHARS + 64 * MAX_ICE_CANDIDATE_CHARS,
    );
    expect(MAX_QUEUED_MESSAGE_BYTES_PER_SOCKET).toBe(768 * 1024);
  });

  test("past the process budget the socket holding the bytes stops being read, and reads again once the total is back to half", async () => {
    const clock = manualTimers();
    const budget = createInboundBudget(1000, clock.timers);
    const gate = deferred();
    const a = socket(),
      b = socket();
    // a's first frame is in its handler, which waits (a stalled database).
    const draining = enqueueSocketMessage(
      a.ws as never,
      "x".repeat(400),
      async () => gate.promise,
      budget,
    );
    void enqueueSocketMessage(
      a.ws as never,
      "x".repeat(400),
      async () => {},
      budget,
    );
    expect(a.events).toEqual([]);
    // b's frame takes the total past 1000. The share is 1000 / 2: a holds
    // 800 and stops being read; b, whose frame crossed the limit, holds 300
    // and does not. b's handler runs at once and its frame leaves.
    const bDone = enqueueSocketMessage(
      b.ws as never,
      "y".repeat(300),
      async () => {},
      budget,
    );
    expect(a.events).toEqual(["pause"]);
    expect(b.events).toEqual([]);
    expect(budget.paused).toBe(1);
    await bDone;
    expect(budget.total).toBe(800);

    // a's handler returns: its frames are done, the total falls under half.
    gate.resolve();
    await draining;
    expect(budget.total).toBe(0);
    expect(a.events).toEqual(["pause", "resume"]);
    expect(b.events).toEqual([]);
    expect(budget.paused).toBe(0);
    // The grace timer was cleared with the pause.
    expect(clock.live()).toBe(0);
  });

  test("a socket still stopped after the grace is closed 1013, and its bytes leave the total", async () => {
    const clock = manualTimers();
    const budget = createInboundBudget(1000, clock.timers);
    const gate = deferred();
    const a = socket();
    void enqueueSocketMessage(
      a.ws as never,
      "x".repeat(600),
      async () => gate.promise,
      budget,
    );
    void enqueueSocketMessage(
      a.ws as never,
      "x".repeat(600),
      async () => {},
      budget,
    );
    expect(a.events).toEqual(["pause"]);
    expect(budget.total).toBe(1200);
    clock.advance(INBOUND_PAUSE_GRACE_MS - 1);
    expect(a.events).toEqual(["pause"]);
    clock.advance(1);
    expect(a.events).toEqual([
      "pause",
      `close 1013 ${INBOUND_OVERLOAD_CLOSE_REASON}`,
    ]);
    expect(budget.total).toBe(0);
    expect(budget.paused).toBe(0);
    gate.resolve();
  });

  describe("who the worker budget stops: the sockets holding the bytes", () => {
    /** Eight flooders whose first frames sit in a stalled handler, each 1000 bytes. */
    const flood = (budget: ReturnType<typeof createInboundBudget>) => {
      const gate = deferred();
      const flooders = Array.from({ length: 8 }, () => socket());
      for (const flooder of flooders)
        void enqueueSocketMessage(
          flooder.ws as never,
          "f".repeat(1000),
          async () => gate.promise,
          budget,
        );
      return { flooders, gate };
    };

    test("an honest socket queuing one small frame into a budget flooders filled is neither stopped nor closed", async () => {
      const clock = manualTimers();
      const budget = createInboundBudget(8000, clock.timers);
      const { flooders, gate } = flood(budget);
      // The eight hold exactly the limit: nobody is over it yet.
      expect(budget.total).toBe(8000);
      expect(flooders.every(({ events }) => events.length === 0)).toBe(true);

      const honest = socket();
      const honestGate = deferred();
      void enqueueSocketMessage(
        honest.ws as never,
        "h".repeat(100),
        async () => honestGate.promise,
        budget,
      );
      // Its frame takes the total past the limit, but its 100 bytes are
      // under the fair share (8000 / 9 sockets): it stays read.
      expect(budget.total).toBe(8100);
      expect(honest.events).toEqual([]);
      // The flooders, 1000 bytes each, are over it and stop being read.
      for (const flooder of flooders) expect(flooder.events).toEqual(["pause"]);

      clock.advance(INBOUND_PAUSE_GRACE_MS);
      expect(honest.events).toEqual([]);
      expect(honest.ws.readyState).toBe(1);
      honestGate.resolve();
      gate.resolve();
    });

    test("flooders still over their share at the grace's end are closed 1013; one the total no longer holds over is read again", async () => {
      const clock = manualTimers();
      const budget = createInboundBudget(8000, clock.timers);
      const { flooders } = flood(budget);
      const honest = socket();
      void enqueueSocketMessage(
        honest.ws as never,
        "h".repeat(100),
        async () => new Promise<void>(() => {}),
        budget,
      );
      expect(budget.paused).toBe(8);
      clock.advance(INBOUND_PAUSE_GRACE_MS);
      // The first stopped is still over its share when its grace ends, and is
      // closed; its 1000 bytes leave, the total (7100) is under the limit
      // again, and every other flooder is read again instead of closed.
      expect(flooders[0]!.events).toEqual([
        "pause",
        `close 1013 ${INBOUND_OVERLOAD_CLOSE_REASON}`,
      ]);
      for (const flooder of flooders.slice(1))
        expect(flooder.events).toEqual(["pause", "resume"]);
      expect(honest.events).toEqual([]);
      expect(budget.total).toBe(7100);
      expect(budget.paused).toBe(0);
      expect(clock.live()).toBe(0);

      // A second flood, which the total stops holding over its share before
      // the grace ends: resumed, not closed.
      const again = createInboundBudget(8000, clock.timers);
      const second = flood(again);
      const late = socket();
      void enqueueSocketMessage(
        late.ws as never,
        "l".repeat(100),
        async () => {},
        again,
      );
      expect(again.paused).toBe(8);
      // Seven flooders close on their own (the client went away).
      for (const flooder of second.flooders.slice(1))
        closeSocketMessageQueue(flooder.ws as never, again);
      expect(again.total).toBeLessThanOrEqual(8000);
      clock.advance(INBOUND_PAUSE_GRACE_MS);
      expect(second.flooders[0]!.events).toEqual(["pause", "resume"]);
      expect(again.paused).toBe(0);
      expect(clock.live()).toBe(0);
    });

    test("a socket that closes releases its bytes, its stop and its timer", async () => {
      const clock = manualTimers();
      const budget = createInboundBudget(8000, clock.timers);
      const { flooders } = flood(budget);
      void enqueueSocketMessage(
        socket().ws as never,
        "h".repeat(100),
        async () => {},
        budget,
      );
      expect(budget.paused).toBe(8);
      expect(clock.live()).toBe(8);
      for (const flooder of flooders)
        closeSocketMessageQueue(flooder.ws as never, budget);
      expect(budget.paused).toBe(0);
      expect(clock.live()).toBe(0);
      expect(budget.total).toBeLessThanOrEqual(100);
      clock.advance(INBOUND_PAUSE_GRACE_MS);
      for (const flooder of flooders)
        expect(flooder.events).not.toContain(
          `close 1013 ${INBOUND_OVERLOAD_CLOSE_REASON}`,
        );
    });
  });
});
