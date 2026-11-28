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

  test("a full source table refuses new keys while its entries hold this minute's counts", () => {
    let now = 100000;
    const guard = new AdmissionController(
      { ...admissionLimits, trackedAddresses: 1, newIdentitiesPerMinute: 1 },
      () => now,
    );
    const table = (guard as unknown as { ips: { size: number } }).ips;
    guard.reserve("192.0.2.1")!.release();
    // Evicting 192.0.2.1's idle entry would reset its attempt count.
    expect(guard.reserve("198.51.100.1")).toBeUndefined();
    expect(guard.lastRefusal).toBe("source");
    expect(table.size).toBe(1);
    now += 59999;
    expect(guard.reserve("198.51.100.1")).toBeUndefined();
    // A minute after its last use the entry holds nothing and makes room.
    now += 60001;
    expect(guard.reserve("198.51.100.1")).toBeDefined();
    expect(table.size).toBe(1);
    expect(guard.newIdentity()).toBe(true);
    expect(guard.newIdentity()).toBe(false);
    now += 60001;
    expect(guard.newIdentity()).toBe(true);

    // The same for the address table alone: one /24, so no new aggregate.
    const addresses = new AdmissionController(
      { ...admissionLimits, trackedAddresses: 1 },
      () => now,
    );
    addresses.reserve("192.0.2.1")!.release();
    expect(addresses.reserve("192.0.2.2")).toBeUndefined();
    now += 60000;
    expect(addresses.reserve("192.0.2.2")).toBeDefined();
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
    // A refused attempt still marks 192.0.2.1 as recently used.
    expect(guard.reserve("192.0.2.1")).toBeUndefined();
    expect(guard.reserve("192.0.3.4")).toBeUndefined();

    now += 59000;
    // 198.51.100.2 is the least recently used idle key and a minute old.
    expect(guard.reserve("192.0.3.4")).toBeDefined();
    expect(table.size).toBe(3);
    expect(table.has("198.51.100.2")).toBe(false);
    expect(table.has("192.0.2.1")).toBe(true);
    expect(table.has("203.0.113.3")).toBe(true);
    // 203.0.113.3 next; then 192.0.2.1 is not a minute old yet.
    expect(guard.reserve("198.51.100.5")).toBeDefined();
    expect(table.has("203.0.113.3")).toBe(false);
    expect(guard.reserve("203.0.113.6")).toBeUndefined();

    // Entries with open sockets are never evicted. With every entry open
    // the newcomer is still counted: the table exceeds its bound only by
    // entries with open sockets, which MAX_CONNECTIONS bounds.
    now += 3600000;
    expect(guard.reserve("192.0.4.7")).toBeDefined();
    expect(table.has("192.0.2.1")).toBe(false);
    for (const address of ["192.0.3.4", "198.51.100.5", "192.0.4.7"])
      expect(table.has(address)).toBe(true);
    expect(guard.reserve("203.0.114.8")).toBeDefined();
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

  test("one key cannot exhaust the global creation budget", () => {
    let now = 100000;
    const guard = new AdmissionController(
      {
        ...admissionLimits,
        newIdentitiesPerMinute: 120,
        newMembershipsPerMinute: 600,
      },
      () => now,
    );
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
      if (attacker[i % 2]!.newMembership()) memberships++;
    // 5% of 120 and of 600.
    expect(identities).toBe(6);
    expect(memberships).toBe(30);

    const victim = proved("198.51.100.7", "victim");
    expect(victim.newIdentity()).toBe(true);
    expect(victim.newMembership()).toBe(true);

    // Many keys together still stop at the process-wide budget.
    let admitted = identities + 1;
    for (let key = 10; key < 60; key++) {
      const lease = proved(`198.51.100.${key}`, `identity-${key}`);
      for (let i = 0; i < 6; i++) if (lease.newIdentity()) admitted++;
    }
    expect(admitted).toBe(120);

    // An unproved socket creates nothing.
    const unproved = guard.reserve("203.0.113.1")!;
    now += 60000;
    expect(unproved.newIdentity()).toBe(false);
    expect(unproved.newMembership()).toBe(false);
    // The next window restores the key's share.
    expect(attacker[0]!.newIdentity()).toBe(true);
  });

  test("twenty /64s inside one /48 cannot exhaust the global creation budget", () => {
    const guard = new AdmissionController(
      {
        ...admissionLimits,
        newIdentitiesPerMinute: 120,
        newMembershipsPerMinute: 600,
      },
      () => 100000,
    );
    const proved = (remote: string, identity: string) => {
      const lease = guard.reserve(admissionAddress(remote, null, false)!)!;
      expect(lease.authenticate(identity)).toBe(true);
      return lease;
    };
    let identities = 0,
      memberships = 0;
    // Each /64 tries its full 5% share.
    for (let subnet = 1; subnet <= 20; subnet++) {
      const lease = proved(
        `2001:db8:aaaa:${subnet.toString(16)}::1`,
        `attacker-${subnet}`,
      );
      for (let i = 0; i < 6; i++) if (lease.newIdentity()) identities++;
      for (let i = 0; i < 30; i++) if (lease.newMembership()) memberships++;
    }
    // 10% of 120 and of 600 for the whole /48.
    expect(identities).toBe(12);
    expect(memberships).toBe(60);

    // Another /48 and an IPv4 address keep their own shares.
    const neighbour = proved("2001:db8:aaab:1::1", "neighbour");
    expect(neighbour.newIdentity()).toBe(true);
    expect(neighbour.newMembership()).toBe(true);
    const victim = proved("198.51.100.7", "victim");
    expect(victim.newIdentity()).toBe(true);
    expect(victim.newMembership()).toBe(true);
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
