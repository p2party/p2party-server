import { WORKER_LEASE_MS } from "../db/workerLease";
import { pgPool, prisma as sharedPrisma } from "../prismaClient";

import type { ProcessPrismaClient } from "../prismaClient";

import { wsClients } from "../wsServer";
import {
  deliverByClaim,
  releaseClosedClaim,
  SERVER_ID,
  sendToPeerOnServer,
} from "../pubsub";
import { createBatcher } from "./batch";
import { SIGNALING_PROTOCOL_VERSION } from "./signalingProtocol";
import { describeError } from "./logError";
import {
  isCurrentVerifiedSocket,
  PERMANENT_CLOSE_CODE,
  retireClosedSocket,
  wireSocketGeneration,
} from "./socketAuth";

import type { P2PartyWSClient } from "../wsServer";
import type {
  PeerDepartureReason,
  WebSocketMessageError,
  WebSocketMessagePeerLeft,
  WebSocketMessagePeersResponse,
  WebSocketMessageConnectionRequest,
} from "../utils/interfaces";
import { sendBounded } from "./socketSend";
import { learnMembership, membershipEpoch } from "./roomMembership";

type HandlePeersPrisma = Pick<ProcessPrismaClient, "peer" | "room">;
type SendToPeerOnServer = (
  toPeerId: string,
  serverId: string,
  payload: string,
) => Promise<boolean>;

interface HandlePeersDependencies {
  clients?: Map<string, P2PartyWSClient>;
  /** Hands an introduction to the instance holding a member's socket. */
  sendToPeerOnServer?: SendToPeerOnServer;
}

/** How long one read of the live workers serves snapshots. */
export const LIVE_WORKERS_TTL_MS = 1_000;

let liveWorkersRead:
  { at: number; workers: Promise<Set<string>>; store: unknown } | undefined;

/**
 * The server ids whose lease is live, read at most once a second per
 * database client: the "Worker" table has one row per worker. A worker that
 * started within the second has no claims older than its first logins, which
 * the next read lists; this process is always live while it serves.
 */
export const liveWorkers = (
  prisma: Pick<ProcessPrismaClient, "$queryRaw">,
  now: number = performance.now(),
): Promise<Set<string>> => {
  if (
    liveWorkersRead &&
    liveWorkersRead.store === prisma &&
    now - liveWorkersRead.at < LIVE_WORKERS_TTL_MS
  )
    return liveWorkersRead.workers;
  const workers = prisma.$queryRaw<{ serverId: string }[]>`
      SELECT "serverId" FROM "Worker"
      WHERE "lastSeenAt" > now() - ${WORKER_LEASE_MS} * interval '1 millisecond'`.then(
    (rows) => new Set([SERVER_ID, ...rows.map((row) => row.serverId)]),
  );
  const read = { at: now, workers, store: prisma as unknown };
  liveWorkersRead = read;
  workers.catch(() => {
    if (liveWorkersRead === read) liveWorkersRead = undefined;
  });
  return workers;
};

