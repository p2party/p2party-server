import { describe, expect, test } from "bun:test";
import {
  AdmissionController,
  admissionAddress,
  admissionLimits,
} from "../../src/utils/admission";

describe("bounded signaling admission", () => {
  test("connection leases release exactly once and rate limits survive reconnects", () => {
    let now = 100000;
    const guard = new AdmissionController(
      { ...admissionLimits, connectionsPerIp: 1, attemptsPerIpPerMinute: 3 },
      () => now,
    );
    const first = guard.reserve("192.0.2.1")!;
    expect(first).toBeDefined();
    expect(guard.reserve("192.0.2.1")).toBeUndefined();
    first.release();
    first.release();
    expect(guard.reserve("192.0.2.1")).toBeDefined();
    expect(guard.reserve("192.0.2.1")).toBeUndefined();
    now += 60001;
    expect(guard.reserve("192.0.2.2")).toBeDefined();
  });

  test("unproved users cannot consume a known identity's quota", () => {
    const guard = new AdmissionController({
      ...admissionLimits,
      connectionsPerIdentity: 1,
    });
    const unproved = guard.reserve("192.0.2.1")!;
    const actual = guard.reserve("192.0.2.2")!;
    expect(actual.authenticate("victim")).toBe(true);
    expect(unproved.authenticate("victim")).toBe(false);
    actual.release();
    expect(unproved.authenticate("victim")).toBe(true);
  });

  test("identity message and room budgets survive socket replacement", () => {
    let now = 100000;
    const guard = new AdmissionController(
      {
        ...admissionLimits,
        messagesPerIdentityPerMinute: 2,
        roomMutationsPerIdentityPerMinute: 1,
      },
      () => now,
    );
    const first = guard.reserve("192.0.2.1")!;
    expect(first.authenticate("identity")).toBe(true);
    expect(first.message()).toBe(true);
    expect(first.message()).toBe(true);
    expect(first.roomMutation()).toBe(true);
    first.release();
    const next = guard.reserve("192.0.2.2")!;
    expect(next.authenticate("identity")).toBe(true);
    expect(next.message()).toBe(false);
    expect(next.roomMutation()).toBe(false);
    now += 60000;
    expect(next.message()).toBe(true);
    expect(next.roomMutation()).toBe(true);
  });

  test("roster snapshots refill one per interval after a burst, per identity", () => {
    let now = 100000;
    const guard = new AdmissionController(
      {
        ...admissionLimits,
        rosterSnapshotBurst: 3,
        rosterSnapshotIntervalMs: 2000,
      },
      () => now,
    );
    const unproved = guard.reserve("192.0.2.1")!;
    expect(unproved.rosterSnapshot()).toBe(false);
    const first = guard.reserve("192.0.2.2")!;
    expect(first.authenticate("identity")).toBe(true);
    for (let i = 0; i < 3; i++) expect(first.rosterSnapshot()).toBe(true);
    expect(first.rosterSnapshot()).toBe(false);
    // A replacement socket of the same identity shares the bucket.
    first.release();
    const next = guard.reserve("192.0.2.3")!;
    expect(next.authenticate("identity")).toBe(true);
    expect(next.rosterSnapshot()).toBe(false);
    now += 1999;
    expect(next.rosterSnapshot()).toBe(false);
    now += 1;
    expect(next.rosterSnapshot()).toBe(true);
    expect(next.rosterSnapshot()).toBe(false);
    // Another identity has its own.
    const other = guard.reserve("192.0.2.4")!;
    expect(other.authenticate("other")).toBe(true);
    expect(other.rosterSnapshot()).toBe(true);
    // A long pause refills to the burst, not beyond.
    now += 3600000;
    for (let i = 0; i < 3; i++) expect(next.rosterSnapshot()).toBe(true);
    expect(next.rosterSnapshot()).toBe(false);
  });

  test("peers requests and introductions have per-identity buckets of their own", () => {
    let now = 100000;
    const guard = new AdmissionController(admissionLimits, () => now);
    const lease = guard.reserve("192.0.2.1")!;
    expect(lease.peersRequest()).toBe(false);
    expect(lease.introductions("room-a")).toBe(false);
    expect(lease.authenticate("member")).toBe(true);
    // A reconnect may ask in every room at once, then four a second.
    let requests = 0;
    while (lease.peersRequest()) requests++;
    expect(requests).toBe(admissionLimits.roomsPerIdentity);
    now += 250;
    expect(lease.peersRequest()).toBe(true);
    expect(lease.peersRequest()).toBe(false);
    // Other frames are not charged to it.
    expect(lease.message()).toBe(true);
    // Introductions: 8 rounds into one room, then two a second; each room
    // has its own bucket.
    let rounds = 0;
    while (lease.introductions("room-a")) rounds++;
    expect(rounds).toBe(admissionLimits.introductionBurst);
    expect(lease.introductions("room-b")).toBe(true);
    now += 500;
    expect(lease.introductions("room-a")).toBe(true);
    expect(lease.introductions("room-a")).toBe(false);
    // At most one bucket per room the identity may hold.
    for (let room = 0; room < 200; room++) lease.introductions(`room-${room}`);
    const buckets = (
      guard as unknown as {
        identities: {
          use(
            key: string,
            now: number,
          ): { introductions: Map<string, unknown> };
        };
      }
    ).identities.use("member", now).introductions;
    expect(buckets.size).toBe(admissionLimits.roomsPerIdentity);
  });

  test("a full source table keeps entries that hold this minute's counts and serves the new key without one", () => {
    let now = 100000;
    const guard = new AdmissionController(
      { ...admissionLimits, trackedAddresses: 1, newIdentitiesPerMinute: 1 },
      () => now,
    );
    const ips = (
      guard as unknown as { ips: { size: number; has(key: string): boolean } }
    ).ips;
    guard.reserve("192.0.2.1")!.release();
    // Evicting 192.0.2.1's idle entry would reset its attempt count: it is
    // kept, and the newcomer is served without an entry of its own.
    expect(guard.reserve("198.51.100.1")).toBeDefined();
    expect(ips.size).toBe(1);
    expect(ips.has("untrusted|192.0.2.1")).toBe(true);
    now += 59999;
    expect(guard.reserve("198.51.100.1")).toBeDefined();
    expect(ips.has("untrusted|192.0.2.1")).toBe(true);
    // A minute after its last use the entry holds nothing and makes room.
    now += 60001;
    expect(guard.reserve("198.51.100.2")).toBeDefined();
    expect(ips.has("untrusted|192.0.2.1")).toBe(false);
    expect(ips.has("untrusted|198.51.100.2")).toBe(true);
    expect(guard.newIdentity()).toBe(true);
    expect(guard.newIdentity()).toBe(false);
    now += 60001;
    expect(guard.newIdentity()).toBe(true);
  });

  test("a full address table evicts only idle keys a minute old, least recently used first", () => {
    let now = 100000;
    const guard = new AdmissionController(
      { ...admissionLimits, trackedAddresses: 3, attemptsPerIpPerMinute: 1 },
      () => now,
    );
    const table = (
      guard as unknown as {
        ips: { size: number; has(key: string): boolean };
      }
    ).ips;
    for (const address of ["192.0.2.1", "198.51.100.2", "203.0.113.3"]) {
      guard.reserve(address)!.release();
      now += 1000;
    }
    // A refused attempt charges nothing and does not mark 192.0.2.1 used.
    expect(guard.reserve("192.0.2.1")).toBeUndefined();
    // No entry is a minute old: the newcomer is served without one.
    expect(guard.reserve("192.0.3.4")).toBeDefined();
    expect(table.has("untrusted|192.0.3.4")).toBe(false);

    now += 59000;
    // 192.0.2.1 is the least recently used idle key and a minute old.
    expect(guard.reserve("192.0.3.5")).toBeDefined();
    expect(table.size).toBe(3);
    expect(table.has("untrusted|192.0.2.1")).toBe(false);
    expect(table.has("untrusted|192.0.3.5")).toBe(true);
    expect(table.has("untrusted|198.51.100.2")).toBe(true);
    expect(table.has("untrusted|203.0.113.3")).toBe(true);
    // 198.51.100.2 next, then 203.0.113.3, each a minute old by now.
    expect(guard.reserve("198.51.100.5")).toBeDefined();
    expect(table.has("untrusted|198.51.100.2")).toBe(false);
    expect(guard.reserve("203.0.113.6")).toBeDefined();
    expect(table.has("untrusted|203.0.113.3")).toBe(false);
    expect(table.has("untrusted|203.0.113.6")).toBe(true);

    // Entries with open sockets are never evicted. With every entry open
    // the newcomer is still counted: the table exceeds its bound only by
    // entries with open sockets, which MAX_CONNECTIONS bounds.
    now += 3600000;
    expect(guard.reserve("192.0.4.7")).toBeDefined();
    for (const address of [
      "192.0.3.5",
      "198.51.100.5",
      "203.0.113.6",
      "192.0.4.7",
    ])
      expect(table.has(`untrusted|${address}`)).toBe(true);
    expect(table.size).toBe(4);
  });

  test("one /64 shares one bucket", () => {
    const guard = new AdmissionController({
      ...admissionLimits,
      connectionsPerIp: 2,
    });
    const source = (remote: string) => admissionAddress(remote, null, false)!;
    expect(guard.reserve(source("2001:db8:aaaa:bbbb::1"))).toBeDefined();
    expect(
      guard.reserve(source("2001:db8:aaaa:bbbb:ffff:ffff:ffff:ffff")),
    ).toBeDefined();
    // Same /64 written with upper case and without compression.
    expect(guard.reserve(source("2001:DB8:AAAA:BBBB:0:0:0:3"))).toBeUndefined();
    expect(guard.reserve(source("2001:db8:aaaa:bbbc::1"))).toBeDefined();
    expect((guard as unknown as { ips: Map<string, unknown> }).ips.size).toBe(
      2,
    );
  });

  test("one /64 cannot hold the global socket pool", () => {
    const guard = new AdmissionController(
      {
        ...admissionLimits,
        connections: 2048,
        connectionsPerIp: 32,
        attemptsPerIpPerMinute: 100000,
      },
      () => 100000,
    );
    let held = 0;
    // The audit scenario: 64 addresses of one /64, 32 sockets each.
    for (let address = 1; address <= 64; address++)
      for (let socket = 0; socket < 32; socket++)
        if (
          guard.reserve(
            admissionAddress(
              `2001:db8:aaaa:bbbb::${address.toString(16)}`,
              null,
              false,
            )!,
          )
        )
          held++;
    expect(held).toBe(32);
    expect(guard.reserve("198.51.100.7")).toBeDefined();
  });

  test("one /48 cannot hold the global socket pool", () => {
    const guard = new AdmissionController(
      {
        ...admissionLimits,
        connections: 2048,
        connectionsPerIp: 32,
        attemptsPerIpPerMinute: 100000,
      },
      () => 100000,
    );
    let held = 0;
    // 64 /64s of one /48, 32 sockets each, would be the whole pool.
    for (let subnet = 1; subnet <= 64; subnet++)
      for (let socket = 0; socket < 32; socket++)
        if (
          guard.reserve(
            admissionAddress(
              `2001:db8:aaaa:${subnet.toString(16)}::1`,
              null,
              false,
            )!,
          )
        )
          held++;
    // MAX_SHARE_PERCENT_PER_AGGREGATE (5%) of 2048.
    expect(held).toBe(102);
    expect(guard.reserve("198.51.100.7")).toBeDefined();
    expect(guard.reserve("2001:db8:aaab:1::1")).toBeDefined();
  });

  test("one IPv4 /24 cannot hold the global socket pool, and its attempts are budgeted together", () => {
    let now = 100000;
    const guard = new AdmissionController(
      {
        ...admissionLimits,
        connections: 2048,
        connectionsPerIp: 32,
        attemptsPerIpPerMinute: 100000,
        attemptsPerAggregatePerMinute: 100000,
      },
      () => now,
    );
    let held = 0;
    // The audit's 64 addresses, all inside 203.0.113.0/24.
    for (let address = 1; address <= 64; address++)
      for (let socket = 0; socket < 32; socket++)
        if (guard.reserve(`203.0.113.${address}`)) held++;
    expect(held).toBe(102);
    expect(guard.lastRefusal).toBe("source");
    expect(guard.reserve("203.0.114.1")).toBeDefined();

    const attempts = new AdmissionController(
      { ...admissionLimits, attemptsPerAggregatePerMinute: 600 },
      () => now,
    );
    let admitted = 0;
    // 256 addresses, each well under its own 60 a minute.
    for (let round = 0; round < 3; round++)
      for (let address = 0; address < 256; address++) {
        const lease = attempts.reserve(`198.51.100.${address}`);
        if (!lease) continue;
        admitted++;
        lease.release();
      }
    expect(admitted).toBe(600);
    expect(attempts.reserve("198.51.101.1")).toBeDefined();
    now += 60000;
    expect(attempts.reserve("198.51.100.1")).toBeDefined();
  });

  test("one-shot upgrades from one /64 cannot fill the address table", () => {
    const guard = new AdmissionController(
      { ...admissionLimits, trackedAddresses: 10000 },
      () => 100000,
    );
    for (let i = 0; i < 10000; i++)
      guard
        .reserve(
          admissionAddress(
            `2001:db8:aaaa:bbbb:${(i >> 16).toString(16)}:${(i & 0xffff).toString(16)}::1`,
            null,
            false,
          )!,
        )
        ?.release();
    expect((guard as unknown as { ips: Map<string, unknown> }).ips.size).toBe(
      1,
    );
    expect(guard.reserve("198.51.100.7")).toBeDefined();
  });

  test("ipv4-mapped address shares the ipv4 bucket", () => {
    const source = (remote: string) => admissionAddress(remote, null, false)!;
    const plainFirst = new AdmissionController({
      ...admissionLimits,
      connectionsPerIp: 1,
    });
    expect(plainFirst.reserve(source("192.0.2.1"))).toBeDefined();
    expect(plainFirst.reserve(source("::ffff:192.0.2.1"))).toBeUndefined();
    expect(plainFirst.reserve(source("::ffff:c000:201"))).toBeUndefined();
    expect(plainFirst.reserve(source("192.0.2.2"))).toBeDefined();

    const mappedFirst = new AdmissionController({
      ...admissionLimits,
      connectionsPerIp: 1,
    });
    // A dual-stack listener reports the mapped form; the trusted local proxy
    // header may carry it as well.
    expect(
      mappedFirst.reserve(
        admissionAddress("127.0.0.1", "::ffff:198.51.100.5", true)!,
      ),
    ).toBeDefined();
    expect(mappedFirst.reserve(source("198.51.100.5"))).toBeUndefined();
  });

  test("creation buckets per source key and aggregate refill continuously, below a process backstop", () => {
    let now = 100000;
    const guard = new AdmissionController(admissionLimits, () => now);
    const established = new Date(now - 30 * 86400000);
    const proved = (remote: string, identity: string) => {
      const lease = guard.reserve(admissionAddress(remote, null, false)!)!;
      expect(lease.authenticate(identity)).toBe(true);
      return lease;
    };
    // Two sockets of one /64 are one key.
    const attacker = [
      proved("2001:db8:aaaa:bbbb::1", "attacker-1"),
      proved("2001:db8:aaaa:bbbb::2", "attacker-2"),
    ];
    let identities = 0,
      memberships = 0;
    for (let i = 0; i < 120; i++)
      if (attacker[i % 2]!.newIdentity()) identities++;
    for (let i = 0; i < 600; i++)
      if (attacker[i % 2]!.newMembership(established)) memberships++;
    expect(identities).toBe(admissionLimits.newIdentitiesPerSourcePerMinute);
    expect(memberships).toBe(admissionLimits.newMembershipsPerSourcePerMinute);
    expect([identities, memberships]).toEqual([6, 30]);

    // Another source is untouched: there is no shared window to spend.
    const victim = proved("198.51.100.7", "victim");
    expect(victim.newIdentity()).toBe(true);
    expect(victim.newMembership(established)).toBe(true);

    // The buckets refill continuously, never a whole minute's worth at a
    // boundary: one identity every 10 s, one membership every 2 s.
    now += 9999;
    expect(attacker[0]!.newIdentity()).toBe(false);
    now += 1;
    expect(attacker[0]!.newIdentity()).toBe(true);
    expect(attacker[0]!.newIdentity()).toBe(false);
    let refilled = 0;
    while (attacker[1]!.newMembership(established)) refilled++;
    expect(refilled).toBe(5);

    // An unproved socket creates nothing.
    const unproved = guard.reserve("203.0.113.1")!;
    expect(unproved.newIdentity()).toBe(false);
    expect(unproved.newMembership(established)).toBe(false);
  });

  test("an aggregate shares one bucket, and only many aggregates reach the backstop", () => {
    let now = 100000;
    const guard = new AdmissionController(admissionLimits, () => now);
    const proved = (remote: string, identity: string) => {
      const lease = guard.reserve(admissionAddress(remote, null, false)!)!;
      expect(lease.authenticate(identity)).toBe(true);
      return lease;
    };
    const established = new Date(now - 30 * 86400000);
    for (const [label, address] of [
      ["/48", (n: number) => `2001:db8:aaaa:${n.toString(16)}::1`],
      ["/24", (n: number) => `203.0.113.${n}`],
    ] as const) {
      let identities = 0,
        memberships = 0;
      // Each address key tries its full budget.
      for (let n = 1; n <= 20; n++) {
        const lease = proved(address(n), `${label}-${n}`);
        for (let i = 0; i < 6; i++) if (lease.newIdentity()) identities++;
        for (let i = 0; i < 30; i++)
          if (lease.newMembership(established)) memberships++;
      }
      expect([label, identities, memberships]).toEqual([label, 12, 60]);
    }
    // Neighbours keep their own.
    const neighbour = proved("2001:db8:aaab:1::1", "neighbour");
    expect(neighbour.newIdentity()).toBe(true);
    expect(neighbour.newMembership(established)).toBe(true);

    // 100 aggregates at their full rate spend the backstop of 1200 a
    // minute; the 101st is refused until it refills.
    // 25 so far: 12 + 12 above and the neighbour's one.
    let admitted = 25;
    for (let n = 0; n < 100 && admitted < 1300; n++)
      for (let k = 0; k < 2; k++) {
        const lease = proved(`10.${n}.${k}.1`, `backstop-${n}-${k}`);
        for (let i = 0; i < 6; i++) if (lease.newIdentity()) admitted++;
      }
    expect(admitted).toBe(admissionLimits.newIdentitiesPerMinute);
    expect(proved("192.0.2.200", "late").newIdentity()).toBe(false);
    now += 50;
    expect(proved("192.0.2.201", "later").newIdentity()).toBe(true);
  });

  test("an identity's membership allowance grows with its age", () => {
    let now = 100 * 86400000;
    const guard = new AdmissionController(
      {
        ...admissionLimits,
        newMembershipsPerSourcePerMinute: 1000,
        newMembershipsPerAggregatePerMinute: 1000,
      },
      () => now,
    );
    const proved = (remote: string, identity: string) => {
      const lease = guard.reserve(admissionAddress(remote, null, false)!)!;
      expect(lease.authenticate(identity)).toBe(true);
      return lease;
    };
    const allowance = (lease: ReturnType<typeof proved>, createdAt: Date) => {
      let joined = 0;
      while (lease.newMembership(createdAt)) joined++;
      return joined;
    };
    // Created seconds ago: 8 at once, then one a minute.
    const fresh = proved("198.51.100.1", "fresh");
    const born = new Date(now - 5000);
    expect(allowance(fresh, born)).toBe(8);
    expect(fresh.canAddMembership(born)).toBe(false);
    now += 60000;
    expect(allowance(fresh, born)).toBe(1);
    // A replacement socket of the identity shares it.
    fresh.release();
    expect(allowance(proved("198.51.100.2", "fresh"), born)).toBe(0);
    // Three hours old: 8 + 3 * 8; seven hours or more: every room it may hold.
    expect(
      allowance(proved("198.51.100.3", "hours"), new Date(now - 3 * 3600000)),
    ).toBe(32);
    expect(
      allowance(proved("198.51.100.4", "old"), new Date(now - 7 * 3600000)),
    ).toBe(admissionLimits.roomsPerIdentity);
    // Unknown age counts as new.
    expect(
      allowance(proved("198.51.100.5", "unknown"), undefined as never),
    ).toBe(8);
  });

  test("only explicit loopback proxy trust accepts a client address header", () => {
    expect(admissionAddress("192.0.2.1", "198.51.100.5", true)).toBe(
      "192.0.2.1",
    );
    expect(admissionAddress("127.0.0.1", "198.51.100.5", false)).toBe(
      "127.0.0.1",
    );
    expect(admissionAddress("127.0.0.1", "198.51.100.5", true)).toBe(
      "198.51.100.5",
    );
    expect(
      admissionAddress("127.0.0.1", "198.51.100.5,192.0.2.1", true),
    ).toBeUndefined();
    expect(admissionAddress(undefined, "198.51.100.5", true)).toBeUndefined();
  });

  test("an unparseable client address is refused, not thrown", () => {
    // node:net isIP accepts both forms; URL canonicalization rejects them.
    const unsupported = [
      "fe80::1%en0",
      "fe80::1%25en0",
      "2001:db8:aaaa:bbbb::192.0.2.1",
    ];
    for (const address of unsupported) {
      // As the socket's own address, and as the trusted proxy's header.
      for (const [remote, forwarded] of [
        [address, null],
        ["127.0.0.1", address],
        ["::1", address],
      ] as const) {
        let result: string | undefined = "not called";
        expect(() => {
          result = admissionAddress(remote, forwarded, true);
        }).not.toThrow();
        expect(result).toBeUndefined();
      }
    }
    // The same refusal as other unparseable input.
    expect(admissionAddress("not-an-address", null, false)).toBeUndefined();
    expect(
      admissionAddress("127.0.0.1", "not-an-address", true),
    ).toBeUndefined();
    // Neighbouring forms that canonicalize still resolve to their key.
    expect(admissionAddress("::ffff:192.0.2.1", null, false)).toBe(
      "[::ffff:c000:201]",
    );
    expect(admissionAddress("2001:DB8::1", null, false)).toBe("[2001:db8::1]");
  });
});
