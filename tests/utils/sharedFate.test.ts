import { describe, expect, test } from "bun:test";

import {
  AdmissionController,
  admissionAddress,
  admissionLimits,
} from "../../src/utils/admission";

const v6 = (address: string) => admissionAddress(address, null, false)!;

interface Table {
  size: number;
  buckets: Map<string, { count: number; messages: number }>;
}
const tables = (guard: AdmissionController) =>
  guard as unknown as { ips: Table; aggregates: Table; coarse: Table };
const count = (table: Table, key: string) =>
  table.buckets.get(`untrusted|${key}`)?.count ?? 0;

describe("a refused attempt spends nobody else's budget", () => {
  test("one address asking 100 times its limit charges its aggregate and coarse prefix at most its own limit", () => {
    const guard = new AdmissionController(admissionLimits, () => 100000);
    const limit = admissionLimits.attemptsPerIpPerMinute;
    for (let i = 0; i < 100 * limit; i++)
      guard.reserve("198.51.100.1")?.release();
    const t = tables(guard);
    expect(count(t.aggregates, "198.51.100.0/24")).toBeLessThanOrEqual(limit);
    expect(count(t.coarse, "198.51.0.0/16")).toBeLessThanOrEqual(limit);
    // A second address of the /24 and a third of another /24 of the /16.
    expect(guard.reserve("198.51.100.2")).toBeDefined();
    expect(guard.reserve("198.51.7.3")).toBeDefined();
  });

  test("one aggregate asking 100 times its limit charges its coarse prefix at most its own limit and makes at most that many address entries", () => {
    const guard = new AdmissionController(admissionLimits, () => 100000);
    const limit = admissionLimits.attemptsPerAggregatePerMinute;
    const t = tables(guard);
    const before = t.ips.size;
    for (let i = 0; i < 100 * limit; i++)
      guard
        .reserve(v6(`2001:db8:1:${(i & 0xffff).toString(16)}::1`))
        ?.release();
    expect(count(t.coarse, "2001:db8::/32")).toBeLessThanOrEqual(limit);
    expect(t.ips.size - before).toBeLessThanOrEqual(limit);
    expect(guard.reserve(v6("2001:db8:2::1"))).toBeDefined();
  });

  test("one coarse prefix asking 100 times its limit makes at most that many aggregate entries and leaves other prefixes alone", () => {
    const guard = new AdmissionController(admissionLimits, () => 100000);
    const limit = admissionLimits.attemptsPerCoarsePrefixPerMinute;
    const t = tables(guard);
    const before = t.aggregates.size;
    for (let i = 0; i < 100 * limit; i++)
      guard.reserve(v6(`2001:db8:${(i & 0xffff).toString(16)}::1`))?.release();
    expect(t.aggregates.size - before).toBeLessThanOrEqual(limit);
    expect(guard.reserve(v6("2001:db9::1"))).toBeDefined();
    expect(guard.reserve("203.0.113.1")).toBeDefined();
  });
});

test("an attempt refused for capacity charges its source nothing", () => {
  const guard = new AdmissionController(
    {
      ...admissionLimits,
      connections: 4,
      unauthenticatedSharePercent: 100,
      aggregateSharePercent: 100,
      coarseSharePercent: 100,
    },
    () => 100000,
  );
  // Four identities' sockets sharing a room: none can be evicted.
  const held = ["192.0.2.1", "192.0.2.2", "203.0.113.1", "203.0.113.2"].map(
    (address, i) => {
      const lease = guard.reserve(address)!;
      lease.attach(
        () => undefined,
        () => false,
        () => undefined,
        () => true,
      );
      expect(lease.authenticate(`identity-${String(i)}`)).toBe(true);
      lease.current();
      lease.joinedRoom("room");
      return lease;
    },
  );
  const limit = admissionLimits.attemptsPerCoarsePrefixPerMinute;
  for (let i = 0; i < 100 * limit; i++)
    expect(
      guard.reserve(v6(`2001:db8:${(i & 0xffff).toString(16)}::1`)),
    ).toBeUndefined();
  const t = tables(guard);
  expect(count(t.coarse, "2001:db8::/32")).toBe(0);
  expect(t.aggregates.size).toBe(2);
  // A seat frees: the prefix's next source is admitted.
  held[0]!.release();
  expect(guard.reserve(v6("2001:db8:ffff::1"))).toBeDefined();
});
