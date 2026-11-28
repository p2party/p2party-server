import { expect, test } from "bun:test";
import { retireWorker } from "../../src/db/workerLease";
import { sendToPeerOnServer } from "../../src/pubsub";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
} from "./throwawayPostgres";
import {
  arrival,
  joinRoom,
  login,
  roomLocator,
  startSignalingWorker,
  type SignalingWorker,
} from "./signalingWorker";

describeWithThrowawayPostgres("worker lease recovery", () => {
  test("only the expired owner loses its claims and its rooms get one durable departure", async () => {
    const db = await freshDatabase();
    const workers: SignalingWorker[] = [];
    try {
      for (let i = 0; i < 2; i++)
        workers.push(await startSignalingWorker(db.url));
      const [dead, live] = workers as [SignalingWorker, SignalingWorker];
      const a = await login(dead, { ip: "192.0.2.1" }),
        b = await login(live, { ip: "192.0.2.2" });
      const locator = roomLocator(),
        room = await joinRoom(a, locator);
      expect((await joinRoom(b, locator)).roomId).toBe(room.roomId);
      dead.process.kill("SIGKILL");
      await dead.process.exited;
      workers.shift();
      await db.client.query(
        'UPDATE "Worker" SET "lastSeenAt" = now() - interval \'31 seconds\' WHERE "serverId"=$1',
        [dead.serverId],
      );
      expect(
        await sendToPeerOnServer(
          a.id.peerId,
          dead.serverId,
          "expired",
          db.prisma,
        ),
      ).toBe(false);
      // Two survivors can discover the same expired owner. Its claim moves
      // and all departure notifications commit on only one of their paths.
      await Promise.all([retireWorker(db.prisma), retireWorker(db.prisma)]);
      expect(
        await arrival(
          b,
          (frame) =>
            frame.type === "peerLeft" &&
            frame.peerId === a.id.peerId &&
            frame.reason === "offline",
          2500,
        ),
      ).toBeDefined();
      await Bun.sleep(80);
      expect(
        b.received.filter(
          (frame) => frame.type === "peerLeft" && frame.peerId === a.id.peerId,
        ),
      ).toHaveLength(1);
      expect(
        (await db.prisma.peer.findUniqueOrThrow({ where: { id: a.id.peerId } }))
          .serverId,
      ).toBeNull();
      expect(
        (await db.prisma.peer.findUniqueOrThrow({ where: { id: b.id.peerId } }))
          .serverId,
      ).toBe(live.serverId);
      expect(
        await db.prisma.worker.count({ where: { serverId: dead.serverId } }),
      ).toBe(0);
    } finally {
      for (const worker of workers) await worker.stop();
      await db.drop();
    }
  }, 60000);
  test("when renewal loses the lease, established sockets close with 1012 and upgrades return 503", async () => {
    const db = await freshDatabase();
    const w = await startSignalingWorker(db.url);
    try {
      const peer = await login(w, { ip: "192.0.2.5" });
      await db.client.query(
        'UPDATE "Worker" SET "lastSeenAt"=now()-interval \'31 seconds\' WHERE "serverId"=$1',
        [w.serverId],
      );
      expect((await peer.closedAt).code).toBe(1012);
      const response = await fetch("http://" + w.host + "/ws", {
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      });
      expect(response.status).toBe(503);
      await response.body?.cancel();
    } finally {
      await w.stop();
      await db.drop();
    }
  }, 30_000);
});
