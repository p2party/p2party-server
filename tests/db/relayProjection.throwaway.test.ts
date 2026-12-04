/**
 * SEC-SRV-10: the relay forwards exactly what it validated. A real worker on
 * a throwaway database, as the audit's p1-relay probe ran it.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";

import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";
import {
  joinRoom,
  login,
  roomLocator,
  startSignalingWorker,
  type Identity,
  type Session,
  type SignalingWorker,
} from "./signalingWorker";

let database: ThrowawayDatabase | undefined;
let worker: SignalingWorker | undefined;
beforeAll(async () => {
  database = await freshDatabase();
  worker = await startSignalingWorker(database.url);
});
afterAll(async () => {
  await worker?.stop();
  await database?.drop();
});

describeWithThrowawayPostgres("relay projection", () => {
  test("descriptions and candidates reach the target as their validated fields; extra keys are refused as malformed", async () => {
    const room = roomLocator();
    const sessions: Session[] = [];
    try {
      const memberA = async (id?: Identity) => {
        const a = await login(worker!, { ip: "198.51.100.1", id });
        sessions.push(a);
        return { a, roomId: (await joinRoom(a, room)).roomId as string };
      };
      const first = await memberA();
      const b = await login(worker!, { ip: "198.51.101.2" });
      sessions.push(b);
      await joinRoom(b, room);
      const relay = (
        from: Session,
        roomId: string,
        type: "description" | "candidate",
        inner: Record<string, unknown>,
      ) =>
        from.ws.send(
          // Raw text, so "__proto__" reaches the server as an own key.
          `{"type":"${type}","fromPeerId":"${from.id.peerId}","toPeerId":"${b.id.peerId}","roomId":"${roomId}","${type}":${JSON.stringify(inner).replace('"__proto_":', '"__proto__":')},"protocolVersion":7}`,
        );

      // The probe's frames, each refused and its sender closed with 1003.
      relay(first.a, first.roomId, "description", {
        type: "offer",
        sdp: "v=0",
        injected: "x".repeat(200000),
      });
      expect((await first.a.closedAt).code).toBe(1003);
      const second = await memberA(first.a.id);
      relay(second.a, second.roomId, "description", {
        type: "offer",
        sdp: "v=0",
        __proto_: { polluted: true },
      });
      expect((await second.a.closedAt).code).toBe(1003);
      const third = await memberA(first.a.id);
      relay(third.a, third.roomId, "candidate", {
        candidate: "candidate:1 1 udp 1 192.0.2.1 9 typ host",
        extra: { nested: [1, 2, 3] },
      });
      expect((await third.a.closedAt).code).toBe(1003);

      // Valid frames are forwarded as exactly their validated fields.
      const fourth = await memberA(first.a.id);
      relay(fourth.a, fourth.roomId, "description", {
        type: "offer",
        sdp: "v=0",
      });
      relay(fourth.a, fourth.roomId, "candidate", {
        candidate: "candidate:1 1 udp 1 192.0.2.1 9 typ host",
        sdpMid: "0",
        sdpMLineIndex: 0,
      });
      const description = await b.next("description");
      const candidate = await b.next("candidate");
      expect(Object.keys(description.description as object)).toEqual([
        "type",
        "sdp",
      ]);
      expect(candidate.candidate).toEqual({
        candidate: "candidate:1 1 udp 1 192.0.2.1 9 typ host",
        sdpMid: "0",
        sdpMLineIndex: 0,
      });
      // Nothing of the refused frames reached the target.
      expect(
        b.received.filter(
          (f) => f.type === "description" || f.type === "candidate",
        ),
      ).toHaveLength(2);
      expect(fourth.a.closed).toBeUndefined();
    } finally {
      for (const session of sessions) session.close();
    }
  }, 60_000);
});
