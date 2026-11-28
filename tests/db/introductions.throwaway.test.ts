/**
 * SEC-SRV-7: `peers` cannot be used as an amplifier. A real worker on a
 * throwaway database, as the audit's p7-introductions probe ran it.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";

import { admissionLimits } from "../../src/utils/admission";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";
import {
  measurement,
  eventually,
  joinRoom,
  login,
  roomLocator,
  startSignalingWorker,
  type Session,
} from "./signalingWorker";

let database: ThrowawayDatabase | undefined;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database?.drop();
});

describeWithThrowawayPostgres("introductions", () => {
  test("1200 peers frames introduce their sender a bounded number of times at each member, and an honest member is still answered", async () => {
    const worker = await startSignalingWorker(database!.url);
    const sessions: Session[] = [];
    try {
      const room = roomLocator();
      const sender = await login(worker, { ip: "198.51.100.120" });
      sessions.push(sender);
      const members: Session[] = [];
      for (let i = 0; i < 5; i++) {
        const member = await login(worker, { ip: `198.51.${121 + i}.1` });
        members.push(member);
        sessions.push(member);
      }
      const roomId = (await joinRoom(sender, room)).roomId as string;
      for (const member of members)
        expect((await joinRoom(member, room)).type).toBe("roomId");
      const fromSender = (member: Session) =>
        member.received.filter(
          (f) =>
            f.type === "peerConnection" &&
            (f.peer as { id: string }).id === sender.id.peerId,
        ).length;

      const started = Date.now();
      // Half the per-identity frame budget of a minute, paced under the
      // 64-frame ingress queue as the probe did.
      for (let i = 0; i < 1200; i++) {
        sender.send({
          type: "peers",
          fromPeerId: sender.id.peerId,
          roomId,
          protocolVersion: 5,
        });
        if (i % 30 === 29) await Bun.sleep(800);
      }
      await Bun.sleep(2000);
      const seconds = (Date.now() - started) / 1000;
      const received = members.map(fromSender);
      const bound =
        admissionLimits.introductionBurst +
        Math.ceil(
          (seconds * admissionLimits.introductionsPerTargetPerMinute) / 60,
        );
      measurement(
        `introductions: 1200 peers frames in ${seconds.toFixed(0)} s introduced the sender ${JSON.stringify(received)} times at each member (bound ${String(bound)})`,
      );
      for (const count of received) expect(count).toBeLessThanOrEqual(bound);
      expect(sender.closed).toBeUndefined();

      // An honest member's request in the same room is answered with a
      // snapshot, and the others are introduced to it.
      const honest = members[0]!;
      const rosterRequestId = crypto.randomUUID();
      honest.send({
        type: "peers",
        fromPeerId: honest.id.peerId,
        roomId,
        rosterRequestId,
        protocolVersion: 5,
      });
      await eventually(
        () =>
          honest.received.some((f) => f.rosterRequestId === rosterRequestId),
        10_000,
        "honest snapshot",
      );
      await eventually(
        () =>
          members
            .slice(1)
            .every((member) =>
              member.received.some(
                (f) =>
                  f.type === "peerConnection" &&
                  (f.peer as { id: string }).id === honest.id.peerId,
              ),
            ),
        10_000,
        "honest introductions",
      );
    } finally {
      for (const session of sessions) session.close();
      await worker.stop();
    }
  }, 120_000);
});
