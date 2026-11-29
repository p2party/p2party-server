import { expect, test } from "bun:test";
import { createHandleRoom } from "../../src/utils/handleRoom";
import { SERVER_ID } from "../../src/serverId";
import type { MembershipDatabase } from "../../src/utils/membershipTransaction";
import type { P2PartyWSClient } from "../../src/wsServer";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
} from "./throwawayPostgres";
import { newIdentity, roomLocator } from "./signalingWorker";

describeWithThrowawayPostgres("membership transactions", () => {
  for (const fault of ["failed write", "displaced session"] as const)
    test(`a ${fault} after the membership write rolls it back`, async () => {
      const db = await freshDatabase();
      try {
        const { peerId, publicKey } = newIdentity(),
          generation = crypto.randomUUID();
        const frames: string[] = [];
        const ws = {
          data: {
            peerId,
            publicKey,
            isVerified: true,
            isAuthenticating: false,
            socketGeneration: generation,
          },
          readyState: 1,
          send: (frame: string) => {
            frames.push(frame);
            return frame.length;
          },
          getBufferedAmount: () => 0,
          terminate() {},
          close() {},
        } as unknown as P2PartyWSClient;
        const clients = new Map([[peerId, ws]]);
        await db.prisma.peer.create({
          data: {
            id: peerId,
            publicKey,
            serverId: SERVER_ID,
            socketGeneration: generation,
            lastPing: 0,
          },
        });
        let wrote = false;
        const guarded = db.prisma.$extends({
          query: {
            room: {
              async update({ args, query }) {
                const row = await query(args);
                wrote = true;
                if (fault === "failed write")
                  throw Error("Test transaction interrupted");
                clients.delete(peerId);
                return row;
              },
            },
          },
        });
        await createHandleRoom(
          guarded as unknown as MembershipDatabase,
          clients,
        )(peerId, ws, roomLocator(), crypto.randomUUID());
        expect(wrote).toBe(true);
        expect(await db.prisma.room.count()).toBe(0);
        expect(
          (await db.client.query('SELECT count(*)::int AS n FROM "_PeerRooms"'))
            .rows[0].n,
        ).toBe(0);
        expect(
          (
            await db.client.query(
              'SELECT count(*)::int AS n FROM "CreationWindow"',
            )
          ).rows[0].n,
        ).toBe(0);
        expect(frames.some((f) => JSON.parse(f).type === "roomId")).toBe(false);
      } finally {
        await db.drop();
      }
    }, 15000);
});
