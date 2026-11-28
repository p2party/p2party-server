import { hasTransferHexLength, isSuite } from "../../clients/evm/src/suites.ts";
import {
  bytes,
  hexQuantity,
  invalidParams,
  quantity,
  RpcError,
} from "./config";
import { LedgerStore, busy } from "./store";
import { ethRead } from "./ethReads";

const responseHeaders = { "cache-control": "no-store" };
const maxBody = 68 * 1024;
/**
 * A request body must arrive whole within this: 68 KiB at 34 KiB/s, about
 * 272 kbit/s, slower than any link a wallet would use. The body is read
 * before the request takes a dispatch slot, so a slow body holds only a body
 * slot, and only this long.
 */
export const RPC_BODY_DEADLINE_MS = 2000;
/**
 * Bodies being read at once, per source (address key), per aggregate (its
 * IPv4 /24 or IPv6 /48), per coarse prefix (its IPv4 /16 or IPv6 /32) and in
 * total. A body holds what has arrived of it, at most 68 KiB, and gives its
 * slot up at RPC_BODY_DEADLINE_MS, so the total is sized by memory, not by a
 * small count: 2048 * 68 KiB = 136 MiB when every body is nearly whole and
 * stalled. Holding every slot takes 32 coarse prefixes at their full 64,
 * each spread over 4 aggregates, renewing each slot every two seconds. Every
 * request is charged at all four; the maps hold only keys with a body in
 * flight, so no request goes uncharged.
 */
export const RPC_BODIES_PER_SOURCE = 4;
export const RPC_BODIES_PER_AGGREGATE = 16;
export const RPC_BODIES_PER_COARSE_PREFIX = 64;
export const RPC_BODIES = 2048;
/**
 * Requests dispatched at once (database reads, the native verifier), per
 * source and in total: one source can never hold more than a quarter of them.
 */
export const RPC_IN_FLIGHT_PER_SOURCE = 2;
export const RPC_IN_FLIGHT = 8;
/** `/rpc/health` answers from a head read this often and after every accepted transfer. */
export const RPC_HEAD_REFRESH_MS = 1000;
/** A cached head older than this (its refresh keeps failing) answers 503. */
export const RPC_HEAD_MAX_AGE_MS = 10_000;
const json = (v: unknown) => Response.json(v, { headers: responseHeaders });
async function readBody(request: Request) {
  if (Number(request.headers.get("content-length")) > maxBody)
    throw new RangeError();
  if (!request.body) throw new SyntaxError();
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0,
    expired = false;
  const deadline = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, RPC_BODY_DEADLINE_MS);
  try {
    while (true) {
      const part = await reader.read();
      if (expired) throw new RpcError(-32005, "Request timed out");
      if (part.done) break;
      length += part.value.length;
      if (length > maxBody) {
        void reader.cancel().catch(() => {});
        throw new RangeError();
      }
      parts.push(part.value);
    }
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.concat(parts, length),
      ),
    );
  } finally {
    clearTimeout(deadline);
    reader.releaseLock();
  }
}

/** Counts held per key and in total; one map entry per key holding any. */
class Slots {
  private total = 0;
  private byKey = new Map<string, number>();
  constructor(
    private readonly perKey: number,
    private readonly limit: number,
  ) {}
  /** Whether `key` and the total each have one to spare. */
  free(key: string): boolean {
    return this.total < this.limit && (this.byKey.get(key) ?? 0) < this.perKey;
  }
  take(key: string): void {
    this.total++;
    this.byKey.set(key, (this.byKey.get(key) ?? 0) + 1);
  }
  give(key: string): void {
    this.total--;
    const held = (this.byKey.get(key) ?? 1) - 1;
    if (held > 0) this.byKey.set(key, held);
    else this.byKey.delete(key);
  }
}

