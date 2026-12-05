/**
 * The door registry in memory, with a manual clock and an in-memory link
 * between "workers": the exact time bounds (60 s knocks, 120 s grace), the
 * rules for a held door, and how two workers agree on one door.
 */
import { describe, expect, test } from "bun:test";

import { KnockLimits } from "../../src/door/knockLimits";
import { DOOR_LIMITS, type DoorServerFrame } from "../../src/door/protocol";
import {
  DoorRegistry,
  doorRelayPrincipal,
  type DoorClock,
  type DoorSiblingMessage,
  type DoorSocket,
} from "../../src/door/registry";

class ManualClock implements DoorClock {
  t = 1_700_000_000_000;
  private timers = new Set<{ at: number; run: () => void }>();
  now() {
    return this.t;
  }
  setTimeout(run: () => void, ms: number) {
    const timer = { at: this.t + ms, run };
    this.timers.add(timer);
    return timer;
  }
  clearTimeout(handle: unknown) {
    this.timers.delete(handle as { at: number; run: () => void });
  }
  advance(ms: number) {
    const until = this.t + ms;
    for (;;) {
      const due = [...this.timers]
        .filter((timer) => timer.at <= until)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers.delete(due);
      this.t = due.at;
      due.run();
    }
    this.t = until;
  }
}

interface TestSocket extends DoorSocket {
  frames: DoorServerFrame[];
  tags: Set<string>;
  take(type: string): DoorServerFrame[];
}

let address = 0;
const socket = (source?: { key: string; aggregate: string }): TestSocket => {
  const n = ++address;
  const frames: DoorServerFrame[] = [];
  const tags = new Set<string>();
  return {
    source: source ?? {
      key: `10.0.${String(n >> 8)}.${String(n & 255)}`,
      aggregate: `10.0.${String(n >> 8)}.0/24`,
    },
    frames,
    tags,
    deliver: (frame) => frames.push(frame),
    joined: (tag) => tags.add(tag),
    left: (tag) => tags.delete(tag),
    take: (type) => {
      const taken = frames.filter((f) => f.type === type);
      for (const frame of taken) frames.splice(frames.indexOf(frame), 1);
      return taken;
    },
  };
};

const locator = (n: number) => n.toString(16).padStart(128, "0");
const KEY_A = "A".repeat(43);
const KEY_B = "B".repeat(43);
const knockId = (n: number) => n.toString().padStart(22, "k");

/** Workers joined by in-memory links; messages wait in `queue` until flushed. */
const host = (count: number) => {
  const clock = new ManualClock();
  const ids = Array.from({ length: count }, (_, i) => `worker-${String(i)}`);
  const down = new Set<string>();
  const queue: [to: string, from: string, DoorSiblingMessage][] = [];
  const workers = ids.map((self) => {
    const registry = new DoorRegistry(clock);
    registry.attach(self, {
      send: (to, message) => {
        if (down.has(to) || down.has(self)) return false;
        queue.push([to, self, message]);
        return true;
      },
      broadcast: (message) => {
        for (const to of ids)
          if (to !== self && !down.has(to) && !down.has(self))
            queue.push([to, self, message]);
      },
      linked: (to) => !down.has(to) && !down.has(self),
    });
    return registry;
  });
  const flush = () => {
    while (queue.length) {
      const [to, from, message] = queue.shift()!;
      if (down.has(to)) continue;
      workers[ids.indexOf(to)]!.fromSibling(from, message);
    }
  };
  /** Worker `i` dies: its links close and the others learn it. */
  const kill = (i: number) => {
    down.add(ids[i]!);
    for (const [j, registry] of workers.entries())
      if (j !== i) registry.siblingLost(ids[i]!);
  };
  return { clock, ids, workers, queue, flush, kill };
};

