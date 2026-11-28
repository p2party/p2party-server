import { describe, expect, test } from "bun:test";

import {
  AdmissionController,
  admissionLimits,
  admissionPool,
  isAllowedOrigin,
  parseOrigins,
} from "../../src/utils/admission";

describe("origin pools and allowlist", () => {
  test("an untrusted origin exhausting an address's budgets leaves the trusted pool untouched", () => {
    const now = 100000;
    const guard = new AdmissionController(admissionLimits, () => now);
    // A hostile page in the visitor's browser opens and cycles sockets.
    const held = [];
    for (let i = 0; i < 100; i++) {
      const lease = guard.reserve("198.51.100.7", "untrusted");
      if (lease) held.push(lease);
    }
    expect(held).toHaveLength(admissionLimits.connectionsPerIp);
    for (const lease of held) lease.release();
    for (let i = 0; i < 100; i++)
      guard.reserve("198.51.100.7", "untrusted")?.release();
    expect(guard.reserve("198.51.100.7", "untrusted")).toBeUndefined();
    // It also spends the address's identity budget.
    const page = guard.reserve("198.51.101.7", "untrusted")!;
    expect(page.authenticate("page-key")).toBe(true);
    while (page.newIdentity());
    // The real client from the same address, on the trusted origin.
    const client = guard.reserve("198.51.100.7", "trusted")!;
    expect(client).toBeDefined();
    expect(client.authenticate("client-key")).toBe(true);
    expect(client.newIdentity()).toBe(true);
    const sameAddress = guard.reserve("198.51.101.7", "trusted")!;
    expect(sameAddress.authenticate("other-key")).toBe(true);
    expect(sameAddress.newIdentity()).toBe(true);
    // Each pool has the configured per-source limit.
    let trusted = 1;
    while (guard.reserve("198.51.100.7", "trusted")) trusted++;
    expect(trusted).toBe(admissionLimits.connectionsPerIp);
  });

  test("only a listed origin is trusted; no Origin is untrusted", () => {
    const trusted = ["https://p2party.com"];
    expect(admissionPool("https://p2party.com", trusted)).toBe("trusted");
    expect(admissionPool("https://evil.example", trusted)).toBe("untrusted");
    expect(admissionPool("https://p2party.com.evil.example", trusted)).toBe(
      "untrusted",
    );
    expect(admissionPool("null", trusted)).toBe("untrusted");
    expect(admissionPool(null, trusted)).toBe("untrusted");
    expect(admissionPool("https://p2party.com", [])).toBe("untrusted");
  });

  test("the allowlist refuses other origins and admits requests without one", () => {
    const allowed = ["https://p2party.com", "http://localhost:5173"];
    expect(isAllowedOrigin("https://p2party.com", allowed)).toBe(true);
    expect(isAllowedOrigin("http://localhost:5173", allowed)).toBe(true);
    expect(isAllowedOrigin("https://evil.example", allowed)).toBe(false);
    expect(isAllowedOrigin("null", allowed)).toBe(false);
    expect(isAllowedOrigin(null, allowed)).toBe(true);
    // Unset: any origin.
    expect(isAllowedOrigin("https://evil.example", undefined)).toBe(true);
  });

  test("origin lists hold exact origins only", () => {
    expect(parseOrigins("X", undefined)).toBeUndefined();
    expect(parseOrigins("X", " ")).toBeUndefined();
    expect(
      parseOrigins("X", "https://p2party.com, http://localhost:5173"),
    ).toEqual(["https://p2party.com", "http://localhost:5173"]);
    for (const invalid of [
      "p2party.com",
      "https://p2party.com/",
      "https://P2PARTY.com",
      "https://p2party.com/path",
      "ftp://p2party.com",
      "https://p2party.com,",
      "*",
    ])
      expect(() => parseOrigins("X", invalid), invalid).toThrow(
        "X must list exact origins",
      );
  });
});
