/**
 * Small points from Task S1's second review (Task S2 item 14), each where it
 * changes behaviour.
 */
import { describe, expect, test } from "bun:test";

import {
  AdmissionController,
  admissionLimits,
} from "../../src/utils/admission";
import {
  handleSocketMessageIngress,
  IDENTITY_MESSAGE_RATE_REASON,
  UNPROVED_FRAMES_REASON,
} from "../../src/utils/socketMessageIngress";

import type { P2PartyWSClient } from "../../src/wsServer";

describe("admission accounting", () => {
  test("a door taken after its socket closed with unsent bytes does not put it back in the door index", () => {
    const guard = new AdmissionController(admissionLimits, () => 0);
    const lease = guard.reserve("203.0.113.1")!;
    lease.attach(() => {});
    expect(lease.authenticate("member")).toBe(true);
    lease.current();
    lease.closed(true);
    lease.joinedDoor("door-1");
    const doors = (
      guard as unknown as { table: { doors: Map<string, unknown> } }
    ).table.doors;
    expect(doors.has("door-1")).toBe(false);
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
    void handleSocketMessageIngress(ws, "{}", async () => {});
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
