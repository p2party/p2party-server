import {
  localPaidRole,
  paidRolePort,
  paidRoleRequest,
  type LocalPaidRole,
} from "./paidRole";
import { readRequestBody } from "../utils/readRequestBody";
import { readFileSync } from "node:fs";
import { relayGrantPath, type RelayGrants } from "../relay/grants";
import { relayGrantResponse } from "../relay/http";
import { UNREADABLE_SOURCE, type GrantSource } from "../relay/sourceGrants";
import { meetWaitSeconds } from "./seatNotifications";
import { textBoard, textPath } from "./textBoard";
import { alertsPath, pushAlerts } from "./pushAlerts";
import {
  Bookings,
  ServiceError,
  pilot,
  seatsForUplink,
  validBearer,
} from "./bookings";

import {
  PROTOTYPE_DESCRIPTOR_PATH as descriptorPath,
  PROTOTYPE_ROUTE_PREFIX,
} from "../../vendor/p2party-store/store.mjs";
import { publicHistoryPath } from "./store/epoch";
const timeHeader = "x-p2party-server-time-ms";
const storePrefix = PROTOTYPE_ROUTE_PREFIX + "/";
const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, prefer",
  "access-control-expose-headers": `x-p2party-store, x-p2party-window-read, retry-after, ${timeHeader}`,
  "access-control-max-age": "600",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};
type Block = { bytes: number; calls: number; endsAt: number };

class TrafficBudget {
  private blocks = new Map<string, Block>();
  private pending = new Map<string, Promise<void>>();
  constructor(private readonly ledger: Bookings) {}
  async take(raw: string, store: number, bytes: number, calls: number) {
    if (!validBearer(raw))
      throw new ServiceError(401, "A valid introduction pass is required.");
    const k = store + ":" + raw;
    for (;;) {
      const now = Date.now(),
        b = this.blocks.get(k);
      if (b && b.endsAt > now && b.bytes >= bytes && b.calls >= calls) {
        b.bytes -= bytes;
        b.calls -= calls;
        return;
      }
      let request = this.pending.get(k);
      if (!request) {
        if (this.pending.size >= 32)
          throw new ServiceError(429, "Store is busy. Retry shortly.");
        const available = b && b.endsAt > now ? b : undefined;
        request = this.ledger
          .allot(
            raw,
            store,
            Math.max(0, bytes - (available?.bytes ?? 0)),
            Math.max(0, calls - (available?.calls ?? 0)),
          )
          .then((more) => {
            const previous = this.blocks.get(k);
            if (previous && previous.endsAt === more.endsAt) {
              previous.bytes += more.bytes;
              previous.calls += more.calls;
            } else {
              for (const [key, value] of this.blocks)
                if (value.endsAt <= Date.now()) this.blocks.delete(key);
              this.blocks.set(k, more);
            }
          })
          .finally(() => {
            this.pending.delete(k);
          });
        this.pending.set(k, request);
      }
      await request;
    }
  }
}

