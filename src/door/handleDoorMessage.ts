import { randomBytes } from "node:crypto";

import { signalingRelayGrant, type RelayRequest } from "../relay/signaling";
import type { RelayGrants, RelayPrincipal } from "../relay/grants";
import type { SignalingIdentityPolicy } from "../utils/signalingIdentity";
import handleChallenge from "../utils/handleChallenge";
import handleInterval from "../utils/handleInterval";
import { isHexadecimal, isUUID } from "../utils/formats";
import { hasExactKeys, isRecord } from "../utils/frameShape";
import { isExactPongMessage } from "../utils/handlePong";
import { describeError } from "../utils/logError";
import { createIntervalReport, reportRefusedFrame } from "../utils/logCounters";
import { requireSignalingHost } from "../utils/loginProof";
import { MALFORMED_PROTOCOL_CLOSE_CODE } from "../utils/socketAuth";
import { BUILD_MISMATCH_CLOSE_CODE } from "../utils/signalingProtocol";
import { verifyEd25519 } from "../utils/signalingProof";
import { sendBounded } from "../utils/socketSend";

import type {
  P2PartyWSClient,
  P2PartyWSEvents,
  P2PartyWSMsg,
} from "../wsServer";
import type { KnockSource } from "./knockLimits";
import {
  decodeFixed,
  DOOR_PROTOCOL_VERSION,
  doorOpenProof,
  frameDataBytes,
  isDoorAcceptFrame,
  isDoorCloseFrame,
  isDoorDataFrame,
  isDoorEndFrame,
  isDoorKnockFrame,
  isDoorOpenFrame,
  MAX_DOOR_MESSAGE_CHARS,
} from "./protocol";
import type { DoorRegistry, DoorSocket } from "./registry";
import { doorRegistry } from "./service";

/** A protocol-8 socket's own state (P2PartyWSData.door). */
export interface DoorSocketState {
  /** Its source, as admission.ts keys it, for the knock limits. */
  source: KnockSource;
  /** Its handle in the registry, once it has logged in. */
  end?: DoorSocket;
  /**
   * Drawn at login, kept only here: the account its door relay grants are
   * recorded under (doorRelayPrincipal).
   */
  grantAccount?: string;
  /**
   * The relay grants issued over this socket and not yet returned, by
   * username: revoked when the socket closes (doorSocketClosed).
   */
  grants?: Set<string>;
  /** The socket closed: a grant issued after that is revoked at once. */
  closed?: true;
}

const DOOR_VERSION_MISMATCH_REASON = `Unsupported signaling protocol version; this server speaks version ${String(DOOR_PROTOCOL_VERSION)} on this socket`;

/**
 * The relay-grant principal of a door session's socket (security review of
 * 5 December, findings 4 and 12). Its account is a random value drawn when
 * the socket logged in and kept only in this worker's memory, so the grant
 * rows, which are in a logged table, hold SHA-512 of a random value: nothing
 * derived from a door, a locator, a tag or an address, and nothing the
 * database maps to one. What bounds a door session's grants is its source's
 * budget, kept in this worker's memory (relay/sourceGrants.ts): a new login
 * draws a new account, but not a new budget.
 */
const doorRelayPrincipal = (grantAccount: string): RelayPrincipal => ({
  kind: "account",
  id: `door:${grantAccount}`,
});

class MalformedDoorMessage extends Error {}
class UnsupportedDoorVersion extends Error {}

/** A logged-in protocol-8 socket: the only one that may send door frames. */
export const isVerifiedDoorSocket = (ws: P2PartyWSClient): boolean =>
  ws.readyState === 1 &&
  ws.data.isVerified &&
  !ws.data.isAuthenticating &&
  ws.data.becameCurrent === true &&
  ws.data.door?.end !== undefined;

/** The registry's handle for a socket. */
const doorSocketOf = (
  ws: P2PartyWSClient,
  state: DoorSocketState,
): DoorSocket => ({
  id: ws.data.socketGeneration,
  source: state.source,
  deliver: (frame) => {
    sendBounded(ws, JSON.stringify(frame));
  },
  joined: (tag) => ws.data.admission?.joinedRoom(tag),
  left: (tag) => ws.data.admission?.leftRoom(tag),
});

