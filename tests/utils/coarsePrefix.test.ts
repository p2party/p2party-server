import { describe, expect, test } from "bun:test";

import {
  AdmissionController,
  admissionAddress,
  admissionLimits,
  MAX_DEPARTURE_FRAMES_PER_COARSE_PREFIX_PER_MINUTE,
  MAX_FRAMES_PER_OFFLINE_ANNOUNCEMENT,
  type AdmissionLease,
} from "../../src/utils/admission";

const v6 = (address: string) => admissionAddress(address, null, false)!;
const established = new Date(0);

/**
 * Scaled down: 50 address and aggregate entries, 20 coarse ones; the coarse
 * prefix's limits are named so the tests do not depend on the defaults.
 */
const scaled = {
  ...admissionLimits,
  connections: 1000,
  unauthenticatedSharePercent: 100,
  trackedAddresses: 50,
  trackedCoarsePrefixes: 20,
  aggregateSharePercent: 5,
  coarseSharePercent: 15,
  attemptsPerAggregatePerMinute: 600,
  attemptsPerCoarsePrefixPerMinute: 3000,
};

/** One coarse prefix, 2001:db8::/32, floods the address and aggregate tables. */
const floodFromOneCoarsePrefix = (guard: AdmissionController) => {
  for (let i = 0; i < 400; i++)
    guard
      .reserve(
        v6(`2001:db8:${(i % 100).toString(16)}:${Math.floor(i / 100)}::1`),
      )
      ?.release();
};

