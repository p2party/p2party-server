import { describe, expect, test } from "bun:test";

import {
  AdmissionController,
  admissionLimits,
  EVICTED_CLOSE_REASON,
  type AdmissionLease,
} from "../../src/utils/admission";

/** A table of 20 sockets: 2 may be unauthenticated, 1 per /24 is no limit. */
const controller = () =>
  new AdmissionController(
    {
      ...admissionLimits,
      connections: 20,
      unauthenticatedSharePercent: 10,
      aggregateSharePercent: 100,
      coarseSharePercent: 100,
    },
    () => 100000,
  );

interface Socket {
  name: string;
  lease: AdmissionLease;
  closes: { code: number; reason: string }[];
}

const open = (
  guard: AdmissionController,
  name: string,
  index: number,
): Socket => {
  // A /16 of its own, so only the table, not a coarse share, is full.
  const lease = guard.reserve(`10.${index}.0.1`)!;
  expect(lease).toBeDefined();
  const socket: Socket = { name, lease, closes: [] };
  lease.attach((code, reason) => socket.closes.push({ code, reason }));
  return socket;
};

const current = (socket: Socket): Socket => {
  expect(socket.lease.authenticate(`identity-${socket.name}`)).toBe(true);
  socket.lease.current();
  return socket;
};

const evicted = (sockets: Socket[]) =>
  sockets.filter((s) => s.closes.length > 0).map((s) => s.name);

