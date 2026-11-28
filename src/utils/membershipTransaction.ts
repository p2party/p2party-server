import type { ProcessPrismaClient } from "../prismaClient";
import { SERVER_ID } from "../serverId";

type RoomModels = Pick<ProcessPrismaClient, "peer" | "room">;
export type MembershipDatabase = RoomModels &
  Pick<ProcessPrismaClient, "$transaction">;

/** Order mutations with replacement of a socket's durable generation, then
 * with every worker changing this room. Read committed gives a waiter a fresh
 * membership count after the preceding worker releases the room lock. */
export function withClaimedRoom<T>(
  db: MembershipDatabase,
  peerId: string,
  socket: { publicKey: string; socketGeneration: string },
  identifier: string,
  mutate: (
    tx: RoomModels & Pick<ProcessPrismaClient, "$queryRaw">,
  ) => Promise<T>,
) {
  return db.$transaction(
    async (tx) => {
      const owner = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "Peer" WHERE id = ${peerId}::uuid
        AND "publicKey" = ${socket.publicKey} AND "serverId" = ${SERVER_ID}
        AND "socketGeneration" = ${socket.socketGeneration} FOR UPDATE
    `;
      if (!owner.length)
        throw new Error("Socket no longer holds the database claim");
      // A room has no row until its first join. Locking a hash of its identifier
      // covers that first insert as well. A hash collision only serializes rooms.
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(1735615282, hashtext(${identifier}))`;
      return mutate(tx);
    },
    { isolationLevel: "ReadCommitted" },
  );
}
