import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { httpsOrigin } from "../directory";
import {
  relayGrantPath,
  relayUnavailable,
  type RelayGrants,
} from "../relay/grants";
import { accountRelayProof, relayGrantResponse } from "../relay/http";
import { sourceAddress, type GrantSource } from "../relay/sourceGrants";
import { isRecord } from "../utils/frameShape";

/** What the issuer answered: a puzzle, a grant, a return or a refusal. */
export type IssuerReply = Record<string, unknown>;

/** How long a worker waits for the relay host's issuer. */
const ISSUER_TIMEOUT_MS = 5_000;
/** The answer when the issuer cannot be reached: relayUnavailable's. */
export const issuerUnavailable = (): IssuerReply => {
  const refusal = relayUnavailable();
  return { code: refusal.code, retryAfterSeconds: refusal.retryAfterSeconds };
};

/**
 * Where a signaling worker obtains a door session's relay grants: the
 * operator's grant issuer, over the HTTPS account path every visitor uses
 * (relay/http.ts, relayGrantResponse). The worker decides who may ask
 * (handleDoorMessage.ts, relay); the issuer charges the grant to the
 * client's address (relay/sourceGrants.ts) and to the socket's account,
 * and issues and returns it. No new credential is involved: the
 * account is a key the worker draws for the socket (DoorRelayAccount), and
 * the client's address travels in X-Real-IP, which the relay host trusts
 * only from the signaling host (TRUSTED_PROXY_ADDRESSES).
 */
export interface DoorRelayIssuer {
  /** The origin whose grant path the issuer serves, which proofs bind. */
  readonly origin: string;
  /** One grant-path request for a client at `source`. */
  send(
    body: object,
    source: GrantSource,
    credential?: string,
  ): Promise<IssuerReply>;
}

const grantRequest = (
  body: object,
  headers: Record<string, string>,
  credential?: string,
): RequestInit & { headers: Record<string, string> } => ({
  method: "POST",
  headers: {
    "content-type": "application/json",
    ...headers,
    ...(credential ? { authorization: "Bearer " + credential } : {}),
  },
  body: JSON.stringify(body),
});

/**
 * The issuer of this process's relay role, called in process. The account
 * is the worker's own Ed25519 key, whatever suites the operator's clients
 * may log in with.
 */
export const localDoorIssuer = (
  grants: RelayGrants,
  origin: string,
): DoorRelayIssuer => ({
  origin,
  send: async (body, source, credential) => {
    const url = origin + relayGrantPath;
    const response = await relayGrantResponse(
      new Request(url, grantRequest(body, {}, credential)),
      grants,
      false,
      source,
      origin,
    );
    const reply: unknown = await response.json();
    return isRecord(reply) && !("error" in reply) ? reply : issuerUnavailable();
  },
});

/**
 * The relay host's issuer, over the private network: `issuer` is its own
 * address (P2PARTY_RELAY_ISSUER), and the request names `origin`'s host,
 * as the proxy's do, with the client's address in X-Real-IP.
 */
export const remoteDoorIssuer = (
  issuer: string,
  origin: string,
): DoorRelayIssuer => ({
  origin,
  send: async (body, source, credential) => {
    try {
      const url = issuer + relayGrantPath;
      const response = await fetch(url, {
        ...grantRequest(
          body,
          { host: new URL(origin).host, "x-real-ip": sourceAddress(source) },
          credential,
        ),
        redirect: "error",
        signal: AbortSignal.timeout(ISSUER_TIMEOUT_MS),
      });
      const reply: unknown = await response.json();
      return isRecord(reply) && !("error" in reply)
        ? reply
        : issuerUnavailable();
    } catch {
      return issuerUnavailable();
    }
  },
});

/**
 * P2PARTY_RELAY_ISSUER: the relay host's issuer, as `http://host:port`,
 * for signaling workers that do not run the relay role themselves.
 * P2PARTY_RELAY_ISSUER_ORIGIN names the origin whose grant path the relay
 * host serves, which every request names and every proof binds; it
 * defaults to this server's P2PARTY_ORIGIN. A server of another origin,
 * such as a staging server beside the operator's own, sets it to the
 * operator's origin to draw on the operator's relay.
 */
