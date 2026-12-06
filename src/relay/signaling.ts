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
import { RelayRefusal, relayUnavailable, type RelayGrants } from "./grants";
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

/**
 * Whether a signaling socket signed this relay-grant frame with its login
 * key `key`, over this server's host and the socket's generation
 * (relayProof). Checked before any grant is issued for the frame, on the
 * protocol-7 path below and on a door socket's (door/relayIssuer.ts).
 */
export async function relayRequestSigned(
  request: Extract<RelayRequest, { type: "relay-grant" }>,
  host: string,
  generation: string,
  key: string,
  policy: SignalingIdentityPolicy = ed25519Only,
): Promise<boolean> {
  const identity = readSigningIdentityId(key);
  if (
    !identity ||
    !policy.suites.has(identity.credential?.suite ?? "Ed25519") ||
    !signingProofFits(identity, key, request.signature)
  )
    return false;
  return verifySignalingProof(
    identity,
    request.signature,
    relayProof(host, generation, request),
    policy,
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
) {
  const principal = { kind: "account" as const, id: key };
  try {
    if (!grants) throw relayUnavailable();
    if (request.type === "relay-return")
      return await grants.returnGrant(request.username, request.credential);
    if (request.type === "relay-challenge")
      return await grants.challenge(principal, source);
    return await grants.redeem(
      principal,
      request,
      source,
      async () =>
        (await current()) &&
        (await relayRequestSigned(request, host, generation, key, policy)) &&
        (await current()),
    );
  } catch (e) {
    if (e instanceof VerifierBusyError) e = relayUnavailable();
    if (e instanceof RelayRefusal)
      return { code: e.code, retryAfterSeconds: e.retryAfterSeconds };
    throw e;
  }
}
