/**
 * Small points from Task S1's second review (Task S2 item 14), each where it
 * changes behaviour.
 */
import { describe, expect, test } from "bun:test";

import {
  AdmissionController,
  admissionLimits,
  MAX_DEPARTURE_FRAMES_PER_SOURCE_PER_MINUTE,
} from "../../src/utils/admission";
import {
  handleSocketMessageIngress,
  IDENTITY_MESSAGE_RATE_REASON,
  UNPROVED_FRAMES_REASON,
} from "../../src/utils/socketMessageIngress";

import type { P2PartyWSClient } from "../../src/wsServer";

describe("admission accounting", () => {
  test("a creation marks its levels used: an address that made its 6 identities and closed keeps its count in a table of two", () => {
    let now = 0;
    const guard = new AdmissionController(
      { ...admissionLimits, trackedAddresses: 2 },
      () => now,
    );
    const first = guard.reserve("203.0.113.1")!;
    expect(first.authenticate("a-1")).toBe(true);
    first.current();
    // Its socket stays open for over a minute, then it creates.
    now = 61_000;
    let created = 0;
    for (let i = 0; i < 7; i++) if (first.newIdentity()) created++;
    expect(created).toBe(admissionLimits.newIdentitiesPerSourcePerMinute);
    first.release();
    // Three fresh keys follow at once.
    now = 61_500;
    for (const fresh of ["198.51.100.1", "198.51.101.1", "198.51.102.1"])
      expect(guard.reserve(fresh)).toBeDefined();
    // The address comes back: its spent bucket is still there.
    now = 62_000;
    const again = guard.reserve("203.0.113.1")!;
    expect(again.authenticate("a-2")).toBe(true);
    expect(again.newIdentity()).toBe(false);
  });

  test("departure frames are charged to a tracked address even when its coarse prefix is not", () => {
    const now = 0;
    const guard = new AdmissionController(
      { ...admissionLimits, trackedCoarsePrefixes: 1 },
      () => now,
    );
    // Another /16 takes the coarse table's one entry, and keeps it: idle,
    // but used within the minute.
    guard.reserve("192.0.2.1")!.release();
    const source = guard.reserve("198.51.100.7")!;
    expect(source.authenticate("member")).toBe(true);
    expect(
      source.departureFrames(MAX_DEPARTURE_FRAMES_PER_SOURCE_PER_MINUTE),
    ).toBe(true);
    // The address's own budget is spent, whatever its /16's.
    expect(source.departureFrames(1)).toBe(false);
  });

  test("a join that completes after its socket closed with unsent bytes does not put it back in the room index", () => {
    const guard = new AdmissionController(admissionLimits, () => 0);
    const lease = guard.reserve("203.0.113.1")!;
    lease.attach(() => {});
    expect(lease.authenticate("member")).toBe(true);
    lease.current();
    lease.closed(true);
    lease.joinedRoom("room-1");
    const rooms = (
      guard as unknown as { table: { rooms: Map<string, unknown> } }
    ).table.rooms;
    expect(rooms.has("room-1")).toBe(false);
  });
});

describe("refusal reasons", () => {
  const refused = (socketGeneration: string) => {
    const closes: [number | undefined, string | undefined][] = [];
    const ws = {
      data: {
        socketGeneration,
        admission: { message: () => false },
      },
      close: (code?: number, reason?: string) => {
        closes.push([code, reason]);
      },
    } as unknown as P2PartyWSClient;
    void handleSocketMessageIngress(new Map(), ws, "{}", async () => {});
    return closes;
  };

  test("the allowance before proof and the per-identity rate close with reasons of their own", () => {
    expect(refused("")).toEqual([[1013, UNPROVED_FRAMES_REASON]]);
    expect(refused("generation")).toEqual([
      [1013, IDENTITY_MESSAGE_RATE_REASON],
    ]);
    expect(UNPROVED_FRAMES_REASON).not.toBe(IDENTITY_MESSAGE_RATE_REASON);
  });
});
