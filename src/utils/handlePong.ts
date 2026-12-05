import { isUUID } from "./formats";
import { hasExactKeys, isRecord } from "./frameShape";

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
 * A heartbeat bypasses the socket's message queue once the socket has logged
 * in and the pong names its own peer id; anything else is queued and handled
 * as a frame.
 */
export const consumeProofOwnerPong = (
  ws: P2PartyWSClient,
  message: P2PartyWSMsg,
): boolean => {
  const pong = parseExactPong(message);
  if (
    !pong ||
    pong.fromPeerId !== ws.data.peerId ||
    ws.readyState !== 1 ||
    !ws.data.isVerified ||
    ws.data.becameCurrent !== true
  )
    return false;

  ws.data.isAlive = true;
  if (ws.data.pongTimeout) clearTimeout(ws.data.pongTimeout);
  ws.data.pongTimeout = undefined;
  return true;
};
