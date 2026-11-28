import { describe, expect, test } from "bun:test";

import {
  AdmissionController,
  admissionAddress,
  admissionLimits,
} from "../../src/utils/admission";

const v6 = (address: string) => admissionAddress(address, null, false)!;
const established = new Date(0);

/** Fill the address table with entries used within the last minute. */
const floodAddresses = (guard: AdmissionController, count: number) => {
  // Many /48s, each within its own attempt budget, each /64 fresh.
  for (let i = 0; i < count; i++)
    guard
      .reserve(
        v6(`2001:db8:${(i >> 8).toString(16)}:${(i & 0xff).toString(16)}::1`),
      )
      ?.release();
};

/** Fill the aggregate table: one attempt from each of `count` /48s. */
const floodAggregates = (guard: AdmissionController, count: number) => {
  for (let i = 0; i < count; i++)
    guard.reserve(v6(`2001:db9:${i.toString(16)}::1`))?.release();
};

describe("a full accounting table is never by itself a reason to refuse", () => {
  test("with the address table full, a new source is admitted and held to its aggregate's limits", () => {
    let now = 100000;
    const guard = new AdmissionController(
      {
        ...admissionLimits,
        trackedAddresses: 200,
        connections: 1000,
        aggregateSharePercent: 1,
        unauthenticatedSharePercent: 100,
      },
      () => now,
    );
    const ips = (guard as unknown as { ips: { size: number } }).ips;
    // A tracked source that spent its attempts before the flood.
    for (let i = 0; i < admissionLimits.attemptsPerIpPerMinute; i++)
      guard.reserve("192.0.2.7")?.release();
    expect(guard.reserve("192.0.2.7")).toBeUndefined();
    floodAddresses(guard, 1000);
    expect(ips.size).toBe(200);
    // Never seen: no address entry fits, so its aggregate alone counts it.
    const fresh = guard.reserve("198.51.100.9");
    expect(fresh).toBeDefined();
    expect(fresh!.authenticate("fresh")).toBe(true);
    expect(fresh!.newIdentity()).toBe(true);
    expect(fresh!.newMembership(established)).toBe(true);
    // The aggregate's socket share (1% of 1000 = 10) bounds the untracked
    // address: it cannot hold more than its /24 may.
    let held = 1;
    while (guard.reserve("198.51.100.9")) held++;
    expect(held).toBe(10);
    // Tracked sources keep their limits: no budget was reset.
    expect(guard.reserve("192.0.2.7")).toBeUndefined();
    now += 60001;
    expect(guard.reserve("192.0.2.7")).toBeDefined();
  });

  test("with the aggregate table full too, a new source is admitted and counted on its coarse prefix", () => {
    const now = 100000;
    const guard = new AdmissionController(
      {
        ...admissionLimits,
        trackedAddresses: 100,
        connections: 1000,
        unauthenticatedSharePercent: 100,
        newIdentitiesPerMinute: 3,
      },
      () => now,
    );
    const aggregates = (guard as unknown as { aggregates: { size: number } })
      .aggregates;
    floodAggregates(guard, 500);
    expect(aggregates.size).toBe(100);
    const fresh = guard.reserve("203.0.113.9");
    expect(fresh).toBeDefined();
    expect(fresh!.authenticate("fresh")).toBe(true);
    // Its coarse prefix's budgets and the process backstop still bind.
    let identities = 0;
    for (let i = 0; i < 10; i++) {
      const lease = guard.reserve(`203.0.${114 + i}.9`)!;
      expect(lease.authenticate(`untracked-${i}`)).toBe(true);
      if (lease.newIdentity()) identities++;
    }
    expect(identities).toBe(3);
    // Untracked aggregates of one /16 share its socket share (15% of 1000):
    // the /16 is refused past it, and nobody is evicted for it.
    let admitted = 0;
    let evicted = 0;
    for (let i = 0; i < 1500; i++) {
      const lease = guard.reserve(`203.1.${i >> 8}.${i & 0xff}`);
      if (!lease) continue;
      admitted++;
      lease.attach(() => evicted++);
    }
    expect(admitted).toBe(150);
    expect(evicted).toBe(0);
    expect(guard.lastRefusal).toBe("source");
  });
});
