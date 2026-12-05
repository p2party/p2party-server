import { readSigningIdentityId } from "../../vendor/p2party-contact-verifier/contact-verifier.mjs";
import {
  ed25519Only,
  type SignalingIdentityPolicy,
} from "../utils/signalingIdentity";
import { requireSignalingHost } from "../utils/loginProof";
import {
  signingProofFits,
  verifySignalingProof,
} from "../utils/signalingProof";
import { VerifierBusyError } from "../ledger/v2/verifierPool";
import {
  RelayRefusal,
  relayUnavailable,
  type RelayGrants,
  type RelayPrincipal,
} from "./grants";
import type { GrantSource } from "./sourceGrants";

type Frame = { fromPeerId: string; protocolVersion: number; requestId: string };
export type RelayRequest = Frame &
  (
    | { type: "relay-challenge" }
    | { type: "relay-return"; username: string; credential: string }
    | {
        type: "relay-grant";
        challenge: string;
        nonce: string;
        signature: string;
      }
  );

export function relayProof(
  host: string,
  generation: string,
  request: Extract<RelayRequest, { type: "relay-grant" }>,
) {
  return new TextEncoder().encode(
    [
      "p2party/signaling/relay-grant/v1",
      requireSignalingHost(host),
      generation,
      request.fromPeerId,
      request.requestId,
      request.challenge,
      request.nonce,
    ].join("\0"),
  );
}

export async function signalingRelayGrant(
  grants: RelayGrants | undefined,
  request: RelayRequest,
  host: string,
  generation: string,
  key: string,
  current: () => boolean | Promise<boolean>,
  source: GrantSource,
  policy: SignalingIdentityPolicy = ed25519Only,
  /**
   * Whom the grant is counted against: the signing key's account by default;
   * a door session's socket account in protocol 8
   * (door/handleDoorMessage.ts). The grant is signed with `key` either way.
   */
  principal: RelayPrincipal = { kind: "account", id: key },
) {
  try {
    if (!grants) throw relayUnavailable();
    if (request.type === "relay-return")
      return await grants.returnGrant(request.username, request.credential);
    if (request.type === "relay-challenge")
      return await grants.challenge(principal, source);
    return await grants.redeem(principal, request, source, async () => {
      const identity = readSigningIdentityId(key);
      if (
        !(await current()) ||
        !identity ||
        !policy.suites.has(identity.credential?.suite ?? "Ed25519") ||
        !signingProofFits(identity, key, request.signature)
      )
        return false;
      const verified = await verifySignalingProof(
        identity,
        request.signature,
        relayProof(host, generation, request),
        policy,
      );
      return verified && (await current());
    });
  } catch (e) {
    if (e instanceof VerifierBusyError) e = relayUnavailable();
    if (e instanceof RelayRefusal)
      return { code: e.code, retryAfterSeconds: e.retryAfterSeconds };
    throw e;
  }
}
