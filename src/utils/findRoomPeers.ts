import { isSigningIdentity } from "./signalingIdentity";
import { pgPool, prisma as sharedPrisma } from "../prismaClient";

import type { ProcessPrismaClient } from "../prismaClient";
import type { P2PartyWSClient } from "../wsServer";
import { wsClients } from "../wsServer";
import { localRegistryTrusted, SERVER_ID, siblingPresenceOf } from "../pubsub";
import { isCurrentVerifiedSocket } from "./socketAuth";
import { describeError } from "./logError";
import {
  knownMember,
  learnMembership,
  membershipEpoch,
} from "./roomMembership";

type FindRoomPeersPrisma = Pick<ProcessPrismaClient, "peer">;
type SocketRegistry = Map<string, P2PartyWSClient>;

/** The target of a relayed frame, found as a member of the sender's room. */
export interface RoomTarget {
  /** The process holding the target's socket, or null when it holds none. */
  serverId: string | null;
  /** Which of that process's sockets holds it: the claim's owner token. */
  socketGeneration: string | null;
  /**
   * Set when the target's membership of this room is not yet verified: the
   * target is on a sibling process on this host, as that process announced
   * (pubsub.ts), and that process checks the membership before it delivers.
   */
  unverifiedRoom?: string;
}

/**
 * The membership query: the target's routing claim when the target and the
 * sender (its peer id and the key it proved) are both members of the room;
 * null otherwise.
 */
export type RoomTargetQuery = (
  roomId: string,
  fromPeerId: string,
  publicKey: string,
  toPeerId: string,
) => Promise<RoomTarget | null>;

/** The query through Prisma's model API: what the unit tests inject. */
export const prismaRoomTargetQuery =
  (prisma: FindRoomPeersPrisma): RoomTargetQuery =>
  (roomId, fromPeerId, publicKey, toPeerId) =>
    prisma.peer.findFirst({
      where: {
        id: toPeerId,
        rooms: {
          some: {
            id: roomId,
            peers: { some: { id: fromPeerId, publicKey } },
          },
        },
      },
      select: { serverId: true, socketGeneration: true },
    });

/**
 * The same query as plain SQL on the request pool, prepared once per
 * connection: four primary-key lookups ("_PeerRooms" (A, B) and "Peer" (id)),
 * whatever the planner's statistics, and none of the Prisma query
 * interpreter's work on the main thread, which was about 40 % of it while
 * relaying (2026-12-04 scalability report).
 */
export const pgRoomTargetQuery =
  (pool: Pick<typeof pgPool, "query"> = pgPool): RoomTargetQuery =>
  async (roomId, fromPeerId, publicKey, toPeerId) => {
    const { rows } = await pool.query<{
      serverId: string | null;
      socketGeneration: string | null;
    }>({
      name: "p2party-room-target",
      text: `SELECT t."serverId", t."socketGeneration"
        FROM "_PeerRooms" mt JOIN "Peer" t ON t.id = mt."A"
        WHERE mt."A" = $3::uuid AND mt."B" = $1::uuid
          AND EXISTS (SELECT 1 FROM "_PeerRooms" ms JOIN "Peer" s ON s.id = ms."A"
            WHERE ms."A" = $2::uuid AND ms."B" = $1::uuid AND s."publicKey" = $4)`,
      values: [roomId, fromPeerId, toPeerId, publicKey],
    });
    return rows[0] ?? null;
  };

export interface FindRoomTargetOptions {
  /** The membership query; Prisma's model API unless given. */
  query?: RoomTargetQuery;
  /**
   * Use and fill this process's membership cache (roomMembership.ts) and the
   * siblings' announced sockets. Off unless asked for, as in unit tests that
   * count queries.
   */
  cache?: boolean;
  self?: string;
  presence?: typeof siblingPresenceOf;
  /** Whether a target held here may skip its claim (localRegistryTrusted). */
  trustLocal?: () => boolean;
}

