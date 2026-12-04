import { findRoomTarget } from "./findRoomPeers";

import { wsClients } from "../wsServer";
import { deliverRoomTarget, sendToPeerOnServer } from "../pubsub";
import { SIGNALING_PROTOCOL_VERSION } from "./signalingProtocol";

import type { P2PartyWSClient } from "../wsServer";
import type {
  WebSocketMessageCandidateSend,
  WebSocketMessageCandidateReceive,
} from "./interfaces";

interface HandleCandidateDependencies {
  clients?: Map<string, P2PartyWSClient>;
  findRoomTarget?: typeof findRoomTarget;
  sendToPeerOnServer?: (
    toPeerId: string,
    serverId: string,
    payload: string,
  ) => Promise<boolean>;
}

const handleCandidateWithDependencies = async (
  clients: Map<string, P2PartyWSClient>,
  findTarget: typeof findRoomTarget,
  send: NonNullable<HandleCandidateDependencies["sendToPeerOnServer"]>,
  ws: P2PartyWSClient,
  msg: WebSocketMessageCandidateSend,
) => {
  // One query: the target's routing claim, only if both are room members.
  const target = await findTarget(ws, msg.roomId, msg.fromPeerId, msg.toPeerId);
  if (!target) return;

  // Build once: the same bytes are either delivered locally or handed to
  // the instance that owns the target's socket.
  const payload = JSON.stringify({
    type: "candidate",
    candidate: msg.candidate,
    fromPeerId: msg.fromPeerId,
    roomId: msg.roomId,
    protocolVersion: SIGNALING_PROTOCOL_VERSION,
    message: `Received candidate for RTCPeerConnection from client ${msg.fromPeerId}`,
  } as WebSocketMessageCandidateReceive);

  // Where the target's claim says its current socket is: a socket here only
  // if the claim names it, the owner's link or queue otherwise
  // (deliverByClaim). The membership query, or this process's membership
  // cache, already resolved it; a target a sibling announced is checked by
  // that sibling (deliverRoomTarget).
  await deliverRoomTarget(msg.toPeerId, target, payload, clients, send);
};

export const createHandleCandidate =
  (dependencies: HandleCandidateDependencies = {}) =>
  (ws: P2PartyWSClient, msg: WebSocketMessageCandidateSend) =>
    handleCandidateWithDependencies(
      dependencies.clients ?? wsClients,
      dependencies.findRoomTarget ?? findRoomTarget,
      dependencies.sendToPeerOnServer ?? sendToPeerOnServer,
      ws,
      msg,
    );

const handleCandidate = createHandleCandidate();

export default handleCandidate;