function argumentsOf(params: unknown, min: number, max = min): unknown[] {
  const p = params === undefined ? [] : params;
  if (!Array.isArray(p) || p.length < min || p.length > max)
    throw invalidParams();
  return p;
}
async function call(
  store: LedgerStore,
  method: string,
  params: unknown,
  accepted: () => void,
) {
  switch (method) {
    case "demos_getGenesisHash":
      argumentsOf(params, 0);
      return "0x" + store.config.genesisHash;
    case "demos_chainId":
      argumentsOf(params, 0);
      return store.config.chainId;
    case "eth_chainId":
      argumentsOf(params, 0);
      return hexQuantity(store.config.rpcChainId);
    case "eth_blockNumber":
    case "eth_getBalance":
      return ethRead(store, method, params);
    case "demos_getHead":
      argumentsOf(params, 0);
      return store.head();
    case "demos_getUnit":
      return store.unit(bytes(argumentsOf(params, 1)[0], 64));
    case "demos_getTransfer":
      return store.transfer(bytes(argumentsOf(params, 1)[0], 64));
    case "demos_getTransferByHeight":
      return store.transfer(quantity(argumentsOf(params, 1)[0]));
    case "demos_listUnspent": {
      const [suite, commitment, limit, after] = argumentsOf(params, 3, 4);
      if (
        !isSuite(suite) ||
        typeof limit !== "number" ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 64
      )
        throw invalidParams();
      return store.unspent(
        suite,
        bytes(commitment, 64),
        limit,
        after === undefined ? null : bytes(after, 64),
      );
    }
    case "demos_sendRawTransfer": {
      const [raw] = argumentsOf(params, 1);
      if (typeof raw !== "string" || !hasTransferHexLength(raw.length))
        throw invalidParams();
      const id = await store.submit(bytes(raw, (raw.length - 2) / 2));
      accepted();
      return id;
    }
    default:
      throw new RpcError(-32601, "Method not found");
  }
}
const failure = (id: unknown, code: number, message: string) => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});
async function reply(
  store: LedgerStore,
  req: unknown,
  readOnly: boolean,
  accepted: () => void,
) {
  if (req === null || typeof req !== "object" || Array.isArray(req))
    return failure(null, -32600, "Invalid request");
  const { jsonrpc, id, method, params } = req as Record<string, unknown>;
  if (
    jsonrpc !== "2.0" ||
    typeof method !== "string" ||
    method.length > 80 ||
    (id !== null &&
      id !== undefined &&
      !(typeof id === "string" && id.length <= 128) &&
      !(typeof id === "number" && Number.isSafeInteger(id)))
  )
    return failure(null, -32600, "Invalid request");
  try {
    if (readOnly && method === "demos_sendRawTransfer")
      throw new RpcError(-32601, "Read-only replica");
    const result = await call(store, method, params, accepted);
    return id === undefined ? undefined : { jsonrpc: "2.0", id, result };
  } catch (e) {
    if (id === undefined) return;
    return e instanceof RpcError
      ? failure(id, e.code, e.message)
      : failure(id, -32603, "Internal error");
  }
}
/**
 * The RPC handler. `source` is the requester's admission key (its IPv4
 * address or IPv6 /64, wsServer.ts) and `aggregate` its /24 or /48, so a few
 * sources' slow or busy requests cannot take the slots every other source
 * needs.
 */