export function gateway(
  bookings: Bookings,
  origins: readonly string[],
  upstreams: readonly string[],
  relay?: RelayGrants | null,
  paidRole?: LocalPaidRole,
  operatorName?: string,
  alerts?: ReturnType<typeof pushAlerts>,
) {
  if (
    origins.length !== 2 ||
    new Set(origins).size !== 2 ||
    upstreams.length !== 2
  )
    throw Error("Expected two different hosted stores");
  const hosts = origins.map((value) => new URL(value).host);
  const budget = new TrafficBudget(bookings);
  const text = hosts.map((host) => textBoard(bookings.pool, host));
  const json = (value: unknown, status = 200, retryAfter?: number) =>
    Response.json(value, {
      status,
      headers: retryAfter
        ? { ...cors, "retry-after": String(retryAfter) }
        : cors,
    });
  const getBearer = (r: Request) =>
    r.headers
      .get("authorization")
      ?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1] ?? "";
  // `source` is the client's network source, for the relay grant path.
  return async (
    request: Request,
    source: GrantSource = UNREADABLE_SOURCE,
  ): Promise<Response> => {
    try {
      const url = new URL(request.url),
        store = hosts.indexOf(url.host);
      if (store < 0 || url.search)
        return json({ error: "Unknown endpoint." }, 404);
      if (url.pathname.startsWith(alertsPath))
        return store === 0 && alerts
          ? await alerts(request, url.pathname)
          : new Response(null, { status: 404 });
      if (url.pathname === textPath || url.pathname.startsWith(textPath + "/"))
        return await text[store](request, url.pathname);
      if (request.method === "OPTIONS")
        return new Response(null, { status: 204, headers: cors });
      if (paidRoleRequest(request) && !bookings.paidEnabled)
        return json(
          { error: "The local paid introduction role is unavailable." },
          503,
        );
      if (request.method === "GET" && url.pathname === "/service/terms")
        return json({
          ...pilot,
          stores: origins,
          operator:
            operatorName ??
            (origins[0] === pilot.stores[0]
              ? pilot.operator
              : new URL(origins[0]).hostname),
          splitStoreVersion: 1,
          paidEnabled:
            bookings.paidEnabled ||
            !!(paidRole && (await paidRole.available(request))),
        });
      if (store === 0 && url.pathname === relayGrantPath)
        return relayGrantResponse(request, relay, true, source);
      if (
        request.method === "POST" &&
        store === 0 &&
        url.pathname === "/service/pending"
      )
        return json(
          await bookings.findSponsored(
            getBearer(request),
            request.signal,
            request.headers.get("prefer") === "wait=" + meetWaitSeconds,
          ),
        );
      if (
        request.method === "POST" &&
        store === 0 &&
        url.pathname === "/service/group-pending"
      )
        return json(
          await bookings.findGroupOpening(
            getBearer(request),
            request.signal,
            request.headers.get("prefer") === "wait=" + meetWaitSeconds,
          ),
        );
      if (
        request.method === "POST" &&
        store === 0 &&
        (url.pathname === "/service/reserve" ||
          url.pathname === "/service/group-finish")
      ) {
        const raw = getBearer(request);
        if (!validBearer(raw))
          throw new ServiceError(401, "Invalid checkout key.");
        let input;
        try {
          const bytes = await readRequestBody(request, 3000, 4000, () =>
            Error("Checkout timed out"),
          );
          input = JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(bytes),
          );
        } catch {
          throw new ServiceError(400, "Invalid checkout.");
        }
        const fields =
          input && typeof input === "object"
            ? Object.keys(input).sort().join()
            : "";
        if (url.pathname === "/service/group-finish") {
          if (fields !== "claim")
            throw new ServiceError(400, "Invalid opening.");
          await bookings.finishGroupOpening(raw, input.claim);
          return json({ finished: true });
        }
        if (
          ![
            "maxCharge,price",
            "claim,maxCharge,price",
            "maxCharge,price,work",
            "claim,maxCharge,price,work",
            "claim,maxCharge,price,splitRole",
            "claim,maxCharge,price,splitRole,work",
          ].includes(fields) ||
          (input.claim !== undefined && typeof input.claim !== "string") ||
          (input.splitRole !== undefined &&
            (input.price !== 0 ||
              !["primary", "secondary"].includes(input.splitRole))) ||
          (input.work !== undefined &&
            (!input.work ||
              !["challenge,nonce", "challenge,nonce,retry"].includes(
                Object.keys(input.work).sort().join(),
              ) ||
              typeof input.work.challenge !== "string" ||
              typeof input.work.nonce !== "string" ||
              (input.work.retry !== undefined &&
                typeof input.work.retry !== "string")))
        )
          throw new ServiceError(400, "Invalid checkout terms.");
        if (input.price === pilot.price && paidRole && !bookings.paidEnabled) {
          const remote = await paidRole.reserve(request, input);
          const headers = new Headers(cors);
          const retry = remote.headers.get("retry-after");
          if (retry) headers.set("retry-after", retry);
          headers.set("content-type", "application/json");
          return new Response(remote.body, { status: remote.status, headers });
        }
        return json(
          await bookings.reserve(
            raw,
            input.price,
            input.maxCharge,
            input.claim,
            input.work,
            input.splitRole,
          ),
        );
      }
      if (
        request.method === "POST" &&
        store === 0 &&
        (url.pathname === "/service/activate" ||
          url.pathname === "/service/meet")
      ) {
        const seat = getBearer(request);
        const access =
          url.pathname === "/service/meet"
            ? await bookings.meet(
                seat,
                request.signal,
                request.headers.get("prefer") === "wait=" + meetWaitSeconds,
              )
            : await bookings.activate(seat);
        // Keep the booking countdown independent of the device's wall clock.
        return json(
          "endsAt" in access
            ? {
                ...access,
                remainingMs: Math.max(0, access.endsAt - Date.now()),
              }
            : access,
        );
      }
      if (
        url.pathname === "/.well-known/p2party-store/prototype-v1" ||
        url.pathname.startsWith("/p2party/prototype-v1/")
      )
        return json(
          {
            error: "This store requires prototype-v2. Create a new invitation.",
          },
          426,
        );
      const descriptor =
        request.method === "GET" && url.pathname === descriptorPath;
      if (
        !descriptor &&
        (!url.pathname.startsWith(storePrefix) ||
          !["POST", "GET"].includes(request.method))
      )
        return json({ error: "Unknown endpoint." }, 404);
      const raw = getBearer(request);
      const publicRead =
        descriptor ||
        (request.method === "GET" && publicHistoryPath(url.pathname));
      if (!publicRead) await budget.take(raw, store, 0, 1);
      const headers = new Headers();
      for (const field of ["content-type", "accept"]) {
        const value = request.headers.get(field);
        if (value) headers.set(field, value);
      }
      const upstream = await fetch(upstreams[store] + url.pathname, {
        method: request.method,
        headers,
        body: request.method === "POST" ? request.body : undefined,
        redirect: "error",
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]),
      });
      const responseHeaders = new Headers(cors);
      for (const field of [
        "content-type",
        "x-p2party-store",
        "x-p2party-window-read",
        "retry-after",
      ]) {
        const value = upstream.headers.get(field);
        if (value) responseHeaders.set(field, value);
      }
      const declared = upstream.headers.get("content-length");
      const size = declared === null ? undefined : Number(declared);
      if (
        size !== undefined &&
        (!Number.isSafeInteger(size) || size < 0 || size > 1048576)
      ) {
        await upstream.body?.cancel();
        throw new ServiceError(502, "Unexpected store response size.");
      }
      let body: BodyInit | null = upstream.body;
      const buffer =
        size === undefined ? await upstream.arrayBuffer() : undefined;
      const count = size ?? buffer!.byteLength;
      if (count > 1048576)
        throw new ServiceError(502, "Unexpected store response size.");
      if (buffer) body = buffer;
      if (!publicRead) {
        try {
          await budget.take(raw, store, count, 0);
        } catch (error) {
          if (!buffer) await upstream.body?.cancel();
          throw error;
        }
      }
      responseHeaders.set("content-length", String(count));
      if (descriptor && upstream.ok)
        responseHeaders.set(timeHeader, String(Date.now()));
      return new Response(body, {
        status: upstream.status,
        headers: responseHeaders,
      });
    } catch (error) {
      if (error instanceof ServiceError)
        return json(
          { error: error.message, code: error.code, ...error.details },
          error.status,
          error.retryAfterSeconds,
        );
      // Request bodies, authorizations, payment recipients and IPs are private.
      return json(
        {
          error:
            "The operator is temporarily unavailable. Retry with the same checkout.",
        },
        503,
      );
    }
  };
}

