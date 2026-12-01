export interface WebSocketMessagePong {
  type: "pong";
  fromPeerId: string;
}

export interface WebSocketMessageChallengeRequest {
  type: "authChallenge";
  challenge: string;
  protocolVersion: number;
}

export interface WebSocketMessageChallengeResponse {
  type: "challenge";
  publicKey: string;
  challenge: string;
  signature: string;
  protocolVersion: number;
}

export interface WebSocketMessageSuccessfulChallenge {
  type: "challenge";
  challengeId: string;
  peerId: string;
  protocolVersion: number;
}

export interface WebSocketMessageRoomIdRequest {
  type: "room";
  fromPeerId: string;
  roomLocator: string;
  roomRequestId: string;
  protocolVersion: number;
}

export interface WebSocketMessageRoomIdResponse {
  type: "roomId";
  roomId: string;
  roomLocator: string;
  roomRequestId: string;
  protocolVersion: number;
}

export interface WebSocketMessageLeaveRoomRequest {
  type: "leaveRoom";
  fromPeerId: string;
  roomLocator: string;
  roomLeaveId: string;
  protocolVersion: number;
}

export interface WebSocketMessageRoomLeftResponse {
  type: "roomLeft";
  roomLocator: string;
  roomLeaveId: string;
  protocolVersion: number;
}

export interface WebSocketMessageDescriptionSend {
  type: "description";
  description: unknown;
  fromPeerId: string;
  fromPeerPublicKey: string;
  toPeerId: string;
  roomId: string;
  protocolVersion: number;
}

export interface WebSocketMessageDescriptionReceive {
  type: "description";
  description: unknown;
  fromPeerId: string;
  fromPeerPublicKey: string;
  roomId: string;
  protocolVersion: number;
}

export interface WebSocketMessageCandidateSend {
  type: "candidate";
  candidate: unknown;
  fromPeerId: string;
  toPeerId: string;
  roomId: string;
  protocolVersion: number;
}

export interface WebSocketMessageCandidateReceive {
  type: "candidate";
  candidate: unknown;
  fromPeerId: string;
  roomId: string;
  protocolVersion: number;
}

export interface WebSocketMessagePeersRequest {
  type: "peers";
  fromPeerId: string;
  roomId: string;
  protocolVersion: number;
  rosterRequestId?: string;
  targetPeerIds?: string[];
}

export interface RoomPeer {
  id: string;
  publicKey: string;
  /**
   * The introduced peer's per-socket generation (see SocketAuthState).
   *
   * Optional and additive: a 0.14.7 client ignores unknown fields, and a
   * client talking to a pre-generation server sees `undefined` and behaves
   * exactly as before. It is what lets a peer tell "the same identity, same
   * socket" from "the same identity, a new socket that replaced the one my
   * transport is bound to" (C1).
   *
   * `undefined` is the ONLY "no information" value -- never an empty
   * string. `SocketAuthState.socketGeneration` is `""` before a socket
   * proves ownership of its key and `""` again right after a fresh
   * challenge, so every site that builds a `RoomPeer` routes it through
   * `wireSocketGeneration()` (socketAuth.ts), which turns `""` into
   * `undefined` before it can reach `JSON.stringify` and the wire. See
   * `WebSocketMessagePeerConnectionResponse.fromPeerSocketGeneration`'s doc
   * comment for why this matters: a naive `seen !== incoming` client would
   * otherwise retire a healthy edge on an observed `""` (the exact C1/C4
   * class of bug this field exists to fix).
   */
  socketGeneration?: string;
}

export interface WebSocketMessagePeersResponse {
  type: "peers";
  roomId: string;
  peers: RoomPeer[];
  rosterKind?: "snapshot" | "delta";
  rosterRequestId?: string;
  protocolVersion: number;
}

export interface WebSocketMessageConnectionRequest {
  type: "peerConnection";
  roomId: string;
  /**
   * The requester, with the generation of the socket that asked. A member
   * that was told this identity left or went offline compares it with the
   * generation that `peerLeft` named, so a departure frame that arrives after
   * the identity's return is recognised as stale.
   */
  peer: RoomPeer;
  protocolVersion: number;
}

/** Why `peerLeft` was sent. */
export type PeerDepartureReason = "left" | "offline";

/**
 * Sent to every online member of a room when another member leaves it
 * ("left": it sent `leaveRoom`) or when that member's last socket closes
 * ("offline": one frame per room the identity is in). The server cannot
 * authenticate this to the members' WebRTC edges and the SDK treats it as a
 * hint: it never closes a connected edge on its word.
 */
export interface WebSocketMessagePeerLeft {
  type: "peerLeft";
  roomId: string;
  peerId: string;
  reason: PeerDepartureReason;
  /**
   * The generation of the socket that left or closed. A member uses it to
   * order this frame against the identity's return: a return on a new socket
   * reaches members in frames that name the new generation, so a departure
   * naming another one is about an earlier session. A leave and a rejoin on
   * the same socket are ordered by that socket's message queue instead.
   */
  socketGeneration: string;
  protocolVersion: number;
}

export interface WebSocketMessageConnectionResponse {
  type: "peerConnection";
  roomId: string;
  fromPeerId: string;
  toPeerId: string;
  protocolVersion: number;
}

export interface WebSocketMessagePeerConnectionRequest {
  type: "connection";
  roomId: string;
  fromPeerId: string;
  toPeerId: string;
  labels: string[];
  protocolVersion: number;
}

export interface WebSocketMessagePeerConnectionResponse {
  type: "connection";
  roomId: string;
  fromPeerId: string;
  /**
   * The dialling peer's per-socket generation; optional and additive.
   *
   * `undefined` is the ONLY "no information" value -- never an empty
   * string. `SocketAuthState.socketGeneration` is `""` before a socket
   * proves ownership of its key and `""` again right after a fresh
   * challenge, so the server always routes this field through
   * `wireSocketGeneration()` (socketAuth.ts), which turns `""` into
   * `undefined` before it can reach `JSON.stringify` and the wire. See
   * `RoomPeer.socketGeneration`'s doc comment for why this matters: a naive
   * `seen !== incoming` client would otherwise retire a healthy edge on an
   * observed `""` (the exact C1/C4 class of bug this field exists to fix).
   */
  fromPeerSocketGeneration?: string;
  labels: string[];
  protocolVersion: number;
}

export interface WebSocketMessageError {
  type: "error";
  fromAction:
    | "ping"
    | "sendCandidate"
    | "receiveCandidate"
    | "sendDescription"
    | "receiveDescription"
    | "requestRoomId"
    | "leaveRoom"
    | "requestPeerId"
    | "requestPeers"
    | "sendChallengeResponse";
  error:
    | Error
    | {
        message: string;
        [key: string]: unknown;
      };
}
