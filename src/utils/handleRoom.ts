import { createTurnCredentials } from "./socketAuth";
import { isCurrentVerifiedSocket } from "./socketAuth";
import { chargeCreation } from "../db/creationWindow";
import { requireRoomLocator } from "./roomIdentifier";
import {
  runMembershipMutation,
  runPeerRoomMutation,
} from "./peerRoomMutationQueue";
import { prisma as sharedPrisma } from "../prismaClient";
import { wsClients } from "../wsServer";

import type { P2PartyWSClient } from "../wsServer.js";
import {
  withClaimedRoom,
  LostRoomClaim,
  type MembershipDatabase,
} from "./membershipTransaction";
import type {
  WebSocketMessageError,
  WebSocketMessageRoomIdResponse,
} from "../utils/interfaces.js";
import { SIGNALING_PROTOCOL_VERSION } from "./signalingProtocol";
import { admissionLimits } from "./admission";
import { describeError, ServerRefusal } from "./logError";
import { sendBounded } from "./socketSend";

/** A room request this server refuses; its message is a fixed sentence. */
class RoomRequestRefused extends ServerRefusal {}

interface Peer {
  id: string;
  publicKey: string;
  /** The identity's age sets its membership allowance (admission.ts). */
  createdAt?: Date;
  rooms: { id: string }[];
  _count?: { rooms: number };
}

type HandleRoomPrisma = MembershipDatabase;
type SocketRegistry = Map<string, P2PartyWSClient>;

const handleRoomWithClient = async (
  prisma: HandleRoomPrisma,
  clients: SocketRegistry,
  fromPeerId: string,
  ws: P2PartyWSClient,
  roomLocator: string,
  roomRequestId: string,
) => {
  const isCurrent = () =>
    ws.data.peerId === fromPeerId && isCurrentVerifiedSocket(clients, ws);

  try {
    await runPeerRoomMutation(fromPeerId, async () => {
      if (!isCurrent())
        throw new RoomRequestRefused(
          "Room request socket is no longer current",
        );

      const identifier = requireRoomLocator(roomLocator);
      const roomId = await runMembershipMutation("room", identifier, () =>
        withClaimedRoom(prisma, fromPeerId, ws.data, identifier, async (tx) => {
          const peer: Peer | null = await tx.peer.findUnique({
            where: { id: fromPeerId },
            select: {
              id: true,
              publicKey: true,
              createdAt: true,
              _count: { select: { rooms: true } },
              rooms: {
                where: { identifier },
                select: { id: true },
                take: 1,
              },
            },
          });

          if (!peer || peer.publicKey !== ws.data.publicKey || !isCurrent())
            throw new RoomRequestRefused(
              "Room id request was sent by a non-existing or unverified client",
            );

          const wasMember = peer.rooms.length > 0;
          // A new membership is charged to the identity's age allowance and
          // the socket's source key, aggregate and coarse prefix in this
          // worker, and to the fleet counter in this transaction, but only
          // once the join is about to be written: a refusal below (full room,
          // replaced socket) must not spend it. Checking here first keeps a
          // source with no budget left from creating room rows. A rejoin of
          // a room the identity is already in is not charged. A socket
          // without a lease (only in tests) has no budget in this worker.
          const membershipBudget = ws.data.admission;
          if (
            !wasMember &&
            ((peer._count?.rooms ?? 0) >= admissionLimits.roomsPerIdentity ||
              !(membershipBudget?.canAddMembership(peer.createdAt) ?? true))
          )
            throw new RoomRequestRefused("Room membership capacity reached");

          // Keep unique room creation free of nested writes so Prisma emits one
          // atomic PostgreSQL upsert instead of a find-then-create race.
          const room = await tx.room.upsert({
            where: { identifier },
            update: { identifier },
            create: { identifier },
            include: { _count: { select: { peers: true } } },
          });
          if (!isCurrent())
            throw new RoomRequestRefused(
              "Room request socket was replaced before membership",
            );

          if (
            !wasMember &&
            (room._count?.peers ?? 0) >= admissionLimits.peersPerRoom
          )
            throw new RoomRequestRefused("Room member capacity reached");
          if (
            !wasMember &&
            !(membershipBudget?.newMembership(peer.createdAt) ?? true)
          )
            throw new RoomRequestRefused("Room membership capacity reached");
          if (!wasMember) await chargeCreation(tx, "membership");
          await tx.room.update({
            where: { id: room.id },
            data: {
              peers: {
                connect: {
                  id: peer.id,
                },
              },
            },
          });

          // Throwing inside this transaction rolls back the membership. A
          // successor waits on the peer row.
          if (!isCurrent())
            throw new RoomRequestRefused(
              "Room request socket was replaced during membership",
            );

          return room.id;
        }),
      );
      if (!isCurrent())
        throw new RoomRequestRefused(
          "Room request socket was replaced before acknowledgement",
        );
      // The relay endpoint travels with the room response because that is
      // where the client builds its RTCConfiguration. Credentials are
      // short-lived and identity-bound and are issued with every join; all
      // joins of one identity inside one credential lifetime receive the
      // same credential (see createTurnCredentials).
      ws.data.admission?.joinedRoom(roomId);
      const turnCredentials = createTurnCredentials(
        ws.data.publicKey,
        process.env.COTURN_SECRET,
      );

      sendBounded(
        ws,
        JSON.stringify({
          type: "roomId",
          roomId,
          roomLocator,
          roomRequestId,
          protocolVersion: SIGNALING_PROTOCOL_VERSION,
          ...(turnCredentials ? { turnCredentials } : {}),
        } satisfies WebSocketMessageRoomIdResponse),
      );
    });
  } catch (error) {
    if (error instanceof LostRoomClaim) {
      error.close(ws);
      return;
    }
    console.error("p2party: room request refused", describeError(error));

    if (isCurrent()) {
      // Capacity and database failures refuse this request without stranding
      // an otherwise healthy authenticated socket.
      sendBounded(
        ws,
        JSON.stringify({
          type: "error",
          fromAction: "requestRoomId",
          error: {
            message:
              "Room request could not be served or its admission limit was reached",
          },
        } as WebSocketMessageError),
      );
      return;
    }

    // Not current: this socket was already superseded (or is mid a fresh
    // authentication cycle) before or during the mutation -- a race, not a
    // fault against a live client. No frame was sent above, so there is
    // nothing terminate() can drop here.
    ws.terminate();
  }
};

export const createHandleRoom =
  (prisma: HandleRoomPrisma, clients?: SocketRegistry) =>
  (
    fromPeerId: string,
    ws: P2PartyWSClient,
    roomLocator: string,
    roomRequestId: string,
  ) =>
    handleRoomWithClient(
      prisma,
      clients ?? wsClients,
      fromPeerId,
      ws,
      roomLocator,
      roomRequestId,
    );

const handleRoom = createHandleRoom(sharedPrisma);

export default handleRoom;