const handlePeersWithClient = async (
  prisma: HandlePeersPrisma & Pick<ProcessPrismaClient, "$queryRaw">,
  clients: Map<string, P2PartyWSClient>,
  send: SendToPeerOnServer,
  fromPeerId: string,
  ws: P2PartyWSClient,
  roomId: string,
  rosterRequestId?: string,
  targetPeerIds?: readonly string[],
) => {
  const isCurrentRequester = () =>
    ws.data.peerId === fromPeerId && isCurrentVerifiedSocket(clients, ws);

  // Counted apart from other frames, before any database work
  // (PEERS_REQUESTS_PER_IDENTITY_PER_MINUTE). A request past it is dropped.
  if (ws.data.admission && !ws.data.admission.peersRequest()) return;

  try {
    let fromPeerPublicKey = "";
    try {
      const fromPeer = await prisma.peer.findUnique({
        where: { id: fromPeerId },
      });

      if (!isCurrentRequester()) return;

      if (!fromPeer || fromPeer.publicKey !== ws.data.publicKey) {
        sendBounded(
          ws,
          JSON.stringify({
            type: "error",
            fromAction: "requestPeers",
            error: {
              message: "Peers request was sent from an unverified peer",
            },
          } as WebSocketMessageError),
        );

        // Peer rows are never deleted, and this socket already proved
        // ownership of ws.data.publicKey via the challenge, so this branch
        // means the identity claim itself is broken -- not a database fault
        // (that is the catch below) and not a race (isCurrentRequester()
        // above already confirmed this is still the current owner of
        // fromPeerId). Retrying with the same credentials cannot succeed;
        // PERMANENT_CLOSE_CODE tells the client so instead of the bare
        // close's 1005, which its reconnect ladder retries forever.
        ws.close(
          PERMANENT_CLOSE_CODE,
          "Peer identity does not match this socket",
        );

        return;
      } else fromPeerPublicKey = fromPeer.publicKey;
    } catch (error) {
      // A caught database error is a server fault, not evidence about the
      // requester. Pool exhaustion or a replica hiccup used to close a healthy
      // member's socket -- terminal on the client (C4) -- while telling it that
      // it does not exist. Refuse this one request and leave the socket up,
      // exactly as findRoomPeers now does.
      console.error("handlePeers peer lookup failed", describeError(error));
      if (!isCurrentRequester()) return;
      sendBounded(
        ws,
        JSON.stringify({
          type: "error",
          fromAction: "requestPeers",
          error: {
            message:
              "Peers request from peer with id " +
              fromPeerId +
              " could not be served",
          },
        } as WebSocketMessageError),
      );

      return;
    }

    if (fromPeerPublicKey.length === 0) return;

    try {
      const epoch = membershipEpoch(ws);
      // Prisma loads the members as two primary-key reads (the membership
      // rows, then the peers by id), so this read costs O(room), whatever the
      // planner's statistics.
      const room = await prisma.room.findUnique({
        where: { id: roomId },
        include: {
          peers: true,
        },
      });

      if (!room?.peers.some((peer) => peer.id === fromPeerId))
        throw new Error("Requesting peer is not a member of this room");
      if (!isCurrentRequester()) return;
      learnMembership(ws, roomId, epoch);

      // An explicit request opts in: old clients still receive only accepted
      // peer deltas. This is membership, including offline members, not proof
      // that any listed peer accepted a connection. Send before any remote
      // delivery await so a delayed introduction cannot stale this snapshot.
      //
      // Snapshots are rate-limited per identity (ROSTER_SNAPSHOT_INTERVAL_MS).
      // A request with none left gets the answer a request without
      // rosterRequestId gets: the introductions below, whose acceptances
      // reach the requester as `peers` deltas. The SDK applies a snapshot
      // only when one arrives for its current rosterRequestId, so a missing
      // one leaves its known membership as it was until a later request.
      if (rosterRequestId && (ws.data.admission?.rosterSnapshot() ?? true)) {
        // A member's generation is listed when its claim names a worker with
        // a live lease. The claims came with the members above; the live
        // workers are a read of the few rows of "Worker" (liveWorkers). The
        // snapshot used to join the members to "Peer" and "Worker" in one
        // query, which the planner, with statistics gathered while few peers
        // were online, ran from "Worker" through every online peer: about
        // 1.8 microseconds per online peer per snapshot, 62 to 71 ms at
        // 10,000 online (2026-12-04 scalability report).
        const live = await liveWorkers(prisma);
        if (!isCurrentRequester()) return;
        const generations = new Map(
          room.peers.flatMap((peer) =>
            peer.serverId && peer.socketGeneration && live.has(peer.serverId)
              ? [[peer.id, peer.socketGeneration] as const]
              : [],
          ),
        );
        sendBounded(
          ws,
          JSON.stringify({
            type: "peers",
            rosterKind: "snapshot",
            rosterRequestId,
            roomId,
            peers: room.peers
              .filter((peer) => peer.id !== fromPeerId)
              .map((peer) => {
                const generation = generations.get(peer.id);
                return {
                  id: peer.id,
                  publicKey: peer.publicKey,
                  ...(generation ? { socketGeneration: generation } : {}),
                };
              }),
            protocolVersion: SIGNALING_PROTOCOL_VERSION,
          } satisfies WebSocketMessagePeersResponse),
        );
      }

      // One round of introductions per request, from a bucket per requester
      // and room (INTRODUCTIONS_PER_TARGET_PER_MINUTE): a member past it is
      // answered with its snapshot alone.
      if (ws.data.admission && !ws.data.admission.introductions(roomId)) return;

      const len = room?.peers.length ?? 0;
      for (let i = 0; i < len; i++) {
        if (!isCurrentRequester()) return;
        if (
          room &&
          room.peers[i] &&
          room.peers[i].id !== fromPeerId &&
          (targetPeerIds === undefined ||
            targetPeerIds.includes(room.peers[i].id))
        ) {
          const peer = room.peers[i];
          const introduction = JSON.stringify({
            type: "peerConnection",
            roomId,
            peer: {
              id: fromPeerId,
              publicKey: fromPeerPublicKey,
              // Names the requesting socket, so a member that was told this
              // identity departed can tell its return from a stale report.
              socketGeneration: wireSocketGeneration(ws.data),
            },
            protocolVersion: SIGNALING_PROTOCOL_VERSION,
          } satisfies WebSocketMessageConnectionRequest);
          // Where the member's claim, read with the room, says its current
          // socket is (deliverByClaim): a socket here only if the claim names
          // it, the owner's queue otherwise; a member with no claim is offline
          // and is sent nothing. No isAlive conjunct: it is false for the
          // whole round trip of every 10 s ping, so it was never a transport
          // requirement; the pong timer is what evicts a dead socket.
          if (!isCurrentRequester()) return;
          await deliverByClaim(peer.id, peer, introduction, clients, send);
        }
      }

      // ws.send(
      //   JSON.stringify({
      //     type: "peers",
      //     roomId,
      //     peers,
      //   } as WebSocketMessagePeersResponse),
      // );

      return;
    } catch (error) {
      // Two unrelated causes land here and neither earns a close. One is a
      // database fault, the same server-side fault as above. The other is the
      // membership check, which a requestPeers already in flight when its peer
      // leaves and rejoins trips on a pure race: the roster is momentarily
      // missing a member whose socket is perfectly healthy. Both used to close
      // that socket and blame a room that does exist. The message stays
      // identical for both causes, so no room-existence bit is exposed.
      console.error("handlePeers room lookup failed", describeError(error));
      if (!isCurrentRequester()) return;
      sendBounded(
        ws,
        JSON.stringify({
          type: "error",
          fromAction: "requestPeers",
          error: {
            message:
              "Peers request for room with id " +
              roomId +
              " could not be served",
          },
        } as WebSocketMessageError),
      );

      return;
    }
  } catch (error) {
    // If it is ever reached, only a fixed message goes to the client: the
    // caught value can be anything thrown below, such as a database driver
    // error with its codes and version.
    console.error("handlePeers failed", describeError(error));
    if (!isCurrentRequester()) return;
    sendBounded(
      ws,
      JSON.stringify({
        type: "error",
        fromAction: "requestPeers",
        error: { message: "Peers request could not be served" },
      } as WebSocketMessageError),
    );

    ws.close();

    return;
  }
};