/**
 * Find `toPeerId` as a member of `roomId`, for a frame `ws` relays to it.
 *
 * With the cache: when this process saw the sender's identity join the room
 * (or the database confirmed it), and the target's current socket is here and
 * a member too, the target is answered from memory, with no query. When the
 * target is on a sibling process of this host, the target is answered from
 * that process's announcement, and that process checks the target's
 * membership before it delivers. Otherwise one query: the target's row,
 * returned only when the target is a member of the room and the sending
 * socket's identity (its peer id and the key it proved) is a member too. It
 * loads the target's routing claim (server and socket generation) and nothing
 * of the room's membership.
 *
 * Every refusal is the same silent undefined: a sender cannot tell a missing
 * room from a missing target, or either from a target in another room, so it
 * cannot use a relay to test whether a key ever registered. A database fault
 * is a server fault, so it refuses this one frame and leaves the socket up.
 */
const findRoomTargetWithClient = async (
  query: RoomTargetQuery,
  clients: SocketRegistry,
  options: FindRoomTargetOptions,
  ws: P2PartyWSClient,
  roomId: string,
  fromPeerId: string,
  toPeerId: string,
): Promise<RoomTarget | undefined> => {
  const isCurrentSource = () =>
    ws.data.peerId === fromPeerId &&
    isSigningIdentity(ws.data.publicKey) &&
    isCurrentVerifiedSocket(clients, ws);

  try {
    if (!isCurrentSource()) return undefined;

    const self = options.self ?? SERVER_ID;
    const local = clients.get(toPeerId);
    const localCurrent =
      local !== undefined && isCurrentVerifiedSocket(clients, local);
    if (options.cache && knownMember(ws, roomId)) {
      if (
        localCurrent &&
        knownMember(local, roomId) &&
        (options.trustLocal ?? localRegistryTrusted)()
      )
        return {
          serverId: self,
          socketGeneration: local.data.socketGeneration,
        };
      if (!localCurrent) {
        const sibling = (options.presence ?? siblingPresenceOf)(toPeerId);
        if (sibling)
          return {
            serverId: sibling.serverId,
            socketGeneration: sibling.generation,
            unverifiedRoom: roomId,
          };
      }
    }

    const sourceEpoch = membershipEpoch(ws);
    const targetEpoch = local ? membershipEpoch(local) : 0;
    const target = await query(roomId, fromPeerId, ws.data.publicKey, toPeerId);
    if (!target || !isCurrentSource()) return undefined;
    if (options.cache) {
      learnMembership(ws, roomId, sourceEpoch);
      if (
        local &&
        clients.get(toPeerId) === local &&
        isCurrentVerifiedSocket(clients, local) &&
        target.serverId === self &&
        target.socketGeneration === local.data.socketGeneration
      )
        learnMembership(local, roomId, targetEpoch);
    }
    return target;
  } catch (error) {
    console.error("findRoomPeers failed", describeError(error));

    return undefined;
  }
};

export const createFindRoomTarget =
  (
    prisma: FindRoomPeersPrisma,
    clients?: SocketRegistry,
    options: FindRoomTargetOptions = {},
  ) =>
  (ws: P2PartyWSClient, roomId: string, fromPeerId: string, toPeerId: string) =>
    findRoomTargetWithClient(
      options.query ?? prismaRoomTargetQuery(prisma),
      clients ?? wsClients,
      options,
      ws,
      roomId,
      fromPeerId,
      toPeerId,
    );

/** Whether the sender and `toPeerId` are both members of `roomId`. */
export const createFindRoomPeers = (
  prisma: FindRoomPeersPrisma,
  clients?: SocketRegistry,
  options: FindRoomTargetOptions = {},
) => {
  const findTarget = createFindRoomTarget(prisma, clients, {
    ...options,
    // A caller that only asks whether both are members needs the target's
    // membership verified here, not by the process holding it.
    presence: () => undefined,
  });
  return async (
    ws: P2PartyWSClient,
    roomId: string,
    fromPeerId: string,
    toPeerId: string,
  ): Promise<boolean> =>
    (await findTarget(ws, roomId, fromPeerId, toPeerId)) !== undefined;
};

/** This process's relay lookup: the cache, the siblings, then plain SQL. */
const processOptions: FindRoomTargetOptions = {
  query: pgRoomTargetQuery(),
  cache: true,
};

export const findRoomTarget = createFindRoomTarget(
  sharedPrisma,
  undefined,
  processOptions,
);

const findRoomPeers = createFindRoomPeers(
  sharedPrisma,
  undefined,
  processOptions,
);

export default findRoomPeers;