/** Relay grants a closed door socket left that could not be revoked. */
const reportUnrevokedGrant = createIntervalReport(
  "door relay grants not revoked at their socket's close",
);

/** End now the relay grant `username` that `state`'s socket holds. */
const revokeGrant = (
  grants: RelayGrants | undefined,
  state: DoorSocketState,
  username: string,
): void => {
  state.grants?.delete(username);
  if (!grants) return;
  void grants.revoke(username).catch((error: unknown) => {
    // Its allocations end at the grant's expiry instead.
    reportUnrevokedGrant(describeError(error));
  });
};

/**
 * A protocol-8 socket closed (wsServer.ts): its doors keep their keys for
 * the grace, its knocks end, its admission ends (registry.ts), and the relay
 * grants issued over it are revoked (security review of 6 December, H1): a
 * grant is the socket's, and lives no longer than it.
 */
export const doorSocketClosed = (
  ws: P2PartyWSClient,
  grants?: RelayGrants,
  registry: DoorRegistry = doorRegistry,
): void => {
  const state = ws.data.door;
  if (!state) return;
  state.closed = true;
  for (const username of [...(state.grants ?? [])])
    revokeGrant(grants, state, username);
  if (state.end) registry.socketClosed(state.end);
};

/**
 * Log in a protocol-8 socket: the same challenge and proof as protocol 7,
 * answered with `protocolVersion: 8`. Nothing is written to PostgreSQL: the
 * identity is this socket's key, and its id the same derived UUID, kept in
 * memory while the socket is open. One key may have several such sockets
 * (MAX_CONNECTIONS_PER_IDENTITY); none replaces another.
 */
const login = async (
  ws: P2PartyWSClient,
  state: DoorSocketState,
  msg: Record<string, unknown>,
  events: P2PartyWSEvents,
  signalingHost: string | undefined,
  identityPolicy: SignalingIdentityPolicy | undefined,
): Promise<void> => {
  if (
    !hasExactKeys(msg, [
      "type",
      "publicKey",
      "challenge",
      "signature",
      "protocolVersion",
    ]) ||
    typeof msg.publicKey !== "string" ||
    typeof msg.challenge !== "string" ||
    typeof msg.signature !== "string" ||
    !isHexadecimal(msg.challenge) ||
    msg.challenge.length !== 64
  )
    throw new MalformedDoorMessage("Malformed protocol-8 challenge response");
  const authenticated = await handleChallenge(
    msg.publicKey,
    ws,
    msg.challenge,
    msg.signature,
    { signalingHost, identityPolicy, protocolVersion: DOOR_PROTOCOL_VERSION },
  );
  if (!authenticated || ws.readyState !== 1) return;
  if (ws.data.admission && !ws.data.admission.authenticate(msg.publicKey)) {
    ws.data.isVerified = false;
    ws.close(1013, "Identity admission limit reached");
    return;
  }
  state.end = doorSocketOf(ws, state);
  state.grantAccount = randomBytes(32).toString("hex");
  sendBounded(ws, JSON.stringify(authenticated));
  if (ws.data.authenticationTimeout)
    clearTimeout(ws.data.authenticationTimeout);
  ws.data.pingInterval = handleInterval(ws);
  ws.data.admission?.current();
  ws.data.becameCurrent = true;
  events.open(ws);
};

