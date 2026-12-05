/**
 * Frames before proof are each socket's own allowance. A real worker on a
 * throwaway database at its default limits; clients stand in for sources
 * through X-Real-IP (signalingWorker.ts).
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import crypto from "node:crypto";

import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";
import {
  openDoor,
  login,
  measurement,
  roomLocator,
  startSignalingWorker,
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

/**
 * A socket from `ip` that answers its challenge with a proof that cannot
 * verify, then at once sends `frames` more frames, as fast as it can, while
 * the server checks the proof; resolves with its close code.
 */
const flooder = (ip: string, frames: number) =>
  new Promise<number>((resolve) => {
    const ws = new WebSocket(`ws://${worker!.host}/ws`, {
      headers: { "x-real-ip": ip },
    } as unknown as string[]);
    ws.onmessage = (event) => {
      const frame = JSON.parse(String(event.data)) as {
        type: string;
        challenge?: string;
      };
      if (frame.type !== "authChallenge") return;
      ws.send(
        JSON.stringify({
          type: "challenge",
          publicKey: crypto.randomBytes(32).toString("hex"),
          challenge: frame.challenge,
          signature: crypto.randomBytes(64).toString("hex"),
          protocolVersion: 8,
        }),
      );
      for (let i = 0; i < frames; i++)
        ws.send('{"type":"pong","fromPeerId":"flood"}');
    };
    ws.onclose = (event) => {
      resolve(event.code);
    };
    ws.onerror = () => {};
  });

describeWithThrowawayPostgres("frames before proof", () => {
  test("while 270 sockets in six aggregates of one /16 flood frames before proof, a source in a seventh aggregate of that /16 logs in and joins a room", async () => {
    const flooding = Promise.all(
      Array.from({ length: 6 }, (_, aggregate) =>
        Array.from({ length: 45 }, (_, host) =>
          flooder(`198.18.${String(aggregate + 1)}.${String(host + 1)}`, 100),
        ),
      ).flat(),
    );
    const codes = await flooding;
    measurement(
      `frames before proof: ${String(codes.length)} flooding sockets closed with ${JSON.stringify([...new Set(codes)])}`,
    );
    expect(codes).toHaveLength(270);
    const session = await login(worker!, { ip: "198.18.7.1" });
    expect((await openDoor(worker!.host, session)).type).toBe("doorOpened");
    session.close();
  }, 60_000);
});
