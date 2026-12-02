import { VerifierBusyError } from "../ledger/v2/verifierPool";
import {
  checkContactProof,
  isContactProofHex,
  readSigningIdentityId,
} from "../../vendor/p2party-contact-verifier/contact-verifier.mjs";
import { ed25519Only, type SignalingIdentityPolicy } from "./signalingIdentity";
import { loginProof, requireSignalingHost } from "./loginProof";
import { provisionalPeerId } from "./peerIdentity";
import ondemos from "@ondemos/core";

import {
  consumeSocketChallenge,
  isSocketChallengeBound,
  PERMANENT_CLOSE_CODE,
} from "./socketAuth";
import { SIGNALING_PROTOCOL_VERSION } from "./signalingProtocol";
import { describeError } from "./logError";
import { sendBounded } from "./socketSend";

import type { P2PartyWSClient } from "../wsServer";
import type {
  WebSocketMessageError,
  WebSocketMessageSuccessfulChallenge,
} from "./interfaces";

type VerifySignature = (
  message: Uint8Array,
  signature: Uint8Array,
  publicKey: Uint8Array,
) => Promise<boolean>;

export interface ChallengeVerificationOptions {
  signalingHost?: string;
  identityPolicy?: SignalingIdentityPolicy;
  verifySignature?: VerifySignature;
}

/**
 * Deliver the refusal before closing. A failed cryptographic verdict or a
 * retired suite ends retries. A stale challenge, malformed frame or local
 * verification fault lets the client open another socket.
 */
const rejectAuthentication = (
  ws: P2PartyWSClient,
  message: string,
  permanent: boolean,
): false => {
  sendBounded(
    ws,
    JSON.stringify({
      type: "error",
      fromAction: "sendChallengeResponse",
      error: { message },
    } as WebSocketMessageError),
  );
  if (permanent) ws.close(PERMANENT_CLOSE_CODE, message);
  else ws.close();
  return false;
};

/**
 * Verify possession of the signing key supplied in the first client frame.
 *
 * The nonce and challenge id live only on this WebSocket. Historical database
 * signatures are neither read nor accepted, and successful verification
 * consumes the pending state before the socket can enter the global registry.
 */
const handleChallenge = async (
  publicKey: string,
  ws: P2PartyWSClient,
  challenge: string,
  signature: string,
  options: ChallengeVerificationOptions = {},
): Promise<WebSocketMessageSuccessfulChallenge | false> => {
  if (!isSocketChallengeBound(ws.data, challenge))
    return rejectAuthentication(
      ws,
      "Challenge is not the fresh challenge bound to this WebSocket",
      false,
    );
  const identity = readSigningIdentityId(publicKey);
  const credential = identity?.credential;
  if (
    !identity ||
    !(credential
      ? isContactProofHex(signature) &&
        signature.startsWith(publicKey.slice(0, 2))
      : /^[0-9a-f]{128}$/.test(signature))
  )
    return rejectAuthentication(ws, "Challenge signature is malformed", false);
  const policy = options.identityPolicy ?? ed25519Only;
  if (!policy.suites.has(credential?.suite ?? "Ed25519"))
    return rejectAuthentication(
      ws,
      "This signaling server has disabled that identity signing algorithm",
      true,
    );

  ws.data.isAuthenticating = true;
  try {
    const message = loginProof(
      requireSignalingHost(options.signalingHost ?? process.env.SIGNALING_HOST),
      challenge,
    );
    const proof = Uint8Array.fromHex(signature);
    const verification = credential
      ? await checkContactProof(
          "login",
          proof,
          credential,
          new Uint8Array(await crypto.subtle.digest("SHA-512", message)),
          (suite, signature, digest, publicKey, context) => {
            if (!policy.verifyPostQuantum)
              throw new Error("Native signing verifier unavailable");
            return policy.verifyPostQuantum({
              suite,
              signature,
              message: digest,
              publicKey,
              context,
            });
          },
        )
      : await (options.verifySignature ?? ondemos.verify)(
          message,
          proof,
          Uint8Array.fromHex(publicKey),
        );
    if (!verification)
      return rejectAuthentication(
        ws,
        "Challenge response signature cannot be verified",
        true,
      );

    ws.data.publicKey = publicKey;
    ws.data.peerId = provisionalPeerId(publicKey);
    return {
      type: "challenge",
      peerId: ws.data.peerId,
      challengeId: consumeSocketChallenge(ws.data),
      protocolVersion: SIGNALING_PROTOCOL_VERSION,
    } satisfies WebSocketMessageSuccessfulChallenge;
  } catch (error) {
    ws.data.isAuthenticating = false;
    if (error instanceof VerifierBusyError) {
      ws.close(1013, "Signing verifier busy; retry");
      return false;
    }
    // The library's own text stays in the operator log: it describes the
    // server, not the client's proof.
    console.error("Challenge verification failed", describeError(error));
    return rejectAuthentication(
      ws,
      "Challenge response could not be verified",
      false,
    );
  }
};

export default handleChallenge;