const relay = async (
  ws: P2PartyWSClient,
  state: DoorSocketState,
  msg: RelayRequest,
  signalingHost: string,
  identityPolicy: SignalingIdentityPolicy | undefined,
  grants: RelayGrants | undefined,
  registry: DoorRegistry,
): Promise<void> => {
  const keys = ["type", "protocolVersion", "fromPeerId", "requestId"];
  if (msg.type === "relay-grant") keys.push("challenge", "nonce", "signature");
  if (msg.type === "relay-return") keys.push("username", "credential");
  if (
    !hasExactKeys(msg, keys) ||
    msg.fromPeerId !== ws.data.peerId ||
    typeof msg.requestId !== "string" ||
    !isUUID(msg.requestId, 4)
  )
    throw new MalformedDoorMessage("Malformed relay request");
  // Only a socket that holds a door with an accepted knock still open, one a
  // door's holder accepted in a knock still open, or one a door admitted,
  // for as long as it stays open, may draw on a door session's grants
  // (registry.relayRole), asked again before a grant is issued: a pending,
  // refused or abandoned arrival, and a holder nobody is entering, get
  // nothing. They are counted per source and per /24 or /48, whatever the
  // socket, login or signing key (relay/sourceGrants.ts), and recorded under
  // the socket's own account (doorRelayPrincipal). A grant is the socket's:
  // revoked when it closes (doorSocketClosed). Anyone may return a grant it
  // holds.
  const end = state.end!;
  const eligible = async () => (await registry.relayRole(end)) !== undefined;
  const ask = () =>
    signalingRelayGrant(
      grants,
      msg,
      signalingHost,
      ws.data.socketGeneration,
      ws.data.publicKey,
      async () => isVerifiedDoorSocket(ws) && (await eligible()),
      end.source,
      identityPolicy,
      doorRelayPrincipal(state.grantAccount!),
    );
  let result: Awaited<ReturnType<typeof ask>> | { code: "invalid_account" };
  if (msg.type === "relay-return") {
    result = await ask();
    if ("returned" in result) state.grants?.delete(msg.username);
  } else if (!(await eligible())) result = { code: "invalid_account" as const };
  else {
    result = await ask();
    if ("username" in result) {
      (state.grants ??= new Set()).add(result.username);
      // Closed while the grant was issued: it ends at once.
      if (state.closed) revokeGrant(grants, state, result.username);
    }
  }
  sendBounded(
    ws,
    JSON.stringify({
      type: msg.type,
      protocolVersion: DOOR_PROTOCOL_VERSION,
      requestId: msg.requestId,
      result,
    }),
  );
};

/**
 * Handle one frame of a protocol-8 socket (wsServer.ts routes a socket opened
 * on `/ws?protocol=8` here). The close-code contract is protocol 7's: 1003
 * for a frame of another version or the wrong shape, a bare close for any
 * other refusal, so the client retries.
 */