export function ledgerRpc(store: LedgerStore, { readOnly = false } = {}) {
  const bodies = new Slots(RPC_BODIES_PER_SOURCE, RPC_BODIES);
  // The total is the one above; this counts per aggregate only.
  const aggregateBodies = new Slots(RPC_BODIES_PER_AGGREGATE, Infinity);
  const coarseBodies = new Slots(RPC_BODIES_PER_COARSE_PREFIX, Infinity);
  const inFlight = new Slots(RPC_IN_FLIGHT_PER_SOURCE, RPC_IN_FLIGHT);
  const busyResponse = () =>
    Response.json(failure(null, busy().code, "Validator busy; retry"), {
      status: 429,
      headers: { ...responseHeaders, "retry-after": "1" },
    });

  // The head /rpc/health reports, read on a timer and after each accepted
  // transfer: health never waits for a slot and never queries per request.
  let head: { value: Awaited<ReturnType<LedgerStore["head"]>>; at: number } = {
    value: undefined as never,
    at: -Infinity,
  };
  let refreshing: Promise<void> | undefined;
  const refreshHead = (): Promise<void> =>
    (refreshing ??= (async () => {
      try {
        head = { value: await store.head(), at: Date.now() };
      } catch {
        // The cached head ages out instead (RPC_HEAD_MAX_AGE_MS).
      } finally {
        refreshing = undefined;
      }
    })());
  void refreshHead();
  setInterval(() => void refreshHead(), RPC_HEAD_REFRESH_MS).unref();
  const accepted = () => void refreshHead();

  const dispatch = async (
    request: Request,
    source: string,
    aggregate: string,
    coarse: string,
  ): Promise<Response> => {
    if (new URL(request.url).pathname === "/rpc/health") {
      if (request.method !== "GET")
        return new Response(null, {
          status: 405,
          headers: { ...responseHeaders, Allow: "GET" },
        });
      // Before the first read completes, wait for that one read.
      if (head.at === -Infinity) await refreshHead();
      if (Date.now() - head.at > RPC_HEAD_MAX_AGE_MS)
        return Response.json(
          { status: "unavailable" },
          { status: 503, headers: responseHeaders },
        );
      return json({
        status: "ok",
        rpcChainId: hexQuantity(store.config.rpcChainId),
        ...head.value,
      });
    }
    if (request.method === "OPTIONS") {
      const method = request.headers.get("access-control-request-method");
      const headers =
        request.headers
          .get("access-control-request-headers")
          ?.split(",")
          .map((h) => h.trim().toLowerCase()) ?? [];
      if (
        (method && method !== "POST") ||
        headers.some((h) => h !== "content-type")
      )
        return new Response(null, { status: 403, headers: responseHeaders });
      return new Response(null, {
        status: 204,
        headers: {
          ...responseHeaders,
          "access-control-allow-methods": "POST, OPTIONS",
          "access-control-allow-headers": "Content-Type",
          "access-control-max-age": "600",
          vary: "Access-Control-Request-Method, Access-Control-Request-Headers",
        },
      });
    }
    if (request.method !== "POST")
      return new Response(null, {
        status: 405,
        headers: { ...responseHeaders, Allow: "POST, OPTIONS" },
      });
    if (
      request.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() !== "application/json"
    )
      return new Response(null, { status: 415, headers: responseHeaders });
    // The body is read whole, within RPC_BODY_DEADLINE_MS, before the
    // request may take a dispatch slot.
    if (
      !bodies.free(source) ||
      !aggregateBodies.free(aggregate) ||
      !coarseBodies.free(coarse)
    )
      return busyResponse();
    bodies.take(source);
    aggregateBodies.take(aggregate);
    coarseBodies.take(coarse);
    let input: unknown;
    try {
      input = await readBody(request);
    } catch (e) {
      if (e instanceof RangeError)
        return new Response(null, { status: 413, headers: responseHeaders });
      if (e instanceof RpcError)
        return new Response(null, { status: 408, headers: responseHeaders });
      return json(failure(null, -32700, "Parse error"));
    } finally {
      bodies.give(source);
      aggregateBodies.give(aggregate);
      coarseBodies.give(coarse);
    }
    if (!inFlight.free(source)) return busyResponse();
    inFlight.take(source);
    try {
      if (Array.isArray(input)) {
        if (!input.length || input.length > 8)
          return json(failure(null, -32600, "Invalid request"));
        const results = [];
        for (const item of input) {
          const r = await reply(store, item, readOnly, accepted);
          if (r !== undefined) results.push(r);
        }
        return results.length
          ? json(results)
          : new Response(null, { status: 204, headers: responseHeaders });
      }
      const result = await reply(store, input, readOnly, accepted);
      return result === undefined
        ? new Response(null, { status: 204, headers: responseHeaders })
        : json(result);
    } finally {
      inFlight.give(source);
    }
  };
  /**
   * `source` is the requester's admission key, `aggregate` its /24 or /48 and
   * `coarse` its /16 or /32 (wsServer.ts); a level not given is the source's
   * own.
   */
  return async (
    request: Request,
    source = "",
    aggregate = source,
    coarse = aggregate,
  ): Promise<Response> => {
    const origin = request.headers.get("origin");
    const wildcard = store.config.corsOrigins.includes("*");
    if (
      origin &&
      !wildcard &&
      !store.config.corsOrigins.includes(origin) &&
      origin !== new URL(request.url).origin
    )
      return new Response(null, {
        status: 403,
        headers: { ...responseHeaders, Vary: "Origin" },
      });
    const response = await dispatch(request, source, aggregate, coarse);
    if (wildcard) response.headers.set("access-control-allow-origin", "*");
    else {
      response.headers.append("vary", "Origin");
      if (origin && store.config.corsOrigins.includes(origin))
        response.headers.set("access-control-allow-origin", origin);
    }
    return response;
  };
}
