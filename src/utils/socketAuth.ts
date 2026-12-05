import crypto from "node:crypto";

import {
  BUILD_MISMATCH_CLOSE_CODE,
  SIGNALING_PROTOCOL_VERSION,
} from "./signalingProtocol";

export interface SocketAuthState {
  peerId: string;
  publicKey: string;
  challengeNonce: string;
  challengeId: string;
  /**
   * Identifies THIS socket for the whole of its authenticated life: the
   * challenge id of its login, which a door's open proof binds
   * (door/protocol.ts, doorOpenProof) and the door tables name as its
   * session. Empty until this socket proves ownership of its key.
   */
  socketGeneration: string;
  isVerified: boolean;
  isAuthenticating: boolean;
}

/**
 * Close code for a server-chosen refusal the client must never retry: a
 * challenge, signature or key refusal.
 *
 * The SDK's reconnect ladder retries every close except 1003/1008/1010
 * chosen BY THE SERVER; a bare ws.close() reaches it as 1000 ("normal
 * closure"), not 1005 ("no status received") as this comment used to claim --
 * measured (20/20 runs) against a real Bun WebSocket server, Bun 1.3.14. That
 * is Bun's behaviour, not a protocol guarantee: a different WebSocket
 * implementation may still send 1005 for the same bare close(). Either way
 * 1000 and 1005 both sit outside the permanent set, so the SDK deliberately
 * keeps retrying it and the reconnect fix is not undone. The SDK also closes
 * its own ingress backlog with 1008 locally, so this code must mean only
 * "the server refused you" -- never anything else -- everywhere the server
 * sends it.
 */
export const PERMANENT_CLOSE_CODE = 1008;

/**
 * Close code for a refusal caused by load or a budget: the contract's
 * "overloaded", after which the client backs off and retries. Never a bare
 * close and never a permanent code.
 */
export const OVERLOADED_CLOSE_CODE = 1013;

/**
 * Close code for a message that is well-formed JSON, declares a protocol
 * version the server matches, but violates the exact protocol-8 wire shape
 * for its `type` -- an extra/missing field, a wrong field type, or a value
 * outside the bounds a guard of door/protocol.ts checks. Retrying changes nothing: the same bytes fail the same
 * validator forever, so this is the SDK's 1003 ("unsupported data") case --
 * a build mismatch, not PERMANENT_CLOSE_CODE's "you were refused" case. A frame that declares another protocol version, or none,
 * is the other build mismatch: it closes with this same code and the reason
 * PROTOCOL_VERSION_MISMATCH_REASON (signalingProtocol.ts). The server speaks one
 * version with no fallback, so the same build is refused on every socket.
 *
 * This must never be applied to a throw a healthy client can hit from a
 * transient or server-side cause: a socket sending a post-auth frame before
 * its login completed, an oversized frame, or a fault surfaced as an
 * exception.
 * Those keep closing with no code so the SDK's reconnect ladder keeps
 * retrying.
 */
export const MALFORMED_PROTOCOL_CLOSE_CODE = BUILD_MISMATCH_CLOSE_CODE;

const isUuid = (value: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );

export const createFreshSocketChallenge = (
  state: SocketAuthState,
  nonce = crypto.randomBytes(32).toString("hex"),
  challengeId: string = crypto.randomUUID(),
  protocolVersion: number = SIGNALING_PROTOCOL_VERSION,
) => {
  if (!isUuid(challengeId))
    throw new Error("WebSocket peer or challenge id is malformed");
  if (!/^[0-9a-f]{64}$/.test(nonce))
    throw new Error("WebSocket challenge nonce is malformed");

  state.peerId = "";
  state.publicKey = "";
  state.challengeNonce = nonce;
  state.challengeId = challengeId;
  // An unproven socket has no generation: the value only becomes meaningful,
  // and only reaches the wire, once this socket has answered the challenge.
  state.socketGeneration = "";
  state.isVerified = false;
  state.isAuthenticating = false;

  return {
    type: "authChallenge" as const,
    challenge: nonce,
    protocolVersion,
  };
};

export const isSocketChallengeBound = (
  state: SocketAuthState,
  challenge: string,
): boolean =>
  !state.isVerified &&
  !state.isAuthenticating &&
  state.challengeNonce.length === 64 &&
  state.challengeNonce === challenge &&
  state.challengeId.length > 0;

export const consumeSocketChallenge = (state: SocketAuthState): string => {
  const challengeId = state.challengeId;
  state.challengeNonce = "";
  state.challengeId = "";
  // Kept as this socket's generation: it is a fresh UUIDv4 per socket and the
  // only value in this state that is already unique per connection.
  state.socketGeneration = challengeId;
  state.isAuthenticating = false;
  state.isVerified = true;
  return challengeId;
};