describe("the coarse prefix and the overflow bucket", () => {
  test("with the address and aggregate tables full from one coarse prefix, its further untracked sources stop at its coarse limits", () => {
    let now = 100000;
    const guard = new AdmissionController(scaled, () => now);
    floodFromOneCoarsePrefix(guard);
    const tables = guard as unknown as {
      ips: { size: number };
      aggregates: { size: number };
    };
    expect(tables.ips.size).toBe(50);
    expect(tables.aggregates.size).toBe(50);

    // (a) A never-seen source in another coarse prefix is served.
    const fresh = guard.reserve("198.51.100.9")!;
    expect(fresh).toBeDefined();
    expect(fresh.authenticate("fresh")).toBe(true);
    expect(fresh.newIdentity()).toBe(true);
    expect(fresh.newMembership(established)).toBe(true);

    // (b) The flooding prefix's untracked aggregates share its coarse
    // attempts (3000 a minute, 400 spent) and its coarse sockets (15% of
    // 1000 = 150).
    const held: AdmissionLease[] = [];
    let admitted = 0;
    for (let i = 0; i < 4000; i++) {
      const lease = guard.reserve(v6(`2001:db8:${(1000 + i).toString(16)}::1`));
      if (!lease) continue;
      admitted++;
      if (held.length < 1000) held.push(lease);
    }
    expect(held.length).toBe(150);
    for (const lease of held.splice(0)) lease.release();
    for (let i = 0; i < 4000; i++)
      guard.reserve(v6(`2001:db8:${(9000 + i).toString(16)}::1`))?.release();
    expect(guard.reserve(v6("2001:db8:ffff::1"))).toBeUndefined();
    expect(guard.lastRefusal).toBe("source");
    expect(admitted).toBeLessThanOrEqual(3000 - 400);

    // (c) A socket whose address and aggregate are untracked is limited
    // before proof.
    now += 60000;
    const unproved = guard.reserve(v6("2001:db8:eeee::1"))!;
    let messages = 0;
    while (unproved.message() && messages < 100000) messages++;
    expect(messages).toBe(admissionLimits.unprovedMessagesPerSocketPerMinute);

    // (d) Departure frames from untracked sources stop at the coarse limit.
    let frames = 0;
    for (let i = 0; i < 200; i++) {
      const lease = guard.reserve(
        v6(`2001:db8:${(20000 + i).toString(16)}::1`),
      );
      if (!lease) break;
      expect(lease.authenticate(`leaver-${i}`)).toBe(true);
      if (lease.departureFrames(MAX_FRAMES_PER_OFFLINE_ANNOUNCEMENT))
        frames += MAX_FRAMES_PER_OFFLINE_ANNOUNCEMENT;
      lease.release();
    }
    expect(frames).toBeLessThanOrEqual(
      MAX_DEPARTURE_FRAMES_PER_COARSE_PREFIX_PER_MINUTE,
    );
    expect(frames).toBeGreaterThan(0);
  });

  test("with all three tables full, a new source is charged to the overflow bucket and tracked sources keep their own", () => {
    let now = 100000;
    const guard = new AdmissionController(scaled, () => now);
    // A tracked source spends its own attempts first.
    for (let i = 0; i < admissionLimits.attemptsPerIpPerMinute; i++)
      guard.reserve("192.0.2.7")?.release();
    expect(guard.reserve("192.0.2.7")).toBeUndefined();
    // One attempt from each of 40 IPv6 /32s fills the coarse table (20).
    for (let i = 0; i < 40; i++)
      guard.reserve(v6(`2001:${(0x1000 + i).toString(16)}::1`))?.release();
    const coarse = (guard as unknown as { coarse: { size: number } }).coarse;
    expect(coarse.size).toBe(20);

    const fresh = guard.reserve(v6("2001:aaaa::1"))!;
    expect(fresh).toBeDefined();
    expect(fresh.authenticate("fresh")).toBe(true);
    expect(fresh.newIdentity()).toBe(true);
    fresh.release();
    // Untracked sources share the overflow bucket's coarse-sized limits.
    let admitted = 0;
    for (let i = 0; i < 4000; i++) {
      const lease = guard.reserve(v6(`2001:${(0x2000 + i).toString(16)}::1`));
      if (!lease) continue;
      admitted++;
      lease.release();
    }
    expect(admitted).toBeLessThanOrEqual(3000);
    expect(guard.reserve(v6("2001:bbbb::1"))).toBeUndefined();
    // Tracked sources keep their own budgets: still refused, and an untouched
    // tracked one is still admitted.
    expect(guard.reserve("192.0.2.7")).toBeUndefined();
    expect(guard.reserve("192.0.2.8")).toBeDefined();
    now += 60001;
    expect(guard.reserve(v6("2001:bbbb::1"))).toBeDefined();
    expect(admitted).toBeGreaterThan(2900);
  });

  test("property: per window, admitted attempts and open sockets of a coarse prefix and of the overflow bucket stay within their limits", () => {
    const seed = Number(process.env.COARSE_PREFIX_SEED ?? 20261128);
    let state = seed;
    const random = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = (n: number) => Math.floor(random() * n);
    let now = 1_000_000;
    const limits = {
      ...admissionLimits,
      connections: 200,
      unauthenticatedSharePercent: 100,
      trackedAddresses: 8,
      trackedCoarsePrefixes: 4,
      connectionsPerIp: 5,
      aggregateSharePercent: 5,
      coarseSharePercent: 10,
      attemptsPerIpPerMinute: 10,
      attemptsPerAggregatePerMinute: 20,
      attemptsPerCoarsePrefixPerMinute: 40,
    };
    const socketLimit = Math.floor((200 * 10) / 100);
    const guard = new AdmissionController(limits, () => now);
    const coarse = (guard as unknown as { coarse: { has(k: string): boolean } })
      .coarse;
    /** Test-side windows, by bucket: start and admitted attempts. */
    const windows = new Map<string, { start: number; admitted: number }>();
    const open = new Map<AdmissionLease, string>();
    const charge = (bucket: string, admitted: boolean) => {
      let window = windows.get(bucket);
      if (!window || now - window.start >= 60000)
        windows.set(bucket, (window = { start: now, admitted: 0 }));
      if (admitted) window.admitted++;
      expect(window.admitted).toBeLessThanOrEqual(40);
    };
    try {
      for (let step = 0; step < 20000; step++) {
        now += pick(400);
        if (random() < 0.3 && open.size > 0) {
          const leases = [...open.keys()];
          const lease = leases[pick(leases.length)]!;
          lease.release();
          open.delete(lease);
          continue;
        }
        const ipv6 = random() < 0.5;
        const c = pick(8);
        const a = pick(6);
        const h = pick(6);
        const ip = ipv6
          ? v6(`2001:${(0x100 + c).toString(16)}:${a}:${h}::1`)
          : `10.${c}.${a}.${h + 1}`;
        const key = ipv6
          ? `untrusted|2001:${(0x100 + c).toString(16)}::/32`
          : `untrusted|10.${c}.0.0/16`;
        const lease = guard.reserve(ip);
        const bucket = coarse.has(key) ? key : "overflow";
        charge(bucket, lease !== undefined);
        if (lease) open.set(lease, bucket);
        const counts = new Map<string, number>();
        for (const held of open.values())
          counts.set(held, (counts.get(held) ?? 0) + 1);
        for (const count of counts.values())
          expect(count).toBeLessThanOrEqual(socketLimit);
      }
    } catch (error) {
      throw new Error(
        `coarse prefix property broken (seed ${String(seed)}; replay with COARSE_PREFIX_SEED): ${String(error)}`,
      );
    }
  });

  test("a socket without proof sending one message a second for minutes is not refused; the limit plus one within a minute is", () => {
    let now = 100000;
    const guard = new AdmissionController(admissionLimits, () => now);
    const steady = guard.reserve("192.0.2.1")!;
    // Five minutes, past four times the address's attempts a minute.
    for (let second = 0; second < 300; second++) {
      expect(steady.message()).toBe(true);
      now += 1000;
    }
    const burst = guard.reserve("198.51.100.1")!;
    for (let i = 0; i < admissionLimits.unprovedMessagesPerSocketPerMinute; i++)
      expect(burst.message()).toBe(true);
    expect(burst.message()).toBe(false);
  });
});
