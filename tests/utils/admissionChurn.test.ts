import { describe, expect, test } from "bun:test";

import {
  AdmissionController,
  admissionAddress,
  admissionLimits,
  EVICTED_CLOSE_REASON,
} from "../../src/utils/admission";

const v6 = (address: string) => admissionAddress(address, null, false)!;

describe("churn cannot take accounting state it has not paid for", () => {
  test("one aggregate cycling through fresh address keys does not stop a source from another aggregate being admitted", () => {
    let now = 100000;
    const guard = new AdmissionController(
      { ...admissionLimits, trackedAddresses: 2000 },
      () => now,
    );
    const ips = (guard as unknown as { ips: { size: number } }).ips;
    let key = 0;
    // One IPv6 /48 makes 5000 upgrades a minute, each from a /64 it has not
    // used before, for three minutes.
    for (let minute = 0; minute < 3; minute++) {
      for (let i = 0; i < 5000; i++) {
        now += 12;
        guard
          .reserve(v6(`2001:db8:aaaa:${(key++ % 65536).toString(16)}::1`))
          ?.release();
        if (i % 500 === 0) {
          // A source of another aggregate, new to the table, is admitted.
          const other = guard.reserve(
            `198.51.${minute}.${String((i / 500) % 250)}`,
          );
          expect(other).toBeDefined();
          other?.release();
        }
      }
      // In its first minute the /48 made one address entry per attempt it
      // had budget for, not one per key it tried. Later entries replace
      // ones more than a minute old, so at most two windows' worth are
      // ever recent, below this table's capacity.
      if (minute === 0)
        expect(ips.size).toBeLessThanOrEqual(
          admissionLimits.attemptsPerAggregatePerMinute + 10,
        );
    }
  });

  test("an evicted socket that may still hold unsent bytes keeps counting against its source until the linger ends", () => {
    let now = 100000;
    const lingering: (() => void)[] = [];
    const guard = new AdmissionController(
      {
        ...admissionLimits,
        connections: 2,
        coarseSharePercent: 100,
        connectionsPerIp: 1,
        unauthenticatedSharePercent: 100,
      },
      () => now,
      (release: () => void) => lingering.push(release),
    );
    const closes: Record<string, { code: number; reason: string }[]> = {};
    const terminated: string[] = [];
    const open = (ip: string, name: string, holdsBytes: boolean) => {
      const lease = guard.reserve(ip)!;
      expect(lease).toBeDefined();
      closes[name] = [];
      lease.attach(
        (code, reason) => closes[name]!.push({ code, reason }),
        () => holdsBytes,
        () => terminated.push(name),
      );
      expect(lease.authenticate(name)).toBe(true);
      lease.current();
      return lease;
    };
    // A client that stopped reading, then an idle one; the table is full.
    open("198.51.100.1", "slow", true);
    now += 1000;
    open("198.51.101.1", "idle", false);
    // A newcomer takes the slow socket's seat at once.
    const newcomer = guard.reserve("203.0.113.1");
    expect(newcomer).toBeDefined();
    expect(closes.slow).toEqual([{ code: 1013, reason: EVICTED_CLOSE_REASON }]);
    // But the slow socket's unsent bytes still count against its address:
    // a replacement from it is refused until the linger ends, and evicts
    // nobody.
    expect(guard.reserve("198.51.100.1")).toBeUndefined();
    expect(guard.lastRefusal).toBe("source");
    expect(closes.idle).toEqual([]);
    expect(lingering).toHaveLength(1);
    lingering.shift()!();
    newcomer!.release();
    expect(guard.reserve("198.51.100.1")).toBeDefined();
    expect(terminated).toEqual([]);
  });

  test("evicted sockets that may hold bytes linger only up to their share; past it they are ended at once", () => {
    const lingering: (() => void)[] = [];
    const guard = new AdmissionController(
      {
        ...admissionLimits,
        connections: 50,
        coarseSharePercent: 100,
        lingeringSharePercent: 2,
        unauthenticatedSharePercent: 100,
      },
      () => 100000,
      (release) => lingering.push(release),
    );
    expect(guard.lingeringConnections).toBe(1);
    const ended: string[] = [];
    const closed: string[] = [];
    for (let i = 0; i < 50; i++) {
      const lease = guard.reserve(`198.51.${i}.1`)!;
      lease.attach(
        () => closed.push(`slow-${i}`),
        () => true,
        () => ended.push(`slow-${i}`),
      );
      expect(lease.authenticate(`slow-${i}`)).toBe(true);
      lease.current();
    }
    // Two newcomers evict the two longest idle: the first lingers, the
    // share is then full, so the second is ended without a close frame.
    expect(guard.reserve("203.0.113.1")).toBeDefined();
    expect(guard.reserve("203.0.114.2")).toBeDefined();
    expect(closed).toEqual(["slow-0"]);
    expect(ended).toEqual(["slow-1"]);
    // Once the first one's linger ends, the share has room again.
    lingering.shift()!();
    expect(guard.reserve("203.0.115.3")).toBeDefined();
    expect(closed).toEqual(["slow-0", "slow-2"]);
    expect(ended).toEqual(["slow-1"]);
  });
});
