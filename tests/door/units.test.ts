/**
 * The parts of door mode that need no database: the online-guess limits
 * (knockLimits.ts) and the day tags that stand in for locators (tags.ts).
 * The door table's rules are tested against PostgreSQL in doorStore.
 */
import { describe, expect, test } from "bun:test";

import { KnockLimits } from "../../src/door/knockLimits";
import { DOOR_LIMITS } from "../../src/door/protocol";
import {
  DoorTags,
  doorTagSecret,
  untilNextDay,
  utcDay,
} from "../../src/door/tags";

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

  test("a /48 that hands each knock to a fresh /64 meets the backoff of six sources (finding 2)", () => {
    let now = 0;
    const limits = new KnockLimits(() => now);
    const aggregate = "2001:db8:1::/48";
    let fresh = 0;
    const next = () => ({
      key: `2001:db8:1:${(fresh++).toString(16)}::/64`,
      aggregate,
    });
    // Every knock from a new /64, every one charged: no /64 ever reaches its
    // own backoff, but the aggregate does after six sources' worth.
    let admitted = 0;
    for (let i = 0; i < 200; i++) {
      const source = next();
      if (limits.admit(source).admitted) {
        admitted++;
        limits.refused(source);
      }
      now += 1_000;
    }
    expect(KnockLimits.aggregateBackoffMs(17)).toBe(0);
    expect(KnockLimits.aggregateBackoffMs(18)).toBe(500);
    expect(KnockLimits.aggregateBackoffMs(24)).toBe(1_000);
    // In 200 s without the aggregate's backoff it would have had 200 (60 a
    // minute); with it, the waits grow as for six sources.
    expect(admitted).toBeLessThan(60);
    expect(limits.aggregateRefusalsOf(next())).toBe(admitted);
    // A source elsewhere is not slowed.
    expect(
      limits.admit({ key: "2001:db8:2::/64", aggregate: "2001:db8:2::/48" })
        .admitted,
    ).toBe(true);
  });

  test("a charge taken back when the knock turns out accepted leaves no trace", () => {
    let now = 0;
    const limits = new KnockLimits(() => now);
    const source = { key: "192.0.2.7", aggregate: "192.0.2.0/24" };
    for (let i = 0; i < 3; i++) {
      now += 10;
      limits.refused(source);
    }
    now += 10;
    const charge = limits.refused(source);
    expect(limits.refusalsOf(source)).toBe(4);
    limits.forgive(source, charge);
    expect(limits.refusalsOf(source)).toBe(3);
    expect(limits.aggregateRefusalsOf(source)).toBe(3);
  });

  test("on a shared port the per-minute knocks are divided by the workers", () => {
    const limits = new KnockLimits(() => 0, 100, 3);
    const source = { key: "192.0.2.8", aggregate: "192.0.2.0/24" };
    for (let i = 0; i < 4; i++)
      expect(limits.admit(source).admitted).toBe(true);
    expect(limits.admit(source).admitted).toBe(false);
  });

  test("the tables are bounded", () => {
    const limits = new KnockLimits(() => 0, 100);
    for (let i = 0; i < 1_000; i++)
      limits.admit({ key: `k${String(i)}`, aggregate: `a${String(i)}` });
    expect(limits.size).toEqual({ sources: 100, aggregates: 100 });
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