export const createHandlePeers =
  (
    prisma: HandlePeersPrisma & Pick<ProcessPrismaClient, "$queryRaw">,
    dependencies: HandlePeersDependencies = {},
  ) =>
  (
    fromPeerId: string,
    ws: P2PartyWSClient,
    roomId: string,
    rosterRequestId?: string,
    targetPeerIds?: readonly string[],
  ) =>
    handlePeersWithClient(
      prisma,
      dependencies.clients ?? wsClients,
      dependencies.sendToPeerOnServer ?? sendToPeerOnServer,
      fromPeerId,
      ws,
      roomId,
      rosterRequestId,
      targetPeerIds,
    );

const handlePeers = createHandlePeers(sharedPrisma);

export default handlePeers;

/**
 * Charges an announcement's frame count to the departing socket's source
 * before anything is sent (AdmissionLease.departureFrames); false skips it.
 */
export type DepartureBudget = (frames: number) => boolean;

const unlimited: DepartureBudget = () => true;

/** The departing socket's budget; a socket without a lease has none. */
export const departureBudgetOf =
  (ws: P2PartyWSClient): DepartureBudget =>
  (frames) =>
    ws.data.admission ? ws.data.admission.departureFrames(frames) : true;

/**
 * Counts announcements the departure budgets skipped and reports them at warn
 * level at most once a minute, as counts with no identifiers: a flood of
 * closes from one source makes one journal line a minute, not one per close.
 * The first skip after a quiet minute is reported at once, with the skips
 * counted since the previous report.
 */
