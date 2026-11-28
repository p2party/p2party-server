import { describe, expect, test } from "bun:test";

import {
  newTableEntry,
  SocketTable,
  type SocketTier,
  type TableEntry,
} from "../../src/utils/socketTable";

/** mulberry32: a small seeded generator, so a failure can be replayed. */
const generator = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

interface Internals {
  tiers: Record<SocketTier, Map<TableEntry, true>>;
  rooms: Map<string, Map<string, TableEntry>>;
}

/**
 * The invariant, recounted by brute force over the live entries: each entry's
 * `shared` is the number of its rooms that hold another identity's entry, is
 * never negative, and its tier follows; the room index holds exactly the live
 * entries that list the room, one per identity, and no empty room.
 */
const check = (table: SocketTable, live: readonly TableEntry[]): void => {
  const { tiers, rooms } = table as unknown as Internals;
  for (const entry of live) {
    let shared = 0;
    for (const room of entry.rooms)
      if (
        live.some(
          (other) =>
            other !== entry &&
            other.identity !== entry.identity &&
            other.rooms.has(room),
        )
      )
        shared++;
    expect(entry.shared).toBeGreaterThanOrEqual(0);
    expect(entry.shared).toBe(shared);
    const tier: SocketTier =
      entry.identity === ""
        ? "pending"
        : entry.rooms.size === 0
          ? "roomless"
          : shared > 0
            ? "shared"
            : "alone";
    expect(entry.tier).toBe(tier);
    expect(tiers[tier].has(entry)).toBe(true);
    for (const room of entry.rooms)
      expect(rooms.get(room)?.get(entry.identity)).toBe(entry);
  }
  for (const [room, members] of rooms) {
    expect(members.size).toBeGreaterThan(0);
    for (const [identity, entry] of members) {
      expect(live).toContain(entry);
      expect(entry.identity).toBe(identity);
      expect(entry.rooms.has(room)).toBe(true);
    }
  }
  const tiered = Object.values(tiers).reduce((n, tier) => n + tier.size, 0);
  expect(tiered).toBe(live.length);
};

describe("socket table invariant", () => {
  test("the reviewer's sequence: a successor joining its predecessor's only room, then a later joiner", () => {
    const table = new SocketTable();
    const open = (identity: string) => {
      const entry = newTableEntry();
      table.attach(entry, () => {});
      table.authenticated(entry, identity);
      return entry;
    };
    // The predecessor lingers in the table, alone in its room.
    const predecessor = open("a");
    table.joined(predecessor, "room");
    const successor = open("a");
    table.joined(successor, "room");
    check(table, [predecessor, successor]);
    // B joins afterwards: both are in a room with another identity.
    const b = open("b");
    table.joined(b, "room");
    check(table, [predecessor, successor, b]);
    expect(successor.tier).toBe("shared");
    expect(b.tier).toBe("shared");
    table.left(successor, "room");
    check(table, [predecessor, successor, b]);
    expect(b.shared).toBe(0);
    const c = open("c");
    table.joined(c, "room");
    check(table, [predecessor, successor, b, c]);
    expect(b.tier).toBe("shared");
  });

  test("join, leave, replace and remove keep it in thousands of random sequences", () => {
    const seed = Number(process.env.SOCKET_TABLE_SEED ?? 20261128);
    const random = generator(seed);
    const pick = <T>(items: readonly T[]): T =>
      items[Math.floor(random() * items.length)]!;
    let operations = 0;
    try {
      for (let sequence = 0; sequence < 3000; sequence++) {
        const table = new SocketTable();
        const live: TableEntry[] = [];
        for (let step = 0; step < 40; step++) {
          operations++;
          const roll = random();
          if (roll < 0.25 || live.length === 0) {
            // A new socket, with a small pool of identities so successors
            // and predecessors of one identity meet in rooms.
            const entry = newTableEntry();
            table.attach(entry, () => {});
            if (random() < 0.9)
              table.authenticated(entry, pick(["a", "b", "c", "d"]));
            live.push(entry);
          } else if (roll < 0.6) {
            table.joined(pick(live), pick(["r1", "r2", "r3"]));
          } else if (roll < 0.8) {
            table.left(pick(live), pick(["r1", "r2", "r3"]));
          } else if (roll < 0.9) {
            const entry = pick(live);
            table.remove(entry);
            live.splice(live.indexOf(entry), 1);
          } else {
            // Eviction removes an entry the same way.
            const before = live.length;
            const evicted = new Set<TableEntry>();
            for (const entry of live) entry.evict = () => evicted.add(entry);
            if (table.evictLeastValuable())
              for (const entry of evicted) live.splice(live.indexOf(entry), 1);
            expect(live.length).toBeGreaterThanOrEqual(before - 1);
          }
          check(table, live);
        }
      }
    } catch (error) {
      throw new Error(
        `socket table invariant broken (seed ${String(seed)}, operation ${String(operations)}; replay with SOCKET_TABLE_SEED): ${String(error)}`,
      );
    }
  });
});