export function hostedGatewayConfig(env: NodeJS.ProcessEnv) {
  const filename = env.RENDEZVOUS_RECEIVERS;
  const receivers = filename ? JSON.parse(readFileSync(filename, "utf8")) : [];
  if (!Array.isArray(receivers))
    throw Error("Expected an array of public one-unit receive requests");
  const inventory = receivers.map((r) => {
    if (
      r.type !== "p2party.payment-request" ||
      r.version !== 2 ||
      r.chainId !== pilot.chainId ||
      r.genesis !== pilot.genesisFileSha256 ||
      r.weight !== "0x1"
    )
      throw Error("Invalid testnet operator inventory");
    return r.recipient;
  });
  const ports = (env.RENDEZVOUS_STORE_PORTS ?? "5911,5912").split(",");
  if (
    ports.length !== 2 ||
    new Set(ports.map(Number)).size !== 2 ||
    ports.some(
      (p) => !/^\d{4,5}$/.test(p) || Number(p) <= 5000 || Number(p) > 65535,
    )
  )
    throw Error("Invalid internal ports");
  const origins =
    env.RENDEZVOUS_ORIGINS?.split(",").map((s) => s.trim()) ?? pilot.stores;
  if (
    origins.length !== 2 ||
    new Set(origins).size !== 2 ||
    origins.some(
      (s) =>
        !URL.canParse(s) ||
        new URL(s).origin !== s ||
        new URL(s).protocol !== "https:",
    )
  )
    throw Error("Expected two distinct HTTPS introduction origins");
  const ownership = env.RENDEZVOUS_STORE_OWNERSHIP ?? "eligible";
  if (ownership !== "eligible" && ownership !== "cohosted")
    throw Error("Use eligible or cohosted for RENDEZVOUS_STORE_OWNERSHIP");
  return {
    inventory,
    alerts: pushAlerts(env),
    canOwnStores: ownership === "eligible",
    paidPort: paidRolePort(env),
    origins,
    upstreams: ports.map((p) => "http://127.0.0.1:" + p),
  };
}

export async function openHostedGateway(
  env: NodeJS.ProcessEnv,
  config: ReturnType<typeof hostedGatewayConfig>,
  relay?: RelayGrants | null,
  paid = true,
) {
  const bookings = new Bookings(
    env.RENDEZVOUS_DATABASE_URL ?? env.DATABASE_URL ?? "",
    {
      paid,
      schemaOwner: env.RENDEZVOUS_BOOKING_SCHEMA_OWNER,
      capacity: seatsForUplink(env.RENDEZVOUS_UPLINK_BPS),
      baseBits:
        env.RENDEZVOUS_WORK_BITS === undefined
          ? undefined
          : Number(env.RENDEZVOUS_WORK_BITS),
    },
  );
  try {
    await bookings.initialize(config.inventory);
    const hosts = new Set(config.origins.map((origin) => new URL(origin).host));
    return {
      accepts: (url: URL) => hosts.has(url.host),
      fetch: gateway(
        bookings,
        config.origins,
        config.upstreams,
        relay,
        !paid && config.paidPort
          ? localPaidRole(config.paidPort, config.origins[0])
          : undefined,
        env.P2PARTY_OPERATOR_NAME ??
          (env.P2PARTY_ORIGIN
            ? new URL(env.P2PARTY_ORIGIN).hostname
            : undefined),
        config.alerts,
      ),
      close: () => bookings.close(),
    };
  } catch (error) {
    await bookings.close();
    throw error;
  }
}
export type HostedGateway = Awaited<ReturnType<typeof openHostedGateway>>;
export const hostedBodyBytes = 1052672;
