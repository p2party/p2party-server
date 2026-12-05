/**
 * The parts of door mode that need no database: the online-guess limits
 * (knockLimits.ts), the relay grants per source (relay/sourceGrants.ts), the
 * door clock (clock.ts) and the day tags that stand in for locators
 * (tags.ts).
 * The door table's rules are tested against PostgreSQL in doorStore.
 */
import { describe, expect, test } from "bun:test";

import { DoorClock } from "../../src/door/clock";
import { KnockLimits } from "../../src/door/knockLimits";
import { DOOR_LIMITS } from "../../src/door/protocol";
import {
  DoorTags,
  doorTagSecret,
  untilNextDay,
  utcDay,
} from "../../src/door/tags";

describe("knock limits", () => {
  const door = "door-one";
  test("500 ms × 2^(n−3), up to five minutes", () => {
    expect(KnockLimits.backoffMs(2)).toBe(0);
    expect(KnockLimits.backoffMs(3)).toBe(500);
    expect(KnockLimits.backoffMs(4)).toBe(1_000);
    expect(KnockLimits.backoffMs(12)).toBe(256_000);
    expect(KnockLimits.backoffMs(13)).toBe(300_000);
    expect(KnockLimits.backoffMs(40)).toBe(300_000);
  });

  test("ten a minute per source, sixty per aggregate, charges for ten minutes", () => {
    let now = 0;
    const limits = new KnockLimits(() => now);
    const source = { key: "192.0.2.1", aggregate: "192.0.2.0/24" };
    for (let i = 0; i < 10; i++)
      expect(limits.admit(source, door).admitted).toBe(true);
    expect(limits.admit(source, door)).toEqual({
      admitted: false,
      retryAfterSeconds: 60,
    });
    // At any door: the per-minute counts are the source's.
    expect(limits.admit(source, "door-two").admitted).toBe(false);
    // Other addresses of the /24 share 60.
    for (let i = 2; i < 7; i++)
      for (let k = 0; k < 10; k++)
        expect(
          limits.admit(
            { key: `192.0.2.${String(i)}`, aggregate: source.aggregate },
            door,
          ).admitted,
        ).toBe(true);
    expect(
      limits.admit({ key: "192.0.2.99", aggregate: source.aggregate }, door)
        .admitted,
    ).toBe(false);
    now = 60_000;
    expect(limits.admit(source, door).admitted).toBe(true);
    // Three charges: the next knock waits 500 ms after the last charge.
    for (let i = 0; i < 3; i++) limits.refused(source, door);
    expect(limits.admit(source, door)).toEqual({
      admitted: false,
      retryAfterSeconds: 1,
    });
    now += 500;
    expect(limits.admit(source, door).admitted).toBe(true);
    // A fourth: one second after that knock.
    limits.refused(source, door);
    now += 999;
    expect(limits.admit(source, door).admitted).toBe(false);
    now += 1;
    expect(limits.admit(source, door).admitted).toBe(true);
    // Ten minutes later the charges are forgotten.
    now += DOOR_LIMITS.refusalWindowMs;
    expect(limits.refusalsOf(source, door)).toBe(0);
  });

  test("charges are kept per door: a source refused at one door knocks at another at once (L3)", () => {
    let now = 0;
    const limits = new KnockLimits(() => now);
    const source = { key: "192.0.2.3", aggregate: "192.0.2.0/24" };
    // A hostile holder refuses every PIN at its own door.
    for (let i = 0; i < 12; i++) limits.refused(source, "hostile");
    expect(limits.admit(source, "hostile").admitted).toBe(false);
    // The source and its /24 are not slowed anywhere else.
    expect(limits.admit(source, door)).toEqual({ admitted: true });
    expect(
      limits.admit({ key: "192.0.2.4", aggregate: source.aggregate }, door),
    ).toEqual({ admitted: true });
    expect(limits.refusalsOf(source, door)).toBe(0);
    expect(limits.aggregateRefusalsOf(source, "hostile")).toBe(12);
  });

  test("a /48 that hands each knock at a door to a fresh /64 meets the backoff of one source there (finding 2, M4)", () => {
    let now = 0;
    const limits = new KnockLimits(() => now);
    const aggregate = "2001:db8:1::/48";
    let fresh = 0;
    const next = () => ({
      key: `2001:db8:1:${(fresh++).toString(16)}::/64`,
      aggregate,
    });
    // Every knock from a new /64, every one charged: no /64 ever reaches its
    // own backoff, but the aggregate does, after three.
    let admitted = 0;
    for (let i = 0; i < 200; i++) {
      const source = next();
      if (limits.admit(source, door).admitted) {
        admitted++;
        limits.refused(source, door);
      }
      now += 1_000;
    }
    // In 200 s without the aggregate's backoff it would have had 200 (60 a
    // minute); with it, the waits grow as for one source: 3 at once, then
    // after 0.5, 1, 2, 4, 8, 16, 32 and 64 s, then 128 s.
    expect(admitted).toBeLessThan(15);
    expect(limits.aggregateRefusalsOf(next(), door)).toBe(admitted);
    // A source elsewhere is not slowed, nor this /48 at another door.
    expect(
      limits.admit(
        { key: "2001:db8:2::/64", aggregate: "2001:db8:2::/48" },
        door,
      ).admitted,
    ).toBe(true);
    expect(limits.admit(next(), "door-two").admitted).toBe(true);
  });

  test("a charge taken back when the knock turns out accepted leaves no trace", () => {
    let now = 0;
    const limits = new KnockLimits(() => now);
    const source = { key: "192.0.2.7", aggregate: "192.0.2.0/24" };
    for (let i = 0; i < 3; i++) {
      now += 10;
      limits.refused(source, door);
    }
    now += 10;
    const charge = limits.refused(source, door);
    expect(limits.refusalsOf(source, door)).toBe(4);
    limits.forgive(source, door, charge);
    expect(limits.refusalsOf(source, door)).toBe(3);
    expect(limits.aggregateRefusalsOf(source, door)).toBe(3);
  });

  test("on a shared port the per-minute knocks are divided by the workers", () => {
    const limits = new KnockLimits(() => 0, 100, 3);
    const source = { key: "192.0.2.8", aggregate: "192.0.2.0/24" };
    for (let i = 0; i < 4; i++)
      expect(limits.admit(source, door).admitted).toBe(true);
    expect(limits.admit(source, door).admitted).toBe(false);
  });

  test("the tables are bounded", () => {
    const limits = new KnockLimits(() => 0, 100);
    for (let i = 0; i < 1_000; i++)
      limits.admit(
        { key: `k${String(i)}`, aggregate: `a${String(i)}` },
        `d${String(i)}`,
      );
    expect(limits.size).toEqual({
      sources: 100,
      aggregates: 100,
      failures: 100,
    });
  });
});

