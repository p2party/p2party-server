import { findRoomTarget } from "./findRoomPeers";

import { wsClients } from "../wsServer";
import { deliverRoomTarget, sendToPeerOnServer } from "../pubsub";
import { SIGNALING_PROTOCOL_VERSION } from "./signalingProtocol";

import type { P2PartyWSClient } from "../wsServer";
import type {
  WebSocketMessageDescriptionSend,
  WebSocketMessageDescriptionReceive,
} from "./interfaces";

interface HandleDescriptionDependencies {
  clients?: Map<string, P2PartyWSClient>;
  findRoomTarget?: typeof findRoomTarget;
  sendToPeerOnServer?: (
    toPeerId: string,
    serverId: string,
    payload: string,
  ) => Promise<boolean>;
}

const handleDescriptionWithDependencies = async (
  clients: Map<string, P2PartyWSClient>,
  findTarget: typeof findRoomTarget,
  send: NonNullable<HandleDescriptionDependencies["sendToPeerOnServer"]>,
  ws: P2PartyWSClient,
  msg: WebSocketMessageDescriptionSend,
) => {
  // One query: the target's routing claim, only if both are room members.
  const target = await findTarget(ws, msg.roomId, msg.fromPeerId, msg.toPeerId);
  if (!target) return;

  // Build once: the same bytes are either delivered locally or handed to
  // the instance that owns the target's socket.
  const payload = JSON.stringify({
    type: "description",
    description: msg.description,
    fromPeerId: msg.fromPeerId,
    fromPeerPublicKey: ws.data.publicKey,
    roomId: msg.roomId,
    protocolVersion: SIGNALING_PROTOCOL_VERSION,
    message: `Received remote description for RTCPeerConnection from client ${msg.fromPeerId} on room ${msg.roomId}`,
  } as WebSocketMessageDescriptionReceive);

  // Where the target's claim says its current socket is: a socket here only
  // if the claim names it, the owner's link or queue otherwise
  // (deliverByClaim). The membership query, or this process's membership
  // cache, already resolved it; a target a sibling announced is checked by
  // that sibling (deliverRoomTarget).
  await deliverRoomTarget(msg.toPeerId, target, payload, clients, send);
};

export const createHandleDescription =
  (dependencies: HandleDescriptionDependencies = {}) =>
  (ws: P2PartyWSClient, msg: WebSocketMessageDescriptionSend) =>
    handleDescriptionWithDependencies(
      dependencies.clients ?? wsClients,
      dependencies.findRoomTarget ?? findRoomTarget,
      dependencies.sendToPeerOnServer ?? sendToPeerOnServer,
      ws,
      msg,
    );

const handleDescription = createHandleDescription();

export default handleDescription;