describe("eviction from a full socket table", () => {
  test("pending sockets go first, oldest first, then roomless, then alone; shared sockets never", () => {
    const guard = controller();
    const sockets: Socket[] = [];
    let n = 0;
    // 8 pairs sharing a room: protected.
    for (let pair = 0; pair < 8; pair++) {
      const a = current(open(guard, `shared-${pair}a`, n++));
      const b = current(open(guard, `shared-${pair}b`, n++));
      a.lease.joinedRoom(`room-${pair}`);
      b.lease.joinedRoom(`room-${pair}`);
      sockets.push(a, b);
    }
    const alone = current(open(guard, "alone", n++));
    alone.lease.joinedRoom("empty-room");
    const roomlessOld = current(open(guard, "roomless-old", n++));
    const roomlessNew = current(open(guard, "roomless-new", n++));
    const pending = open(guard, "pending", n++);
    sockets.push(alone, roomlessOld, roomlessNew, pending);
    // roomless-old was active most recently: roomless-new is now longest idle.
    roomlessOld.lease.activity();
    expect(guard.lastRefusal).toBeUndefined();

    const order: string[] = [];
    for (let i = 0; i < 4; i++) {
      const before = evicted(sockets);
      // Each newcomer logs in and joins one shared lobby.
      const newcomer = current(open(guard, `newcomer-${i}`, n++));
      newcomer.lease.joinedRoom("lobby");
      sockets.push(newcomer);
      order.push(...evicted(sockets).filter((name) => !before.includes(name)));
    }
    expect(order).toEqual(["pending", "roomless-new", "roomless-old", "alone"]);
    for (const name of order)
      expect(sockets.find((s) => s.name === name)!.closes).toEqual([
        { code: 1013, reason: EVICTED_CLOSE_REASON },
      ]);
  });

  test("an upgrade is refused for capacity only when nothing is evictable", () => {
    const guard = controller();
    const sockets: Socket[] = [];
    for (let pair = 0; pair < 10; pair++) {
      const a = current(open(guard, `a${pair}`, 2 * pair));
      const b = current(open(guard, `b${pair}`, 2 * pair + 1));
      a.lease.joinedRoom(`room-${pair}`);
      b.lease.joinedRoom(`room-${pair}`);
      sockets.push(a, b);
    }
    expect(guard.reserve("203.0.113.1")).toBeUndefined();
    expect(guard.lastRefusal).toBe("capacity");
    expect(evicted(sockets)).toEqual([]);
    // One partner leaves its room: the other is alone, so evictable.
    sockets[1]!.lease.leftRoom("room-0");
    expect(guard.reserve("203.0.113.1")).toBeDefined();
    // The one that left is roomless, and roomless goes before alone.
    expect(evicted(sockets)).toEqual(["b0"]);
  });

  test("a member whose partner closes stops being protected", () => {
    const guard = controller();
    const sockets: Socket[] = [];
    for (let pair = 0; pair < 10; pair++) {
      const a = current(open(guard, `a${pair}`, 2 * pair));
      const b = current(open(guard, `b${pair}`, 2 * pair + 1));
      a.lease.joinedRoom(`room-${pair}`);
      b.lease.joinedRoom(`room-${pair}`);
      sockets.push(a, b);
    }
    sockets[0]!.lease.release();
    // The slot it freed is taken; then a0's partner is the only evictable.
    expect(guard.reserve("203.0.113.1")).toBeDefined();
    expect(guard.reserve("203.0.113.2")).toBeDefined();
    expect(evicted(sockets)).toEqual(["b0"]);
    expect(guard.reserve("203.0.113.3")).toBeUndefined();
  });

  test("a replaced socket of the same identity is not another member", () => {
    const guard = controller();
    const sockets: Socket[] = [];
    for (let i = 0; i < 19; i++) {
      const s = current(open(guard, `s${i}`, i));
      s.lease.joinedRoom(`room-${i}`);
      sockets.push(s);
    }
    // A second socket of s0's identity joins s0's room: it takes s0's place
    // there instead of sharing the room with it.
    const successor = open(guard, "successor", 19);
    expect(successor.lease.authenticate("identity-s0")).toBe(true);
    successor.lease.current();
    successor.lease.joinedRoom("room-0");
    sockets.push(successor);
    // s0 is roomless now; the successor is alone, as every other socket.
    expect(guard.reserve("203.0.113.1")).toBeDefined();
    expect(evicted(sockets)).toEqual(["s0"]);
    expect(guard.reserve("203.0.113.2")).toBeDefined();
    expect(evicted(sockets)).toEqual(["s0", "s1"]);
  });

  test("unauthenticated sockets hold at most their share: the oldest makes room", () => {
    const guard = controller();
    const first = open(guard, "first", 0);
    const second = open(guard, "second", 1);
    const third = open(guard, "third", 2);
    expect(evicted([first, second, third])).toEqual(["first"]);
    // One that becomes current no longer counts.
    current(second);
    const fourth = open(guard, "fourth", 3);
    expect(evicted([first, second, third, fourth])).toEqual(["first"]);
    const fifth = open(guard, "fifth", 4);
    expect(evicted([first, second, third, fourth, fifth])).toEqual([
      "first",
      "third",
    ]);
  });

  test("upgrades still in their handshake are counted but cannot be evicted", () => {
    const guard = controller();
    expect(guard.reserve("198.51.0.1")).toBeDefined();
    expect(guard.reserve("198.51.1.1")).toBeDefined();
    // Two unauthenticated, neither attached yet.
    expect(guard.reserve("198.51.2.1")).toBeUndefined();
    expect(guard.lastRefusal).toBe("capacity");
  });

  test("the source's own budgets are checked before anyone is evicted", () => {
    const guard = new AdmissionController(
      {
        ...admissionLimits,
        connections: 4,
        coarseSharePercent: 100,
        connectionsPerIp: 1,
        unauthenticatedSharePercent: 100,
      },
      () => 100000,
    );
    const idle = ["198.51.0.1", "198.51.1.1", "198.51.2.1"].map((ip, i) => {
      const lease = guard.reserve(ip)!;
      const socket: Socket = { name: `idle-${i}`, lease, closes: [] };
      lease.attach((code, reason) => socket.closes.push({ code, reason }));
      return current(socket);
    });
    const crowded = guard.reserve("203.0.113.9")!;
    expect(crowded).toBeDefined();
    // The table is full; a second socket from 203.0.113.9 is past its own
    // limit and evicts nobody.
    expect(guard.reserve("203.0.113.9")).toBeUndefined();
    expect(guard.lastRefusal).toBe("source");
    expect(evicted(idle)).toEqual([]);
    expect(guard.reserve("192.0.2.1")).toBeDefined();
    expect(evicted(idle)).toEqual(["idle-0"]);
  });
});