describe("one worker", () => {
  test("open, held, replace and close", () => {
    const { workers } = host(1);
    const doors = workers[0]!;
    const holder = socket();
    expect(doors.open(holder, locator(1), KEY_A, false)).toEqual({
      kind: "opened",
    });
    // Opening again from the same socket with the same key changes nothing.
    expect(doors.open(holder, locator(1), KEY_A, false)).toEqual({
      kind: "opened",
    });
    const other = socket();
    expect(doors.open(other, locator(1), KEY_B, true)).toEqual({
      kind: "held",
      doorKey: KEY_A,
    });
    expect(doors.open(other, locator(1), KEY_A, false)).toEqual({
      kind: "held",
      doorKey: KEY_A,
    });
    expect(doors.open(other, locator(1), KEY_A, true)).toEqual({
      kind: "opened",
    });
    expect(holder.take("doorReplaced")).toHaveLength(1);
    expect(holder.tags.size).toBe(0);
    expect(other.tags.size).toBe(1);
    doors.close(holder, locator(1)); // not its door any more: nothing
    expect(doors.counts().doors).toBe(1);
    doors.close(other, locator(1));
    expect(doors.counts()).toMatchObject({ doors: 0, grace: 0 });
    expect(other.tags.size).toBe(0);
  });

  test("the grace keeps the key for exactly 120 s, then nothing is left", () => {
    const { workers, clock } = host(1);
    const doors = workers[0]!;
    const holder = socket();
    doors.open(holder, locator(2), KEY_A, false);
    doors.socketClosed(holder);
    expect(doors.counts()).toMatchObject({ doors: 0, grace: 1 });
    clock.advance(DOOR_LIMITS.graceMs - 1);
    expect(doors.open(socket(), locator(2), KEY_B, false)).toEqual({
      kind: "held",
      doorKey: KEY_A,
    });
    clock.advance(1);
    expect(doors.counts()).toEqual({
      doors: 0,
      grace: 0,
      remote: 0,
      remoteGrace: 0,
      knocks: 0,
      sockets: 0,
    });
    expect(doors.open(socket(), locator(2), KEY_B, false)).toEqual({
      kind: "opened",
    });
  });

  test("the same key reopens during the grace, with or without replace", () => {
    const { workers } = host(1);
    const doors = workers[0]!;
    for (const replace of [false, true]) {
      const holder = socket();
      doors.open(holder, locator(3), KEY_A, false);
      doors.socketClosed(holder);
      const successor = socket();
      expect(doors.open(successor, locator(3), KEY_A, replace)).toEqual({
        kind: "opened",
      });
      expect(doors.counts().grace).toBe(0);
      doors.close(successor, locator(3));
    }
  });

  test("a socket holds at most 16 doors", () => {
    const { workers } = host(1);
    const doors = workers[0]!;
    const holder = socket();
    for (let i = 0; i < DOOR_LIMITS.doorsPerSocket; i++)
      expect(doors.open(holder, locator(100 + i), KEY_A, false).kind).toBe(
        "opened",
      );
    expect(doors.open(holder, locator(200), KEY_A, false)).toEqual({
      kind: "refused",
      reason: "limit",
    });
  });

  test("a knock lasts at most 60 s", () => {
    const { workers, clock } = host(1);
    const doors = workers[0]!;
    const holder = socket();
    const arrival = socket();
    doors.open(holder, locator(4), KEY_A, false);
    expect(doors.knock(arrival, knockId(1), locator(4))).toBe("forwarded");
    expect(holder.take("doorKnocked")).toHaveLength(1);
    clock.advance(DOOR_LIMITS.knockMs - 1);
    expect(doors.counts().knocks).toBe(1);
    clock.advance(1);
    expect(doors.counts().knocks).toBe(0);
    expect(holder.take("doorEnd")).toEqual([
      {
        type: "doorEnd",
        protocolVersion: 8,
        knockId: knockId(1),
        reason: "gone",
      },
    ]);
    expect(arrival.take("doorEnd")).toHaveLength(1);
  });

  test("frames are numbered and bounded each way", () => {
    const { workers } = host(1);
    const doors = workers[0]!;
    const holder = socket();
    const arrival = socket();
    doors.open(holder, locator(5), KEY_A, false);
    doors.knock(arrival, knockId(2), locator(5));
    for (let seq = 0; seq < 64; seq++)
      doors.frame(arrival, knockId(2), seq, "AA", 1);
    expect(holder.take("doorFrame")).toHaveLength(64);
    // A 65th frame cannot be numbered: any seq now ends the knock.
    doors.frame(arrival, knockId(2), 63, "AA", 1);
    expect(holder.take("doorEnd")).toHaveLength(1);
    // Bytes: 256 KiB each way.
    doors.knock(arrival, knockId(3), locator(5));
    for (let seq = 0; seq < 16; seq++)
      doors.frame(arrival, knockId(3), seq, "x", 16 * 1024);
    expect(doors.counts().knocks).toBe(1);
    doors.frame(arrival, knockId(3), 16, "x", 1);
    expect(doors.counts().knocks).toBe(0);
    // A stranger's frames and ends for the knock are ignored.
    doors.knock(arrival, knockId(4), locator(5));
    const stranger = socket();
    doors.frame(stranger, knockId(4), 0, "AA", 1);
    doors.end(stranger, knockId(4), "done");
    expect(doors.counts().knocks).toBe(1);
  });

  test("every knock a holder did not accept counts against the arrival's source", () => {
    const { workers, clock } = host(1);
    const doors = workers[0]!;
    const holder = socket();
    const arrival = socket();
    doors.open(holder, locator(6), KEY_A, false);
    const refusals = () => doors.limits.refusalsOf(arrival.source);
    let n = 100;
    // Refused by the holder.
    doors.knock(arrival, knockId(n), locator(6));
    doors.end(holder, knockId(n++), "refused");
    expect(arrival.take("doorEnd")[0]).toMatchObject({ reason: "refused" });
    expect(refusals()).toBe(1);
    // Abandoned by the arrival, whatever reason it gives, `done` included.
    for (const reason of ["refused", "gone", "busy", "done"] as const) {
      // Past the source's backoff, which grows with each refusal.
      clock.advance(5_000);
      expect(doors.knock(arrival, knockId(n), locator(6))).toBe("forwarded");
      doors.end(arrival, knockId(n++), reason);
    }
    expect(refusals()).toBe(5);
    // Timed out.
    clock.advance(10 * 60_000);
    doors.knock(arrival, knockId(n++), locator(6));
    clock.advance(DOOR_LIMITS.knockMs);
    expect(refusals()).toBe(1);
    // The arrival's socket closed before an answer.
    clock.advance(10 * 60_000);
    doors.knock(arrival, knockId(n++), locator(6));
    doors.socketClosed(arrival);
    expect(refusals()).toBe(1);
    // The holder went away, or said busy.
    const other = socket();
    const counted = () => doors.limits.refusalsOf(other.source);
    doors.knock(other, knockId(n), locator(6));
    doors.end(holder, knockId(n++), "busy");
    expect(counted()).toBe(1);
    // Accepted by the holder and ended with done, by either end: nothing.
    doors.knock(other, knockId(n), locator(6));
    doors.accept(holder, knockId(n));
    doors.end(other, knockId(n++), "done");
    doors.knock(other, knockId(n), locator(6));
    doors.end(holder, knockId(n++), "done");
    expect(counted()).toBe(1);
    // Accepted, then abandoned: counted.
    doors.knock(other, knockId(n), locator(6));
    doors.accept(holder, knockId(n));
    doors.end(other, knockId(n++), "gone");
    expect(counted()).toBe(2);
    // Only the knock's holder may accept it.
    doors.knock(other, knockId(n), locator(6));
    doors.accept(other, knockId(n));
    doors.end(other, knockId(n++), "done");
    expect(counted()).toBe(3);
    // A knock refused before any holder received it counts nothing.
    const crowd = Array.from({ length: 4 }, () => socket());
    for (const [i, s] of crowd.entries())
      doors.knock(s, knockId(200 + i), locator(6));
    doors.knock(other, knockId(n++), locator(6));
    expect(other.take("doorBusy")).toHaveLength(1);
    expect(counted()).toBe(3);
  });

  test("relay grants: the holder, and an arrival only once the holder accepted it", () => {
    const { workers } = host(1);
    const doors = workers[0]!;
    const holder = socket();
    doors.open(holder, locator(11), KEY_A, false);
    expect(doors.relayLocator(holder)).toBe(locator(11));
    const arrival = socket();
    doors.knock(arrival, knockId(300), locator(11));
    expect(doors.relayLocator(arrival)).toBeUndefined();
    doors.accept(holder, knockId(300));
    expect(doors.relayLocator(arrival)).toBe(locator(11));
    doors.end(arrival, knockId(300), "done");
    expect(doors.relayLocator(arrival)).toBe(locator(11));
    // Refused, abandoned or accepted-then-abandoned: none.
    for (const [who, reason, accept] of [
      ["holder", "refused", false],
      ["arrival", "gone", false],
      ["arrival", "done", false],
      ["arrival", "gone", true],
    ] as const) {
      const other = socket();
      doors.knock(other, knockId(301), locator(11));
      if (accept) doors.accept(holder, knockId(301));
      doors.end(who === "holder" ? holder : other, knockId(301), reason);
      expect(doors.relayLocator(other)).toBeUndefined();
    }
    // The door closes: nobody is eligible any more, the arrival not even when
    // a door opens again under the same locator.
    doors.close(holder, locator(11));
    expect(doors.relayLocator(holder)).toBeUndefined();
    expect(doors.relayLocator(arrival)).toBeUndefined();
    doors.open(socket(), locator(11), KEY_A, false);
    expect(doors.relayLocator(arrival)).toBeUndefined();
  });

  test("per door: 4 open knocks and 30 a minute", () => {
    const { workers, clock } = host(1);
    const doors = workers[0]!;
    const holder = socket();
    doors.open(holder, locator(7), KEY_A, false);
    const arrivals = Array.from({ length: 5 }, () => socket());
    for (let i = 0; i < 4; i++)
      expect(doors.knock(arrivals[i]!, knockId(10 + i), locator(7))).toBe(
        "forwarded",
      );
    expect(doors.knock(arrivals[4]!, knockId(14), locator(7))).toBe("busy");
    for (let i = 0; i < 4; i++) doors.end(holder, knockId(10 + i), "done");
    // 4 counted so far; 26 more fit in the minute.
    let n = 20;
    for (let i = 0; i < 26; i++) {
      const arrival = socket();
      expect(doors.knock(arrival, knockId(n), locator(7))).toBe("forwarded");
      doors.end(holder, knockId(n++), "done");
    }
    expect(doors.knock(socket(), knockId(n++), locator(7))).toBe("busy");
    clock.advance(60_000);
    expect(doors.knock(socket(), knockId(n++), locator(7))).toBe("forwarded");
  });

  test("a knock id in use is busy, not mixed into the other knock", () => {
    const { workers } = host(1);
    const doors = workers[0]!;
    const holder = socket();
    doors.open(holder, locator(8), KEY_A, false);
    const first = socket();
    const second = socket();
    expect(doors.knock(first, knockId(30), locator(8))).toBe("forwarded");
    expect(doors.knock(second, knockId(30), locator(8))).toBe("busy");
    doors.frame(second, knockId(30), 0, "AA", 1);
    expect(holder.take("doorFrame")).toHaveLength(0);
  });

  test("the relay principal names no locator and differs per door", () => {
    const a = doorRelayPrincipal(locator(9));
    expect(a).not.toContain(locator(9));
    expect(a).toBe(doorRelayPrincipal(locator(9)));
    expect(a).not.toBe(doorRelayPrincipal(locator(10)));
  });
});