export function doorIssuerConfig(
  env: NodeJS.ProcessEnv,
  runsRelay: boolean,
): { issuer: string; origin: string } | undefined {
  const issuer = env.P2PARTY_RELAY_ISSUER;
  if (issuer === undefined) {
    if (env.P2PARTY_RELAY_ISSUER_ORIGIN !== undefined)
      throw Error(
        "P2PARTY_RELAY_ISSUER_ORIGIN names the origin of P2PARTY_RELAY_ISSUER, which is not set",
      );
    return;
  }
  if (runsRelay)
    throw Error(
      "P2PARTY_RELAY_ISSUER names a separate relay host, and this process runs the relay role",
    );
  const url = URL.canParse(issuer) ? new URL(issuer) : undefined;
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.origin !== issuer
  )
    throw Error(
      "P2PARTY_RELAY_ISSUER must be the relay host's issuer origin, such as http://10.0.0.3:5942",
    );
  const origin = env.P2PARTY_RELAY_ISSUER_ORIGIN ?? env.P2PARTY_ORIGIN;
  if (!httpsOrigin(origin))
    throw Error(
      env.P2PARTY_RELAY_ISSUER_ORIGIN === undefined
        ? "P2PARTY_RELAY_ISSUER needs P2PARTY_ORIGIN, the origin whose grant path the relay host serves"
        : "P2PARTY_RELAY_ISSUER_ORIGIN must be a canonical HTTPS origin, such as https://signaling.p2party.com",
    );
  return { issuer, origin };
}

/**
 * This worker's door issuer: the relay host's when P2PARTY_RELAY_ISSUER is
 * set, this process's relay role otherwise, none without either.
 */
export function openDoorIssuer(
  env: NodeJS.ProcessEnv,
  grants: RelayGrants | undefined,
  signalingHost: string,
): DoorRelayIssuer | undefined {
  const remote = doorIssuerConfig(env, !!grants);
  if (remote) return remoteDoorIssuer(remote.issuer, remote.origin);
  if (grants)
    return localDoorIssuer(
      grants,
      env.P2PARTY_ORIGIN ?? "https://" + signalingHost,
    );
}

/**
 * A door socket's account at the issuer: an Ed25519 key its worker draws
 * when the socket first asks for a grant and keeps in memory only, so the
 * grant rows, in a logged table, hold SHA-512 of a key nothing else knows:
 * no door, locator, tag or address. The account's own budget, four grants
 * an hour, is the socket's; its source's budget is the issuer's to keep.
 */
export class DoorRelayAccount {
  private readonly key: KeyObject;
  readonly id: string;

  constructor() {
    const pair = generateKeyPairSync("ed25519");
    this.key = pair.privateKey;
    this.id = Buffer.from(
      pair.publicKey.export({ format: "jwk" }).x!,
      "base64url",
    ).toString("hex");
  }

  /** A puzzle for this account's next grant. */
  challenge(issuer: DoorRelayIssuer, source: GrantSource) {
    return issuer.send({ account: this.id }, source);
  }

  /** The grant for a solved puzzle, signed for the issuer's origin. */
  redeem(
    issuer: DoorRelayIssuer,
    source: GrantSource,
    work: { challenge: string; nonce: string },
  ) {
    const signature = sign(
      null,
      accountRelayProof(issuer.origin, this.id, work.challenge, work.nonce),
      this.key,
    ).toString("hex");
    return issuer.send(
      {
        account: this.id,
        challenge: work.challenge,
        nonce: work.nonce,
        signature,
      },
      source,
    );
  }
}

/** Return the grant `username` to the issuer, which ends its allocations. */
export const returnDoorGrant = (
  issuer: DoorRelayIssuer,
  source: GrantSource,
  username: string,
  credential: string,
) => issuer.send({ returnUsername: username }, source, credential);
