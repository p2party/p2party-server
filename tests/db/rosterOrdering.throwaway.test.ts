import { expect, test } from "bun:test";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
} from "./throwawayPostgres";
import {
  startSignalingWorker,
  login,
  joinRoom,
  roomLocator,
} from "./signalingWorker";

describeWithThrowawayPostgres("routed order and remote room generation", () => {
  test("the roster exposes a remote live generation and committed equal-time frames keep queue order", async () => {
    const db = await freshDatabase();
    const workers = [];
    try {
      for (let i = 0; i < 2; i++)
        workers.push(await startSignalingWorker(db.url));
      const a = await login(workers[0]!, { ip: "198.51.100.1" }),
        b = await login(workers[1]!, { ip: "203.0.113.1" });
      const locator = roomLocator();
      const { roomId } = await joinRoom(a, locator);
      await joinRoom(b, locator);
      const claim = await db.prisma.peer.findUniqueOrThrow({
        where: { id: b.id.peerId },
      });
      a.send({
        type: "peers",
        fromPeerId: a.id.peerId,
        roomId,
        rosterRequestId: crypto.randomUUID(),
        protocolVersion: 7,
      });
      const roster = await a.next("peers");
      expect(roster.peers).toEqual([
        {
          id: b.id.peerId,
          publicKey: b.id.publicKey,
          socketGeneration: claim.socketGeneration,
        },
      ]);
      const worker = workers[1]!.serverId,
        peer = b.id.peerId;
      await db.client.query("BEGIN");
      const ids = await db.client.query(
        `INSERT INTO "PendingSignal"(id,"targetServerId","targetPeerId",kind,payload)
        SELECT gen_random_uuid(),$1,$2,'frame',json_build_object('type','orderingTest','n',n)::text FROM generate_series(1,4) n RETURNING id,sequence,"createdAt"`,
        [worker, peer],
      );
      expect(new Set(ids.rows.map((r) => r.createdAt.getTime())).size).toBe(1);
      expect(new Set(ids.rows.map((r) => r.sequence)).size).toBe(4);
      // Move the first two tuples to the end of the heap without changing
      // their queue sequence. Timestamp ties must not choose tuple order.
      await db.client.query(
        'UPDATE "PendingSignal" SET payload=payload WHERE id=ANY($1::uuid[])',
        [ids.rows.slice(0, 2).map((r) => r.id)],
      );
      await db.client.query("SELECT pg_notify($1,'')", ["server_" + worker]);
      await db.client.query("COMMIT");
      for (let n = 1; n <= 4; n++)
        expect((await b.next("orderingTest")).n).toBe(n);
      await workers[1]!.stop();
      expect((await b.closedAt).code).toBe(1012);
      expect(await a.next("peerLeft")).toMatchObject({
        peerId: b.id.peerId,
        reason: "offline",
      });
      expect(
        await db.prisma.worker.findUnique({ where: { serverId: worker } }),
      ).toBeNull();
      expect(await db.prisma.peer.count({ where: { serverId: worker } })).toBe(
        0,
      );
      a.close();
    } finally {
      await db.client.query("ROLLBACK");
      await Promise.all(workers.map((w) => w.stop()));
      await db.drop();
    }
  }, 30_000);
});