describe("knock limits", () => {
  test("500 ms × 2^(n−3), up to five minutes", () => {
    expect(KnockLimits.backoffMs(2)).toBe(0);
    expect(KnockLimits.backoffMs(3)).toBe(500);
    expect(KnockLimits.backoffMs(4)).toBe(1_000);
    expect(KnockLimits.backoffMs(12)).toBe(256_000);
    expect(KnockLimits.backoffMs(13)).toBe(300_000);
    expect(KnockLimits.backoffMs(40)).toBe(300_000);
  });

  test("ten a minute per source, sixty per aggregate, refusals for ten minutes", () => {
    let now = 0;
    const limits = new KnockLimits(() => now);
    const source = { key: "192.0.2.1", aggregate: "192.0.2.0/24" };
    for (let i = 0; i < 10; i++)
      expect(limits.admit(source).admitted).toBe(true);
    expect(limits.admit(source)).toEqual({
      admitted: false,
      retryAfterSeconds: 60,
    });
    // Other addresses of the /24 share 60.
    for (let i = 2; i < 7; i++)
      for (let k = 0; k < 10; k++)
        expect(
          limits.admit({
            key: `192.0.2.${String(i)}`,
            aggregate: source.aggregate,
          }).admitted,
        ).toBe(true);
    expect(
      limits.admit({ key: "192.0.2.99", aggregate: source.aggregate }).admitted,
    ).toBe(false);
    now = 60_000;
    expect(limits.admit(source).admitted).toBe(true);
    // Three refusals: the next knock waits 500 ms after the last refusal.
    for (let i = 0; i < 3; i++) limits.refused(source);
    expect(limits.admit(source)).toEqual({
      admitted: false,
      retryAfterSeconds: 1,
    });
    now += 500;
    expect(limits.admit(source).admitted).toBe(true);
    // A fourth: one second after that knock.
    limits.refused(source);
    now += 999;
    expect(limits.admit(source).admitted).toBe(false);
    now += 1;
    expect(limits.admit(source).admitted).toBe(true);
    // Ten minutes later the refusals are forgotten.
    now += DOOR_LIMITS.refusalWindowMs;
    expect(limits.refusalsOf(source)).toBe(0);
  });

  test("the tables are bounded", () => {
    const limits = new KnockLimits(() => 0, 100);
    for (let i = 0; i < 1_000; i++)
      limits.admit({ key: `k${String(i)}`, aggregate: `a${String(i)}` });
    expect(limits.size).toEqual({ sources: 100, aggregates: 100 });
  });
});

