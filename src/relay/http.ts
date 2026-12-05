import { readSigningIdentityId } from "../../vendor/p2party-contact-verifier/contact-verifier.mjs";
import { validBearer } from "../rendezvous/bearer";
import { readRequestBody } from "../utils/readRequestBody";
import {
  signingProofFits,
  verifySignalingProof,
} from "../utils/signalingProof";
import {
  ed25519Only,
  type SignalingIdentityPolicy,
} from "../utils/signalingIdentity";
import {
  relayGrantPath,
  RelayRefusal,
  relayUnavailable,
  type RelayGrants,
} from "./grants";
import type { GrantSource } from "./sourceGrants";

export const maxAccountRelayBody = 96 * 1024;
const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-expose-headers": "retry-after",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

export function accountRelayProof(
  origin: string,
  account: string,
  challenge: string,
  nonce: string,
) {
  return new TextEncoder().encode(
    ["p2party/relay/account-grant/v1", origin, account, challenge, nonce].join(
      "\0",
    ),
  );
}

/**
 * The HTTPS grant path. `source` is the client's network source, read by
 * the caller from the connection, or from X-Real-IP when the connection
 * comes from a trusted proxy (admission.ts, requestSources): every grant
 * counts against it (sourceGrants.ts).
 */
export async function relayGrantResponse(
  request: Request,
  grants: RelayGrants | null | undefined,
  seat: boolean,
  source: GrantSource,
  origin?: string,
  policy: SignalingIdentityPolicy = ed25519Only,
) {
  const json = (body: unknown, status = 200, wait?: number) =>
    Response.json(body, {
      status,
      headers: wait ? { ...cors, "retry-after": String(wait) } : cors,
    });
  if (grants === undefined) return json({ error: "Unknown endpoint." }, 404);
  if (request.method === "OPTIONS")
    return new Response(null, { status: 204, headers: cors });
  if (request.method !== "POST") return json({ error: "Expected POST." }, 405);
  try {
    if (!grants) throw relayUnavailable();
    let body;
    try {
      const bytes = await readRequestBody(
        request,
        origin ? maxAccountRelayBody : 2300,
        4000,
        () => Error("Relay request timed out"),
      );
      body = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
    } catch {
      return json({ error: "Invalid relay request." }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
      return json({ error: "Invalid relay request." }, 400);
    const fields = Object.keys(body).sort().join();
    const raw = request.headers
      .get("authorization")
      ?.match(/^Bearer (\S+)$/)?.[1];
    if (fields === "returnUsername")
      return json(await grants.returnGrant(body.returnUsername, raw));
    if (
      origin &&
      (fields === "account" || fields === "account,challenge,nonce,signature")
    ) {
      const identity = readSigningIdentityId(body.account);
      if (
        !identity ||
        !policy.suites.has(identity.credential?.suite ?? "Ed25519")
      )
        throw new RelayRefusal(401, "invalid_account");
      const principal = { kind: "account" as const, id: body.account };
      if (fields === "account")
        return json(await grants.challenge(principal, source));
      const grant = await grants.redeem(principal, body, source, async () => {
        if (!signingProofFits(identity, body.account, body.signature))
          return false;
        return verifySignalingProof(
          identity,
          body.signature,
          accountRelayProof(origin, body.account, body.challenge, body.nonce),
          policy,
        );
      });
      return json(grant);
    }
    if (!seat || !raw || !validBearer(raw))
      throw new RelayRefusal(401, "invalid_seat");
    const principal = { kind: "seat" as const, id: raw };
    if (fields === "") return json(await grants.challenge(principal, source));
    if (fields === "challenge,nonce")
      return json(await grants.redeem(principal, body, source));
    return json({ error: "Invalid relay request." }, 400);
  } catch (error) {
    const failure = error instanceof RelayRefusal ? error : relayUnavailable();
    return json(
      { code: failure.code, retryAfterSeconds: failure.retryAfterSeconds },
      failure.status,
      failure.retryAfterSeconds,
    );
  }
}
export type PublicRelay = {
  accepts: (url: URL) => boolean;
  fetch: (req: Request, source: GrantSource) => Promise<Response>;
};
export function publicRelay(
  origin: string,
  grants: RelayGrants | null,
  seat: boolean,
  policy: SignalingIdentityPolicy,
  localSeatOrigin?: string,
): PublicRelay {
  const authorities = new Map([[new URL(origin).host, { origin, seat }]]);
  if (localSeatOrigin)
    authorities.set(new URL(localSeatOrigin).host, {
      origin: localSeatOrigin,
      seat: true,
    });
  const authority = (url: URL) =>
    url.pathname === relayGrantPath && !url.search
      ? authorities.get(url.host)
      : undefined;
  return {
    accepts: (url) => !!authority(url),
    fetch: async (req, source) => {
      const issuer = authority(new URL(req.url));
      if (!issuer) return new Response(null, { status: 404 });
      return relayGrantResponse(
        req,
        grants,
        issuer.seat,
        source,
        issuer.origin,
        policy,
      );
    },
  };
}
