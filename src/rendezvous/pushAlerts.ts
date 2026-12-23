import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  randomBytes,
  sign,
} from "node:crypto";
import { readRequestBody } from "../utils/readRequestBody";

export const alertsPath = "/service/alerts/v1/";
const ticketLife = 48 * 60 * 60 * 1000;
const keyPattern = /^[A-Za-z0-9_-]{43}$/;
const invalid = () => Error("Invalid Web Push configuration");
type Send = (endpoint: string, init: RequestInit) => Promise<Response>;

// Match the complete canonical URL. Only opaque subscription tokens may vary.
const allowed = [
  /^https:\/\/fcm\.googleapis\.com\/(?:fcm\/send|wp)\/(?:[A-Za-z0-9_-]{1,128}:)?[A-Za-z0-9_-]{20,}$/,
  /^https:\/\/updates\.push\.services\.mozilla\.com\/wpush\/v2\/[A-Za-z0-9_-]{20,}={0,2}$/,
  /^https:\/\/web\.push\.apple\.com\/[A-Za-z0-9_-]{20,}={0,2}$/,
];
function supported(endpoint: unknown): endpoint is string {
  return (
    typeof endpoint === "string" &&
    endpoint.length <= 2048 &&
    allowed.some((pattern) => pattern.test(endpoint))
  );
}

function keyBytes(raw?: string) {
  if (!raw || !keyPattern.test(raw)) throw invalid();
  const key = Buffer.from(raw, "base64url");
  if (key.toString("base64url") !== raw) throw invalid();
  return key;
}

function vapid(privateKey: string, sub: string) {
  const pair = createECDH("prime256v1");
  pair.setPrivateKey(keyBytes(privateKey));
  const point = pair.getPublicKey();
  const publicKey = point.toString("base64url");
  const key = createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      d: privateKey,
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33).toString("base64url"),
    },
  });
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ typ: "JWT", alg: "ES256" });
  // RFC 8292. One token per provider origin, with no subscription information.
  const cache = new Map<string, { until: number; auth: string }>();
  return {
    publicKey,
    authorization(aud: string, now: number) {
      const current = cache.get(aud);
      if (current && now < current.until) return current.auth;
      const exp = Math.floor(now / 1000) + 3600;
      const token = header + "." + encode({ aud, exp, sub });
      const proof = sign("sha256", Buffer.from(token), {
        key,
        dsaEncoding: "ieee-p1363",
      });
      const auth = `vapid t=${token}.${proof.toString("base64url")}, k=${publicKey}`;
      cache.set(aud, { until: (exp - 300) * 1000, auth });
      return auth;
    },
  };
}

/** Unconfigured gateways have no alert routes. No endpoint registry or room state. */
export function pushAlerts(
  env: NodeJS.ProcessEnv,
  send: Send = (endpoint, init) => fetch(endpoint, init),
  now: () => number = Date.now,
) {
  const origin = env.P2PARTY_PUSH_ORIGIN,
    subject = env.P2PARTY_PUSH_SUBJECT,
    privateKey = env.P2PARTY_PUSH_PRIVATE_KEY,
    secret = env.P2PARTY_PUSH_TICKET_KEY;
  if ([origin, subject, privateKey, secret].every((v) => v === undefined))
    return;
  if (
    !origin ||
    !URL.canParse(origin) ||
    new URL(origin).origin !== origin ||
    !origin.startsWith("https://") ||
    !subject ||
    !/^mailto:[^\s@?#]+@[^\s@?#]+\.[^\s@?#]+$/.test(subject) ||
    !privateKey ||
    !secret ||
    privateKey === secret
  )
    throw invalid();
  const key = keyBytes(secret);
  const signer = vapid(privateKey, subject);
  const context = Buffer.from(
    JSON.stringify([alertsPath, origin, signer.publicKey]),
  );
  function seal(endpoint: string) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(context);
    const body = cipher.update(JSON.stringify([endpoint, now() + ticketLife]));
    return Buffer.concat([
      nonce,
      body,
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString("base64url");
  }
  function open(ticket: string) {
    if (!/^[A-Za-z0-9_-]{40,4096}$/.test(ticket)) return;
    const bytes = Buffer.from(ticket, "base64url");
    if (bytes.toString("base64url") !== ticket) return;
    const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    cipher.setAAD(context);
    cipher.setAuthTag(bytes.subarray(-16));
    const plain = Buffer.concat([
      cipher.update(bytes.subarray(12, -16)),
      cipher.final(),
    ]);
    const [endpoint, expires] = JSON.parse(plain.toString());
    if (supported(endpoint) && Number.isSafeInteger(expires) && expires > now())
      return endpoint;
  }
  const cors = {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "600",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    vary: "Origin",
  };
  const empty = (status: number) =>
    new Response(null, { status, headers: cors });
  // Coalesce bursts without keeping a list of endpoints or tickets. Only
  // process-local timestamps survive a request. Collisions can mute a ping.
  const salt = randomBytes(32);
  const cooldown = new Float64Array(65536);
  let busy = 0,
    calls = 0,
    reset = 0;
  async function notify(endpoint: string) {
    const when = now();
    const slot = createHmac("sha256", salt)
      .update(endpoint)
      .digest()
      .readUInt16BE();
    if (cooldown[slot] > when) return empty(204);
    cooldown[slot] = when + 15000;
    try {
      const response = await send(endpoint, {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(6000),
        headers: {
          authorization: signer.authorization(new URL(endpoint).origin, when),
          ttl: "86400",
          urgency: "normal",
          topic: "p2party",
        },
      });
      await response.body?.cancel();
      return empty(response.ok ? 204 : 503);
    } catch {
      return empty(503);
    }
  }
  return async (request: Request, path: string) => {
    const { method, headers } = request;
    if (
      headers.get("origin") !== origin ||
      headers.has("cookie") ||
      headers.has("authorization") ||
      headers.has("proxy-authorization")
    )
      return empty(403);
    const op = path.slice(alertsPath.length);
    if (!["key", "subscribe", "notify"].includes(op)) return empty(404);
    if (method === "OPTIONS") return empty(204);
    if (method !== (op === "key" ? "GET" : "POST")) return empty(405);
    if (op === "key")
      return Response.json({ publicKey: signer.publicKey }, { headers: cors });
    if (
      headers.has("content-encoding") ||
      !/^application\/json(?:;\s*charset=utf-8)?$/i.test(
        headers.get("content-type") ?? "",
      )
    )
      return empty(415);
    if (now() >= reset) {
      calls = 0;
      reset = now() + 60000;
    }
    if (busy >= 8 || calls >= 240) return empty(429);
    busy++;
    calls++;
    try {
      const raw = await readRequestBody(request, 4608, 4000, () =>
        Error("Timeout"),
      );
      const data = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(raw),
      );
      const field = op === "subscribe" ? "endpoint" : "ticket";
      if (
        !data ||
        Object.keys(data).join() !== field ||
        typeof data[field] !== "string"
      )
        return empty(400);
      if (op === "subscribe") {
        if (!supported(data.endpoint)) return empty(400);
        return Response.json(
          { ticket: seal(data.endpoint) },
          { headers: cors },
        );
      }
      const endpoint = open(data.ticket);
      if (!endpoint) return empty(400);
      return await notify(endpoint);
    } catch {
      return empty(400);
    } finally {
      busy--;
    }
  };
}
