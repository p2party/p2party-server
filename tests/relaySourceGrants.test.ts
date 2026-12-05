import { describe, expect, test } from "bun:test";
import { RELAY_LIMITS } from "../src/relay/grants";
import { GrantSourceLimits } from "../src/relay/sourceGrants";
import {
  admissionAddress,
  trustedProxyAddresses,
} from "../src/utils/admission";

const limits = (now: () => number) =>
  new GrantSourceLimits(
    RELAY_LIMITS.sourceGrantsPerHour,
    RELAY_LIMITS.aggregateGrantsPerHour,
    now,
  );

describe("relay grants per source", () => {
  const source = { key: "203.0.113.5", aggregate: "203.0.113.0/24" };

  test("four an hour per source and eight per /24, whatever the key; each counts for its hour", () => {
    let now = 0;
    const grants = limits(() => now);
    expect(RELAY_LIMITS.sourceGrantsPerHour).toBe(4);
    expect(RELAY_LIMITS.aggregateGrantsPerHour).toBe(8);
    for (let i = 0; i < 4; i++) {
      expect(grants.take(source).taken).toBe(true);
      now += 60_000;
    }
    // The fifth waits until the first is an hour old.
    expect(grants.wait(source)).toBe(3_600 - 4 * 60);
    expect(grants.take(source)).toEqual({
      taken: false,
      retryAfterSeconds: 3_600 - 4 * 60,
    });
    // Another address of the /24 has four more, then the /24 is spent.
    const neighbour = { key: "203.0.113.6", aggregate: source.aggregate };
    for (let i = 0; i < 4; i++) expect(grants.take(neighbour).taken).toBe(true);
    const third = { key: "203.0.113.7", aggregate: source.aggregate };
    expect(grants.take(third).taken).toBe(false);
    // Another network is not held back.
    expect(
      grants.take({ key: "198.51.100.1", aggregate: "198.51.100.0/24" }).taken,
    ).toBe(true);
    // An hour after the first grant, one is free again.
    now = 3_600_000;
    expect(grants.take(source).taken).toBe(true);
  });

  test("a grant that was not issued after all is given back, once", () => {
    const grants = limits(() => 0);
    const takes = Array.from({ length: 4 }, () => grants.take(source));
    expect(grants.take(source).taken).toBe(false);
    const last = takes.at(-1)!;
    if (!last.taken) throw new Error("not taken");
    last.release();
    last.release();
    expect(grants.take(source).taken).toBe(true);
    expect(grants.take(source).taken).toBe(false);
  });
});

describe("trusted proxies", () => {
  test("TRUSTED_PROXY_ADDRESSES lists IP addresses, compared in one spelling", () => {
    const proxies = trustedProxyAddresses(" 10.0.0.2, fd00::0:2 ,,");
    expect([...proxies].sort()).toEqual(["10.0.0.2", "fd00::2"]);
    expect(trustedProxyAddresses(undefined).size).toBe(0);
    expect(() => trustedProxyAddresses("10.0.0.2,signaling.internal")).toThrow(
      "TRUSTED_PROXY_ADDRESSES",
    );
    expect(() => trustedProxyAddresses("10.0.0.0/24")).toThrow();
  });

  test("X-Real-IP names the client only on a connection from a trusted proxy", () => {
    const proxies = trustedProxyAddresses("10.0.0.2,fd00::2");
    // The signaling host's Caddy, at a trusted private address.
    expect(admissionAddress("10.0.0.2", "203.0.113.9", false, proxies)).toBe(
      "203.0.113.9",
    );
    expect(
      admissionAddress("::ffff:10.0.0.2", "203.0.113.9", false, proxies),
    ).toBe("203.0.113.9");
    expect(admissionAddress("fd00::2", "2001:db8::1", false, proxies)).toBe(
      "[2001:db8::1]",
    );
    // A trusted proxy that sends no address, or a bad one, is refused.
    expect(admissionAddress("10.0.0.2", null, false, proxies)).toBeUndefined();
    expect(
      admissionAddress("10.0.0.2", "not-an-ip", false, proxies),
    ).toBeUndefined();
    // Anyone else's header is ignored: the connection's address counts.
    expect(admissionAddress("10.0.0.3", "203.0.113.9", false, proxies)).toBe(
      "10.0.0.3",
    );
    expect(admissionAddress("127.0.0.1", "203.0.113.9", false, proxies)).toBe(
      "127.0.0.1",
    );
    // Loopback stays trusted only with TRUST_LOCAL_PROXY.
    expect(admissionAddress("127.0.0.1", "203.0.113.9", true, new Set())).toBe(
      "203.0.113.9",
    );
  });
});