export const createSkippedDepartureReport = (now: () => number = Date.now) => {
  let reportedAt: number | undefined;
  let announcements = 0;
  let frames = 0;
  return (skippedFrames: number): void => {
    announcements++;
    frames += skippedFrames;
    const at = now();
    if (reportedAt !== undefined && at - reportedAt < 60_000) return;
    console.warn(
      `p2party: skipped ${String(announcements)} departure announcement(s) of ${String(frames)} frame(s) over the per-source departure budget`,
    );
    reportedAt = at;
    announcements = 0;
    frames = 0;
  };
};

const reportSkippedDeparture = createSkippedDepartureReport();

interface DepartureDependencies {
  clients?: Map<string, P2PartyWSClient>;
  sendToPeerOnServer?: SendToPeerOnServer;
  /** Where a skipped announcement is counted; the process's report by default. */
  reportSkipped?: (frames: number) => void;
}

/** A member a departure is announced to, with its routing claim. */
interface DepartureRecipient {
  id: string;
  serverId: string | null;
  socketGeneration: string | null;
}

/** What one `peerLeft` frame reports. */
export interface PeerDeparture {
  peerId: string;
  /** Generation of the socket that left or closed; never empty. */
  socketGeneration: string;
  reason: PeerDepartureReason;
}

/** One frame to hand on: to a current socket here, or to its owner's queue. */
type DepartureDelivery =
  | { payload: string; local: P2PartyWSClient }
  | { payload: string; toPeerId: string; serverId: string };

/**
 * The `peerLeft` frames for one room's online members, routed the way relayed
 * frames travel: straight to a current socket here, through the owning
 * instance's queue for a socket held elsewhere (the claim was read with the
 * membership, so no second lookup). A member with neither is offline and gets
 * nothing.
 */
const peerLeftDeliveries = (
  clients: Map<string, P2PartyWSClient>,
  roomId: string,
  departure: PeerDeparture,
  recipients: readonly DepartureRecipient[],
  self: string = SERVER_ID,
): DepartureDelivery[] => {
  const payload = JSON.stringify({
    type: "peerLeft",
    roomId,
    peerId: departure.peerId,
    reason: departure.reason,
    socketGeneration: departure.socketGeneration,
    protocolVersion: SIGNALING_PROTOCOL_VERSION,
  } satisfies WebSocketMessagePeerLeft);
  const deliveries: DepartureDelivery[] = [];
  for (const member of recipients) {
    if (member.id === departure.peerId || !member.serverId) continue;
    // Routed by the member's claim, as relayed frames are (deliverByClaim):
    // a socket here only if the claim names it.
    if (member.serverId !== self) {
      deliveries.push({
        payload,
        toPeerId: member.id,
        serverId: member.serverId,
      });
      continue;
    }
    const local = clients.get(member.id);
    if (
      local &&
      isCurrentVerifiedSocket(clients, local) &&
      local.data.socketGeneration === member.socketGeneration
    )
      deliveries.push({ payload, local });
  }
  return deliveries;
};