describe("the door clock (L1)", () => {
  test("a worker whose own clock is off by a day, or by 90 s, keeps PostgreSQL's time to within the round trip", async () => {
    const database = Date.UTC(2026, 11, 6, 23, 59, 30);
    for (const skew of [86_400_000, 90_000, -90_000]) {
      let local = database + skew;
      const clock = new DoorClock(
        {
          databaseTime: async () => {
            local += 40; // a 40 ms round trip, the answer in its middle
            const answer = database;
            local += 40;
            return answer;
          },
        },
        () => local,
      );
      expect(Math.abs(clock.now() - database)).toBeGreaterThan(2_000);
      await clock.sync();
      // 40 ms after the database answered, by its clock.
      expect(clock.now() - database).toBe(40);
      expect(utcDay(clock.now())).toBe(utcDay(database));
    }
  });
});

describe("door tags", () => {
  const locator = "ab".repeat(64);

  test("one tag per locator and UTC day, the same for every worker with the secret", () => {
    const secret = Buffer.from("s".repeat(32));
    const day = utcDay(Date.UTC(2026, 11, 5, 12));
    const a = new DoorTags(secret);
    const b = new DoorTags(Buffer.from("s".repeat(32)));
    expect(a.tag(locator, day)).toEqual(b.tag(locator, day));
    expect(a.tag(locator, day)).toHaveLength(64);
    // The next day's key gives another tag: yesterday's rows match nothing.
    expect(a.tag(locator, day + 1)).not.toEqual(a.tag(locator, day));
    // Another secret, another tag; and no tag contains the locator.
    expect(
      new DoorTags(Buffer.from("t".repeat(32))).tag(locator, day),
    ).not.toEqual(a.tag(locator, day));
    expect(a.tag(locator, day).toString("hex")).not.toContain(locator);
  });

  test("the day turns at UTC midnight", () => {
    const midnight = Date.UTC(2026, 11, 6);
    expect(utcDay(midnight - 1) + 1).toBe(utcDay(midnight));
    expect(untilNextDay(midnight - 1_000)).toBe(1_000);
  });

  test("DOOR_TAG_SECRET: required, at least 32 bytes, no fallback to the database URL", () => {
    expect(() => doorTagSecret({ DOOR_TAG_SECRET: "short" })).toThrow();
    expect(() => doorTagSecret({})).toThrow(/DOOR_TAG_SECRET must be set/);
    expect(() => doorTagSecret({ DATABASE_URL: "postgresql://a@b/c" })).toThrow(
      /DOOR_TAG_SECRET must be set/,
    );
    expect(() => doorTagSecret({ DOOR_TAG_SECRET: "" })).toThrow();
    expect(doorTagSecret({ DOOR_TAG_SECRET: "x".repeat(32) }).toString()).toBe(
      "x".repeat(32),
    );
  });

  test("a tag key read lazily is read once, at the first tag", () => {
    let reads = 0;
    const lazy = new DoorTags(() => {
      reads++;
      return Buffer.alloc(32, 3);
    });
    expect(reads).toBe(0);
    const eager = new DoorTags(Buffer.alloc(32, 3));
    const locator = "ef".repeat(64);
    expect(lazy.tag(locator, 1)).toEqual(eager.tag(locator, 1));
    expect(lazy.tag(locator, 2)).toEqual(eager.tag(locator, 2));
    expect(reads).toBe(1);
  });
});
