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

  test("an identity's frame budget is shared by its sockets", () => {
    let now = 100000;
    const guard = new AdmissionController(
      { ...admissionLimits, messagesPerIdentityPerMinute: 2 },
      () => now,
    );
    const first = guard.reserve("192.0.2.1")!;
    expect(first.authenticate("identity")).toBe(true);
    expect(first.message()).toBe(true);
    expect(first.message()).toBe(true);
    first.release();
    const next = guard.reserve("192.0.2.2")!;
    expect(next.authenticate("identity")).toBe(true);
    expect(next.message()).toBe(false);
    now += 60000;
    expect(next.message()).toBe(true);
  });

  test("a full source table keeps entries that hold this minute's counts and serves the new key without one", () => {
    let now = 100000;
    const guard = new AdmissionController(
      { ...admissionLimits, trackedAddresses: 1 },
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