/**
 * Charge a whole announcement to the departing socket's source, then hand it
 * on. One the budget cannot hold is skipped whole and counted: members then
 * learn of the departure only from their own edges, as before this frame
 * existed, and nothing else changes. Returns how many frames were handed on.
 */
const announce = async (
  deliveries: readonly DepartureDelivery[],
  budget: DepartureBudget,
  dependencies: DepartureDependencies,
): Promise<number> => {
  if (deliveries.length === 0) return 0;
  if (!budget(deliveries.length)) {
    (dependencies.reportSkipped ?? reportSkippedDeparture)(deliveries.length);
    return 0;
  }
  const send = dependencies.sendToPeerOnServer ?? sendToPeerOnServer;
  let delivered = 0;
  for (const delivery of deliveries) {
    if ("local" in delivery) {
      // Checked again: an earlier delivery's await may have outlived it.
      if (
        isCurrentVerifiedSocket(
          dependencies.clients ?? wsClients,
          delivery.local,
        )
      ) {
        if (sendBounded(delivery.local, delivery.payload)) delivered++;
      }
    } else if (
      await send(delivery.toPeerId, delivery.serverId, delivery.payload)
    )
      delivered++;
  }
  return delivered;
};

/**
 * Tell the other online members of `roomId` that `peerId` left it. Called by
 * the leave handler after the membership row is gone, inside that peer's
 * membership lock, so a rejoin on the same process is announced after it.
 * At most MAX_PEERS_PER_ROOM - 1 frames per leave, charged to `budget`.
 */
export const createAnnounceRoomLeave =
  (
    prisma: Pick<ProcessPrismaClient, "room">,
    dependencies: DepartureDependencies = {},
  ) =>
  async (
    roomId: string,
    peerId: string,
    socketGeneration: string,
    budget: DepartureBudget = unlimited,
  ): Promise<number> => {
    if (socketGeneration.length === 0) return 0;
    // Online members only (a row with a routing claim), never the leaver.
    const room = await prisma.room.findUnique({
      where: { id: roomId },
      select: {
        peers: {
          where: { id: { not: peerId }, serverId: { not: null } },
          select: { id: true, serverId: true, socketGeneration: true },
        },
      },
    });
    if (!room) return 0;
    return announce(
      peerLeftDeliveries(
        dependencies.clients ?? wsClients,
        roomId,
        { peerId, socketGeneration, reason: "left" },
        room.peers,
      ),
      budget,
      dependencies,
    );
  };

/**
 * Tell the online members of every room `peerId` belongs to that it went
 * offline: one frame per member per room, at most
 * MAX_FRAMES_PER_OFFLINE_ANNOUNCEMENT, charged to `budget` as one
 * announcement. The membership is read with the identity's routing claim,
 * after the closing socket released it: a claim found here belongs to a
 * successor socket that has already committed, on this instance or another,
 * and nothing is announced.
 */
export const createAnnounceOffline =
  (
    prisma: Pick<ProcessPrismaClient, "peer">,
    dependencies: DepartureDependencies = {},
  ) =>
  async (
    peerId: string,
    socketGeneration: string,
    budget: DepartureBudget = unlimited,
  ): Promise<number> => {
    if (socketGeneration.length === 0) return 0;
    const peer = await prisma.peer.findUnique({
      where: { id: peerId },
      select: {
        serverId: true,
        rooms: {
          select: {
            id: true,
            peers: {
              where: { id: { not: peerId }, serverId: { not: null } },
              select: { id: true, serverId: true, socketGeneration: true },
            },
          },
        },
      },
    });
    if (!peer || peer.serverId !== null) return 0;
    const clients = dependencies.clients ?? wsClients;
    return announce(
      peer.rooms.flatMap((room) =>
        peerLeftDeliveries(
          clients,
          room.id,
          { peerId, socketGeneration, reason: "offline" },
          room.peers,
        ),
      ),
      budget,
      dependencies,
    );
  };

