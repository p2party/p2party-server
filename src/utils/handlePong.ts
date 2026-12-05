import { isUUID } from "./formats";
import { hasExactKeys, isRecord } from "./frameShape";

import { isCurrentProofOwnerSocket } from "./socketAuth";

import type { P2PartyWSClient, P2PartyWSMsg } from "../wsServer";
import type { WebSocketMessagePong } from "./interfaces";

const MAX_EXACT_PONG_CHARS = 128;

export const isExactPongMessage = (
  value: unknown,
): value is WebSocketMessagePong => {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["type", "fromPeerId"]) &&
    value.type === "pong" &&
    typeof value.fromPeerId === "string" &&
    isUUID(value.fromPeerId)
  );
};

const parseExactPong = (
  message: P2PartyWSMsg,
): WebSocketMessagePong | undefined => {
  if (typeof message !== "string" || message.length > MAX_EXACT_PONG_CHARS)
    return undefined;
  try {
    const parsed: unknown = JSON.parse(message);
    return isExactPongMessage(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Heartbeats bypass slow signaling work only after cryptographic proof and
 * exact process-local ownership. Routing-claim activation may still be in
 * flight; unlike application signaling, pong must keep that proved transport
 * alive while the claim completes.
 */
export const consumeProofOwnerPong = (
  clients: Map<string, P2PartyWSClient>,
  ws: P2PartyWSClient,
  message: P2PartyWSMsg,
): boolean => {
  const pong = parseExactPong(message);
  if (
    !pong ||
    pong.fromPeerId !== ws.data.peerId ||
    !isCurrentProofOwnerSocket(clients, ws)
  )
    return false;

  ws.data.isAlive = true;
  if (ws.data.pongTimeout) clearTimeout(ws.data.pongTimeout);
  ws.data.pongTimeout = undefined;
  return true;
};
