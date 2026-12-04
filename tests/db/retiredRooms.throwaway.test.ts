import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  freshDatabase,
  migrationNames,
  prismaMigrate,
  repositoryRoot,
  throwawayServerUrl,
} from "./throwawayPostgres";
import {
  startSignalingWorker,
  newIdentity,
  login,
  roomLocator,
  joinRoom,
} from "./signalingWorker";

test.skipIf(!throwawayServerUrl)(
  "the v7 cutover preserves the account and denies roster lookup by its retired room UUID",
  async () => {
    const name = "20261204000200_retire_signaling_v6_rooms";
    const db = await freshDatabase(
      migrationNames.slice(0, migrationNames.indexOf(name)),
    );
    const account = newIdentity(),
      room = randomUUID(),
      locator = roomLocator(),
      now = Date.now();
    let worker: Awaited<ReturnType<typeof startSignalingWorker>> | undefined;
    try {
      await db.client.query(
        'INSERT INTO "Peer"(id,"publicKey","lastPing","updatedAt") VALUES($1,$2,$3,now())',
        [account.peerId, account.publicKey, now],
      );
      await db.client.query(
        'INSERT INTO "Room"(id,identifier,"updatedAt") VALUES($1,$2,now())',
        [room, locator],
      );
      await db.client.query('INSERT INTO "_PeerRooms"("A","B") VALUES($1,$2)', [
        account.peerId,
        room,
      ]);
      await db.client.query(
        'INSERT INTO "PendingSignal"(id,"targetServerId","targetPeerId",kind,payload) VALUES($1,$2,$3,\'frame\',\'{"protocolVersion":5}\')',
        [randomUUID(), randomUUID(), account.peerId],
      );
      const migration = await prismaMigrate(db.url, migrationNames);
      expect(migration.exitCode, migration.output).toBe(0);
      expect(
        (
          await db.client.query(
            'SELECT (SELECT count(*) FROM "Room") AS rooms,(SELECT count(*) FROM "_PeerRooms") AS memberships,(SELECT count(*) FROM "PendingSignal") AS queued',
          )
        ).rows[0],
      ).toEqual({ rooms: "0", memberships: "0", queued: "0" });
      worker = await startSignalingWorker(db.url);
      const returning = await login(worker, { id: account, ip: "192.0.2.1" });
      returning.send({
        type: "peers",
        fromPeerId: account.peerId,
        roomId: room,
        rosterRequestId: randomUUID(),
        protocolVersion: 7,
      });
      expect((await returning.next(["error", "peers"])).type).toBe("error");
      expect(returning.received.some((r) => r.type === "peers")).toBe(false);
      const renewed = returning;
      try {
        const current = await joinRoom(renewed, locator);
        expect(current.type).toBe("roomId");
        expect(current.roomId).not.toEqual(room);
        const sql = readFileSync(
          join(repositoryRoot, "prisma/migrations", name, "migration.sql"),
          "utf8",
        );
        await db.client.query(sql);
        expect(
          (
            await db.client.query(
              'SELECT "protocolVersion" FROM "Room" WHERE id=$1',
              [current.roomId],
            )
          ).rows,
        ).toEqual([{ protocolVersion: 7 }]);
      } finally {
        renewed.close();
      }
    } finally {
      await worker?.stop();
      await db.drop();
    }
  },
  20000,
);