/** The rooms of departing identities and their online members, in batches. */
const offlineRooms = createBatcher<string, Map<string, DepartureRecipient[]>>(
  async (peerIds) => {
    const { rows } = await pgPool.query<
      DepartureRecipient & { leaver: string; room: string }
    >({
      name: "p2party-offline-members",
      text: `SELECT m."A" AS leaver, m."B" AS room, p.id, p."serverId", p."socketGeneration"
        FROM "Peer" d
        JOIN "_PeerRooms" m ON m."A" = d.id
        JOIN "_PeerRooms" o ON o."B" = m."B" AND o."A" <> m."A"
        JOIN "Peer" p ON p.id = o."A" AND p."serverId" IS NOT NULL
        WHERE d.id = ANY($1::uuid[]) AND d."serverId" IS NULL`,
      values: [peerIds],
    });
    const byLeaver = new Map<string, Map<string, DepartureRecipient[]>>();
    for (const { leaver, room, ...member } of rows) {
      let rooms = byLeaver.get(leaver);
      if (!rooms) byLeaver.set(leaver, (rooms = new Map()));
      let members = rooms.get(room);
      if (!members) rooms.set(room, (members = []));
      members.push(member);
    }
    return peerIds.map((peerId) => byLeaver.get(peerId) ?? new Map());
  },
  200,
);

/**
 * createAnnounceOffline's work for the close handler, with the membership
 * reads of identities going offline together sent as one statement
 * (batch.ts). An identity whose claim a successor took since its release is
 * read as having no rooms, and nothing is announced, as there.
 */
export const announceOfflineBatched = async (
  peerId: string,
  socketGeneration: string,
  budget: DepartureBudget = unlimited,
  clients: Map<string, P2PartyWSClient> = wsClients,
): Promise<number> => {
  if (socketGeneration.length === 0) return 0;
  const rooms = await offlineRooms(peerId);
  return announce(
    [...rooms].flatMap(([roomId, recipients]) =>
      peerLeftDeliveries(
        clients,
        roomId,
        { peerId, socketGeneration, reason: "offline" },
        recipients,
      ),
    ),
    budget,
    { clients },
  );
};

interface SocketCloseDependencies {
  clients?: Map<string, P2PartyWSClient>;
  /** Release the claim by owner token; whether it cleared it (pubsub.ts). */
  release?: (peerId: string, socketGeneration: string) => Promise<boolean>;
  announceOffline?: (
    peerId: string,
    socketGeneration: string,
    budget: DepartureBudget,
  ) => Promise<number>;
}

/**
 * The close handler's departure step. Retire the closed socket, and when it
 * was its identity's last socket (it was current here and its release
 * cleared the claim), announce the identity offline to its rooms, within
 * the identity's MAX_OFFLINE_ANNOUNCEMENTS_PER_IDENTITY_PER_MINUTE and its
 * source's departure budget.
 *
 * A socket that never authenticated, never became current, or was replaced
 * by a newer session (here or on another instance) releases nothing and
 * announces nothing. An identity in no room has no one to tell. Never
 * throws: a failed announcement is logged without identifiers.
 *
 * Returns how many frames were handed on.
 */
export const createRetireClosedSocket =
  (dependencies: SocketCloseDependencies = {}) =>
  async (ws: P2PartyWSClient): Promise<number> => {
    const clients = dependencies.clients ?? wsClients;
    if (
      !(await retireClosedSocket(
        clients,
        ws,
        dependencies.release ?? releaseClosedClaim,
      ))
    )
      return 0;
    const socketGeneration = wireSocketGeneration(ws.data);
    if (!socketGeneration) return 0;
    if (ws.data.admission && !ws.data.admission.offlineAnnouncement()) return 0;
    try {
      return await (
        dependencies.announceOffline ??
        ((peerId, generation, budget) =>
          announceOfflineBatched(peerId, generation, budget, clients))
      )(ws.data.peerId, socketGeneration, departureBudgetOf(ws));
    } catch (error) {
      console.error(
        "p2party: offline announcement failed",
        describeError(error),
      );
      return 0;
    }
  };

/** This process's close-handler departure step (wsServer.ts). */
export const retireClosedSocketAndAnnounce = createRetireClosedSocket();
