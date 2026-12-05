/**
 * The frames of login, heartbeat and errors. Door mode's own frames are in
 * src/door/protocol.ts.
 */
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

export interface WebSocketMessageError {
  type: "error";
  fromAction: "requestPeerId" | "sendChallengeResponse";
  error:
    | Error
    | {
        message: string;
        [key: string]: unknown;
      };
}