describe("several workers", () => {
  test("a knock on another worker reaches the holder, both ways", () => {
    const { workers, ids, flush } = host(2);
    const [a, b] = workers as [DoorRegistry, DoorRegistry];
    const holder = socket();
    const arrival = socket();
    a.open(holder, locator(20), KEY_A, false);
    flush();
    expect(b.counts().remote).toBe(1);
    expect(b.knock(arrival, knockId(40), locator(20))).toBe("forwarded");
    b.frame(arrival, knockId(40), 0, "AAAA", 3);
    flush();
    expect(holder.take("doorKnocked")).toHaveLength(1);
    expect(holder.take("doorFrame")).toEqual([
      {
        type: "doorFrame",
        protocolVersion: 8,
        knockId: knockId(40),
        seq: 0,
        data: "AAAA",
      },
    ]);
    a.frame(holder, knockId(40), 0, "BBBB", 3);
    flush();
    expect(arrival.take("doorFrame")).toHaveLength(1);
    expect(b.relayLocator(arrival)).toBeUndefined();
    a.end(holder, knockId(40), "refused");
    flush();
    expect(arrival.take("doorEnd")[0]).toMatchObject({ reason: "refused" });
    // Counted where the arrival's source is: on its worker.
    expect(b.limits.refusalsOf(arrival.source)).toBe(1);
    expect(a.limits.refusalsOf(arrival.source)).toBe(0);
    expect(a.counts().knocks + b.counts().knocks).toBe(0);
    expect(ids).toHaveLength(2);
  });

  test("an acceptance on the holder's worker reaches the arrival's", () => {
    const { workers, flush } = host(2);
    const [a, b] = workers as [DoorRegistry, DoorRegistry];
    const holder = socket();
    const arrival = socket();
    a.open(holder, locator(30), KEY_A, false);
    flush();
    b.knock(arrival, knockId(41), locator(30));
    flush();
    a.accept(holder, knockId(41));
    flush();
    expect(b.relayLocator(arrival)).toBe(locator(30));
    b.end(arrival, knockId(41), "done");
    flush();
    expect(b.limits.refusalsOf(arrival.source)).toBe(0);
    expect(b.relayLocator(arrival)).toBe(locator(30));
    // The door closes on its worker: the arrival's worker forgets it.
    a.close(holder, locator(30));
    flush();
    expect(b.relayLocator(arrival)).toBeUndefined();
    // An unaccepted knock that the arrival's socket ends counts there.
    const other = socket();
    a.open(holder, locator(31), KEY_A, false);
    flush();
    b.knock(other, knockId(42), locator(31));
    flush();
    b.socketClosed(other);
    flush();
    expect(b.limits.refusalsOf(other.source)).toBe(1);
    expect(a.counts().knocks + b.counts().knocks).toBe(0);
  });

  test("an admission holds only while the door at its locator has the key it was granted under", () => {
    const { workers, flush, clock } = host(2);
    const [a, b] = workers as [DoorRegistry, DoorRegistry];
    /** Admit a new arrival on B through the door held on A. */
    const admit = (holder: TestSocket, id: string, at: string) => {
      const arrival = socket();
      b.knock(arrival, id, at);
      flush();
      a.accept(holder, id);
      flush();
      b.end(arrival, id, "done");
      flush();
      return arrival;
    };

    // A rotation: the holder leaves, the grace ends, a door under a new key
    // opens at the same locator. The old door's arrival is not eligible.
    const first = socket();
    a.open(first, locator(40), KEY_A, false);
    flush();
    const old = admit(first, knockId(500), locator(40));
    expect(b.relayLocator(old)).toBe(locator(40));
    a.socketClosed(first);
    flush();
    expect(b.relayLocator(old)).toBeUndefined(); // no door held in the grace
    clock.advance(DOOR_LIMITS.graceMs);
    flush();
    const second = socket();
    expect(a.open(second, locator(40), KEY_B, false).kind).toBe("opened");
    flush();
    expect(b.relayLocator(old)).toBeUndefined();
    // An arrival the new door admits is eligible.
    const fresh = admit(second, knockId(501), locator(40));
    expect(b.relayLocator(fresh)).toBe(locator(40));

    // The same key reopening after a socket loss keeps its admissions; a
    // different key registered while it is held does not.
    const third = socket();
    a.open(third, locator(41), KEY_A, false);
    flush();
    const kept = admit(third, knockId(502), locator(41));
    a.socketClosed(third);
    flush();
    a.open(socket(), locator(41), KEY_A, false);
    flush();
    expect(b.relayLocator(kept)).toBe(locator(41));

    // A door that loses a race to an older registration under another key,
    // through the sibling announcement, takes its admissions with it.
    const loser = socket();
    a.open(loser, locator(42), KEY_A, false);
    flush();
    const local = socket();
    a.knock(local, knockId(503), locator(42));
    a.accept(loser, knockId(503));
    a.end(local, knockId(503), "done");
    expect(a.relayLocator(local)).toBe(locator(42));
    const before = a.counts().sockets;
    a.fromSibling("worker-1", ["o", locator(42), KEY_B, 0, 0]);
    expect(loser.take("doorReplaced")).toHaveLength(1);
    expect(a.relayLocator(local)).toBeUndefined();
    // Forgotten, not merely hidden: neither the loser's door nor the
    // admission is left in the maps.
    expect(a.counts().sockets).toBe(before - 2);
  });

  test("admissions through a sibling that dies are gone, even when the door comes back", () => {
    const { workers, flush, kill } = host(2);
    const [a, b] = workers as [DoorRegistry, DoorRegistry];
    const holder = socket();
    a.open(holder, locator(43), KEY_A, false);
    flush();
    const arrival = socket();
    b.knock(arrival, knockId(510), locator(43));
    flush();
    a.accept(holder, knockId(510));
    flush();
    b.end(arrival, knockId(510), "done");
    flush();
    expect(b.relayLocator(arrival)).toBe(locator(43));
    kill(0);
    expect(b.relayLocator(arrival)).toBeUndefined();
    // The holder reopens on the surviving worker with the same key; the
    // admission granted through the dead worker does not come back.
    const moved = socket();
    expect(b.open(moved, locator(43), KEY_A, false).kind).toBe("opened");
    expect(b.relayLocator(arrival)).toBeUndefined();
    // A new arrival the moved door accepts is eligible.
    const next = socket();
    b.knock(next, knockId(511), locator(43));
    b.accept(moved, knockId(511));
    expect(b.relayLocator(next)).toBe(locator(43));
    b.end(next, knockId(511), "done");
    expect(b.relayLocator(next)).toBe(locator(43));
  });

  test("the holder's worker refuses a knock when its door is busy or gone", () => {
    const { workers, flush } = host(2);
    const [a, b] = workers as [DoorRegistry, DoorRegistry];
    const holder = socket();
    a.open(holder, locator(21), KEY_A, false);
    flush();
    const arrivals = Array.from({ length: 5 }, () => socket());
    for (let i = 0; i < 5; i++)
      b.knock(arrivals[i]!, knockId(50 + i), locator(21));
    flush();
    expect(holder.take("doorKnocked")).toHaveLength(4);
    expect(arrivals[4]!.take("doorBusy")).toHaveLength(1);
    // The door closes while a knock is on its way.
    a.close(holder, locator(21));
    const late = socket();
    b.knock(late, knockId(60), locator(21));
    flush();
    expect(late.take("doorAbsent")).toHaveLength(1);
    expect(b.counts().knocks).toBe(0);
  });

  test("a grace on one worker holds the door on the others", () => {
    const { workers, flush, clock } = host(2);
    const [a, b] = workers as [DoorRegistry, DoorRegistry];
    const holder = socket();
    a.open(holder, locator(22), KEY_A, false);
    flush();
    a.socketClosed(holder);
    flush();
    expect(b.open(socket(), locator(22), KEY_B, false)).toEqual({
      kind: "held",
      doorKey: KEY_A,
    });
    const arrival = socket();
    expect(b.knock(arrival, knockId(70), locator(22))).toBe("absent");
    // The certified key opens it on B, and A's grace ends.
    expect(b.open(socket(), locator(22), KEY_A, false)).toEqual({
      kind: "opened",
    });
    flush();
    expect(a.counts().grace).toBe(0);
    expect(a.counts().remote).toBe(1);
    clock.advance(DOOR_LIMITS.graceMs);
    flush();
    expect(b.counts().doors).toBe(1);
  });

  test("the grace ends on every worker after 120 s", () => {
    const { workers, flush, clock } = host(3);
    const holder = socket();
    workers[0]!.open(holder, locator(23), KEY_A, false);
    flush();
    workers[0]!.socketClosed(holder);
    flush();
    clock.advance(DOOR_LIMITS.graceMs);
    flush();
    for (const registry of workers)
      expect(registry.counts()).toEqual({
        doors: 0,
        grace: 0,
        remote: 0,
        remoteGrace: 0,
        knocks: 0,
        sockets: 0,
      });
  });

  test("a swap with the same key across workers moves the door", () => {
    const { workers, flush } = host(2);
    const [a, b] = workers as [DoorRegistry, DoorRegistry];
    const holder = socket();
    a.open(holder, locator(24), KEY_A, false);
    flush();
    const successor = socket();
    expect(b.open(successor, locator(24), KEY_A, false)).toEqual({
      kind: "held",
      doorKey: KEY_A,
    });
    expect(b.open(successor, locator(24), KEY_A, true)).toEqual({
      kind: "opened",
    });
    flush();
    expect(holder.take("doorReplaced")).toHaveLength(1);
    expect(a.counts().doors).toBe(0);
    const arrival = socket();
    expect(a.knock(arrival, knockId(80), locator(24))).toBe("forwarded");
    flush();
    expect(successor.take("doorKnocked")).toHaveLength(1);
  });

  test("two workers opening one free door at once agree: the older keeps it", () => {
    const { workers, flush, clock } = host(2);
    const [a, b] = workers as [DoorRegistry, DoorRegistry];
    const first = socket();
    const second = socket();
    a.open(first, locator(25), KEY_A, false);
    clock.advance(1);
    b.open(second, locator(25), KEY_B, false);
    flush();
    expect(first.take("doorReplaced")).toHaveLength(0);
    expect(second.take("doorReplaced")).toHaveLength(1);
    expect(a.counts().doors + b.counts().doors).toBe(1);
    expect(b.open(second, locator(25), KEY_B, false)).toEqual({
      kind: "held",
      doorKey: KEY_A,
    });
  });

  test("two swaps with the same key at once: the newer keeps the door", () => {
    const { workers, flush, clock } = host(3);
    const [a, b, c] = workers as [DoorRegistry, DoorRegistry, DoorRegistry];
    const holder = socket();
    a.open(holder, locator(26), KEY_A, false);
    flush();
    const one = socket();
    const two = socket();
    b.open(one, locator(26), KEY_A, true);
    clock.advance(1);
    c.open(two, locator(26), KEY_A, true);
    flush();
    expect(holder.take("doorReplaced")).toHaveLength(1);
    expect(one.take("doorReplaced")).toHaveLength(1);
    expect(two.take("doorReplaced")).toHaveLength(0);
    expect(workers.map((w) => w.counts().doors)).toEqual([0, 0, 1]);
  });

  test("a worker that dies takes its doors and knocks with it", () => {
    const { workers, flush, kill } = host(2);
    const [a, b] = workers as [DoorRegistry, DoorRegistry];
    const holder = socket();
    a.open(holder, locator(27), KEY_A, false);
    flush();
    const arrival = socket();
    b.knock(arrival, knockId(90), locator(27));
    flush();
    kill(0);
    expect(arrival.take("doorEnd")[0]).toMatchObject({ reason: "gone" });
    expect(b.counts()).toMatchObject({ remote: 0, knocks: 0 });
    // The holder reopens on the surviving worker: no grace state there.
    expect(b.open(socket(), locator(27), KEY_A, false)).toEqual({
      kind: "opened",
    });
  });

  test("a new link learns what the other worker holds", () => {
    const { workers } = host(2);
    const [a] = workers as [DoorRegistry, DoorRegistry];
    const holder = socket();
    const gone = socket();
    a.open(holder, locator(28), KEY_A, false);
    a.open(gone, locator(29), KEY_B, false);
    a.socketClosed(gone);
    const messages = a.announcements();
    expect(messages.map((m) => m[0]).sort()).toEqual(["o", "w"]);
    const late = new DoorRegistry(new ManualClock());
    late.attach("late", {
      send: () => true,
      broadcast: () => {},
      linked: () => true,
    });
    for (const message of messages) late.fromSibling("worker-0", message);
    expect(late.open(socket(), locator(28), KEY_B, false)).toEqual({
      kind: "held",
      doorKey: KEY_A,
    });
    expect(late.open(socket(), locator(29), KEY_A, false)).toEqual({
      kind: "held",
      doorKey: KEY_B,
    });
  });
});
