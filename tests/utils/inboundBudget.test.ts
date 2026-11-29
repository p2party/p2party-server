import { describe, expect, test } from "bun:test";

import {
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

  test("a socket whose frame passes the process budget stops being read, and reads again once the total is back to half", async () => {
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
    // b's frame passes 1000: it is queued, and b is no longer read.
    const bDone = enqueueSocketMessage(
      b.ws as never,
      "y".repeat(300),
      async () => {},
      budget,
    );
    await bDone;
    expect(budget.total).toBe(800);
    expect(b.events).toEqual(["pause"]);
    expect(budget.paused).toBe(1);

    // a's handler returns: its frames are done, the total falls under half.
    gate.resolve();
    await draining;
    expect(budget.total).toBe(0);
    expect(b.events).toEqual(["pause", "resume"]);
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
});