const handleDoorMessage = async (
  ws: P2PartyWSClient,
  message: P2PartyWSMsg,
  events: P2PartyWSEvents,
  signalingHost = process.env.SIGNALING_HOST,
  identityPolicy?: SignalingIdentityPolicy,
  grants?: RelayGrants,
  registry: DoorRegistry = doorRegistry,
): Promise<void> => {
  const state = ws.data.door!;
  try {
    const serialized = message.toString();
    if (serialized.length > MAX_DOOR_MESSAGE_CHARS)
      throw new Error("Signaling message exceeds the protocol-8 limit");
    const msg: unknown = JSON.parse(serialized);
    if (!isRecord(msg))
      throw new Error("Signaling message is not a JSON object");
    if (
      (msg.type !== "pong" || "protocolVersion" in msg) &&
      msg.protocolVersion !== DOOR_PROTOCOL_VERSION
    )
      throw new UnsupportedDoorVersion(
        "Unsupported signaling protocol version",
      );
    if (msg.type !== "challenge" && !isVerifiedDoorSocket(ws))
      throw new Error("WebSocket identity is not freshly authenticated");

    switch (msg.type) {
      case "challenge":
        await login(ws, state, msg, events, signalingHost, identityPolicy);
        return;
      case "pong":
        if (!isExactPongMessage(msg) || msg.fromPeerId !== ws.data.peerId)
          throw new MalformedDoorMessage("Malformed protocol-8 pong");
        ws.data.isAlive = true;
        clearTimeout(ws.data.pongTimeout);
        ws.data.pongTimeout = undefined;
        return;
      case "relay-challenge":
      case "relay-grant":
      case "relay-return":
        await relay(
          ws,
          state,
          msg as unknown as RelayRequest,
          requireSignalingHost(signalingHost),
          identityPolicy,
          grants,
          registry,
        );
        return;
      case "doorOpen": {
        if (!isDoorOpenFrame(msg))
          throw new MalformedDoorMessage("Malformed protocol-8 doorOpen");
        const proof = doorOpenProof(
          requireSignalingHost(signalingHost),
          ws.data.socketGeneration,
          msg.locator,
          msg.requestId,
        );
        // libsodium's crypto_sign_verify_detached on the process's cached
        // instance (signalingProof.ts), as for the login proof, not Bun's
        // native Ed25519: on 5 December 2026 Bun's accepted a forged
        // signature under a small-order key that libsodium rejects. The
        // door proof guards who may hold a door, so it keeps the verifier
        // that refuses small-order keys and R and a non-canonical S
        // (tests/door/doorMode.throwaway.test.ts, "small-order").
        const verified = await verifyEd25519(
          proof,
          new Uint8Array(decodeFixed(msg.proof, 64)!),
          new Uint8Array(decodeFixed(msg.doorKey, 32)!),
        );
        // Possession of the door key is proven for this socket's login and
        // this request; a socket that is no longer current proves nothing.
        if (!isVerifiedDoorSocket(ws)) return;
        const outcome = verified
          ? await registry.open(
              state.end!,
              msg.locator,
              msg.doorKey,
              msg.replace === true,
            )
          : ({ kind: "refused", reason: "proof" } as const);
        if (outcome.kind === "closed") return;
        sendBounded(
          ws,
          JSON.stringify(
            outcome.kind === "opened"
              ? {
                  type: "doorOpened",
                  protocolVersion: DOOR_PROTOCOL_VERSION,
                  requestId: msg.requestId,
                  locator: msg.locator,
                }
              : outcome.kind === "held"
                ? {
                    type: "doorHeld",
                    protocolVersion: DOOR_PROTOCOL_VERSION,
                    requestId: msg.requestId,
                    locator: msg.locator,
                    doorKey: outcome.doorKey,
                  }
                : {
                    type: "doorRefused",
                    protocolVersion: DOOR_PROTOCOL_VERSION,
                    requestId: msg.requestId,
                    locator: msg.locator,
                    reason: outcome.reason,
                  },
          ),
        );
        return;
      }
      case "doorClose":
        if (!isDoorCloseFrame(msg))
          throw new MalformedDoorMessage("Malformed protocol-8 doorClose");
        await registry.close(state.end!, msg.locator);
        sendBounded(
          ws,
          JSON.stringify({
            type: "doorClosed",
            protocolVersion: DOOR_PROTOCOL_VERSION,
            requestId: msg.requestId,
            locator: msg.locator,
          }),
        );
        return;
      case "doorKnock":
        if (!isDoorKnockFrame(msg))
          throw new MalformedDoorMessage("Malformed protocol-8 doorKnock");
        // A knock earns nothing by itself: relay eligibility comes only from
        // the holder's acceptance (registry.relayRole).
        await registry.knock(state.end!, msg.knockId, msg.locator);
        return;
      case "doorAccept":
        if (!isDoorAcceptFrame(msg))
          throw new MalformedDoorMessage("Malformed protocol-8 doorAccept");
        await registry.accept(state.end!, msg.knockId);
        return;
      case "doorFrame":
        if (!isDoorDataFrame(msg))
          throw new MalformedDoorMessage("Malformed protocol-8 doorFrame");
        registry.frame(
          state.end!,
          msg.knockId,
          msg.seq,
          msg.data,
          frameDataBytes(msg.data),
        );
        return;
      case "doorEnd":
        if (!isDoorEndFrame(msg))
          throw new MalformedDoorMessage("Malformed protocol-8 doorEnd");
        await registry.end(state.end!, msg.knockId, msg.reason);
        return;
      default:
        throw new MalformedDoorMessage("Unknown protocol-8 frame");
    }
  } catch (error) {
    // Counted with a fixed reason, never with frame contents: no locator
    // reaches a log.
    reportRefusedFrame(describeError(error));
    if (error instanceof UnsupportedDoorVersion)
      ws.close(BUILD_MISMATCH_CLOSE_CODE, DOOR_VERSION_MISMATCH_REASON);
    else if (error instanceof MalformedDoorMessage)
      ws.close(MALFORMED_PROTOCOL_CLOSE_CODE, error.message);
    else ws.close();
  }
};

export default handleDoorMessage;
