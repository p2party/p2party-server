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
 * Requests dispatched at once, that is, using the store or the native
 * verifier, per source, per aggregate, per coarse prefix and in total;
 * taken at every level or none and given back in a `finally`.
 *
 * The total is sized by what can run: the store's pool has 4 connections
 * (store.ts), so at most 4 queries run at once, and 8 lets one request be
 * ready behind each, waiting in the pool's queue for at most 2.5 s; a
 * submit's verifier child runs without a connection, so at most 8 children
 * run for dispatched requests, each killed at 3 s (native.ts). One source
 * holds at most a quarter, one aggregate half, one coarse prefix three
 * quarters, so any one prefix leaves 2 slots to every other.
 *
 * Requests that only read configuration (RPC_CONFIGURATION_METHODS), and
 * requests answered before any store call (malformed, an unknown method, a
 * transfer sent to a read-only replica), take no dispatch slot.
 */
export const RPC_IN_FLIGHT_PER_SOURCE = 2;
export const RPC_IN_FLIGHT_PER_AGGREGATE = 4;
export const RPC_IN_FLIGHT_PER_COARSE_PREFIX = 6;
export const RPC_IN_FLIGHT = 8;
/**
 * Requests that wait for a dispatch slot, per source, aggregate, coarse
 * prefix and in total. A source then has at most 3 requests queued (2
 * dispatched, 1 waiting). Each waiting request holds its parsed body, from
 * at most 68 KiB of JSON: 32 * 68 KiB = 2.1 MiB of body text, at most twice
 * that as JavaScript strings. With the total full, a newcomer takes the
 * place of the waiter that ranks last (DispatchSlots) if it ranks ahead of
 * it, so a few prefixes filling the queue cannot keep another out.
 */
export const RPC_WAITING_PER_SOURCE = 1;
export const RPC_WAITING_PER_AGGREGATE = 4;
export const RPC_WAITING_PER_COARSE_PREFIX = 8;
export const RPC_WAITING = 32;
/**
 * The whole dispatch of one request, a batch of 8 calls included. At the
 * deadline the request answers 503 with Retry-After and gives its slot back;
 * no further call of it starts. A call still running then is not cancelled:
 * a store query ends within its own bounds (2.5 s for a connection, then the
 * 5 s statement and 6.5 s query timeouts), a verifier child at its 3 s kill.
 * A transfer that commits afterwards is accepted, and sending it again
 * returns its id. Each slot is abandoned at most once a deadline, so at most
 * 8 * ceil(9 s / 4 s) = 24 abandoned calls run at once.
 */
export const RPC_DISPATCH_DEADLINE_MS = 4000;
/**
 * How long a request waits for a dispatch slot before answering 429 with
 * Retry-After. Longer than the deadline, so every slot held when a request
 * starts waiting is given back at least once before it gives up.
 */
export const RPC_DISPATCH_WAIT_MS = 4500;
/** Methods answered from the configuration alone, without a dispatch slot. */
export const RPC_CONFIGURATION_METHODS: readonly string[] = [
  "demos_getGenesisHash",
  "demos_chainId",
  "eth_chainId",
];
/** Methods that use the store or the verifier: `call` below. */
const STORE_METHODS = new Set([
  "eth_blockNumber",
  "eth_getBalance",
  "demos_getHead",
  "demos_getUnit",
  "demos_getTransfer",
  "demos_getTransferByHeight",
  "demos_listUnspent",
  "demos_sendRawTransfer",
]);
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

type Levels = readonly [source: string, aggregate: string, coarse: string];

interface Waiter {
  levels: Levels;
  arrival: number;
  timer: ReturnType<typeof setTimeout>;
  settle: (granted: boolean) => void;
}

/**
 * Dispatch slots, limited per level and in total, and the requests waiting
 * for one, handed out fairly.
 *
 * A request that fits every limit takes a slot at once. Otherwise it waits,
 * for at most RPC_DISPATCH_WAIT_MS. Whenever a slot is given back, it goes to
 * the waiting request that fits and ranks first, comparing, in order: the
 * slots its coarse prefix holds, then its aggregate's, then its source's
 * (fewer first); then when each of those was last given a slot (longer ago
 * first, never first); then arrival. A prefix, aggregate or source that
 * holds slots, or was served while another waited, therefore never takes a
 * freed slot ahead of a waiting request from one that holds fewer or waited
 * unserved. A request from a prefix holding no slot waits only behind
 * requests that came earlier from other prefixes holding none, and each of
 * those prefixes goes ahead of it once: a source that keeps asking cannot
 * keep it waiting. A source already waiting is refused a second waiting
 * request; a full aggregate, coarse prefix or total instead drops its
 * last-ranked waiter (answered 429) when the newcomer ranks ahead of it, and
 * refuses the newcomer otherwise.
 *
 * The maps hold only keys with a slot or a waiting request, so they cannot
 * outgrow RPC_IN_FLIGHT + RPC_WAITING entries per level; nothing about a
 * source is kept once it has neither.
 */
export class DispatchSlots {
  private total = 0;
  private readonly held = [new Map<string, number>(), new Map(), new Map()];
  private readonly waitingAt = [
    new Map<string, number>(),
    new Map(),
    new Map(),
  ];
  private readonly served = [new Map<string, number>(), new Map(), new Map()];
  private readonly waiters: Waiter[] = [];
  private sequence = 0;
  constructor(
    private readonly perLevel: readonly [number, number, number] = [
      RPC_IN_FLIGHT_PER_SOURCE,
      RPC_IN_FLIGHT_PER_AGGREGATE,
      RPC_IN_FLIGHT_PER_COARSE_PREFIX,
    ],
    private readonly limit = RPC_IN_FLIGHT,
    private readonly waitingPerLevel: readonly [number, number, number] = [
      RPC_WAITING_PER_SOURCE,
      RPC_WAITING_PER_AGGREGATE,
      RPC_WAITING_PER_COARSE_PREFIX,
    ],
    private readonly waitingLimit = RPC_WAITING,
    private readonly waitMs = RPC_DISPATCH_WAIT_MS,
  ) {}

  /** Resolves true with a slot taken, false when refused or waited out. */
  acquire(levels: Levels): Promise<boolean> {
    if (this.fits(levels)) {
      this.take(levels);
      return Promise.resolve(true);
    }
    const arrival = ++this.sequence;
    // The finest full waiting level decides: its last-ranked waiter makes
    // room, which also makes room at every coarser level it belongs to.
    const full = [0, 1, 2].find(
      (level) =>
        (this.waitingAt[level]!.get(levels[level]!) ?? 0) >=
        this.waitingPerLevel[level]!,
    );
    if (full === 0) return Promise.resolve(false);
    if (full !== undefined || this.waiters.length >= this.waitingLimit) {
      const among = this.waiters.filter(
        (waiter) => full === undefined || waiter.levels[full] === levels[full],
      );
      const last = among.reduce<Waiter | undefined>(
        (worst, waiter) =>
          !worst || this.compare(waiter, worst) > 0 ? waiter : worst,
        undefined,
      );
      if (!last || this.compare(last, { levels, arrival }) <= 0)
        return Promise.resolve(false);
      this.drop(last);
      last.settle(false);
    }
    return new Promise((settle) => {
      const waiter: Waiter = {
        levels,
        arrival,
        settle,
        timer: setTimeout(() => {
          this.drop(waiter);
          settle(false);
        }, this.waitMs),
      };
      this.waiters.push(waiter);
      levels.forEach((key, level) => {
        const map = this.waitingAt[level]!;
        map.set(key, (map.get(key) ?? 0) + 1);
      });
    });
  }

  release(levels: Levels): void {
    this.total--;
    levels.forEach((key, level) => {
      const map = this.held[level]!;
      const held = (map.get(key) ?? 1) - 1;
      if (held > 0) map.set(key, held);
      else map.delete(key);
    });
    this.forget(levels);
    for (;;) {
      let first: Waiter | undefined;
      for (const waiter of this.waiters)
        if (
          this.fits(waiter.levels) &&
          (!first || this.compare(waiter, first) < 0)
        )
          first = waiter;
      if (!first) return;
      this.drop(first);
      this.take(first.levels);
      first.settle(true);
    }
  }

  private fits(levels: Levels): boolean {
    return (
      this.total < this.limit &&
      levels.every(
        (key, level) =>
          (this.held[level]!.get(key) ?? 0) < this.perLevel[level]!,
      )
    );
  }

  private take(levels: Levels): void {
    this.total++;
    const at = ++this.sequence;
    levels.forEach((key, level) => {
      const map = this.held[level]!;
      map.set(key, (map.get(key) ?? 0) + 1);
      this.served[level]!.set(key, at);
    });
  }

  /** Negative when `a` ranks ahead of `b`. */
  private compare(
    a: Pick<Waiter, "levels" | "arrival">,
    b: Pick<Waiter, "levels" | "arrival">,
  ): number {
    for (const level of [2, 1, 0]) {
      const map = this.held[level]!;
      const difference =
        (map.get(a.levels[level]!) ?? 0) - (map.get(b.levels[level]!) ?? 0);
      if (difference !== 0) return difference;
    }
    for (const level of [2, 1, 0]) {
      const map = this.served[level]!;
      const difference =
        (map.get(a.levels[level]!) ?? 0) - (map.get(b.levels[level]!) ?? 0);
      if (difference !== 0) return difference;
    }
    return a.arrival - b.arrival;
  }

  private drop(waiter: Waiter): void {
    const index = this.waiters.indexOf(waiter);
    if (index < 0) return;
    this.waiters.splice(index, 1);
    clearTimeout(waiter.timer);
    waiter.levels.forEach((key, level) => {
      const map = this.waitingAt[level]!;
      const waiting = (map.get(key) ?? 1) - 1;
      if (waiting > 0) map.set(key, waiting);
      else map.delete(key);
    });
    this.forget(waiter.levels);
  }

  /** Keys with neither a slot nor a waiting request keep nothing. */
  private forget(levels: Levels): void {
    levels.forEach((key, level) => {
      if (!this.held[level]!.has(key) && !this.waitingAt[level]!.has(key))
        this.served[level]!.delete(key);
    });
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
/** Whether answering `req` may use the store or the verifier. */
const needsDispatch = (req: unknown, readOnly: boolean): boolean => {
  if (req === null || typeof req !== "object" || Array.isArray(req))
    return false;
  const { method } = req as Record<string, unknown>;
  return (
    typeof method === "string" &&
    STORE_METHODS.has(method) &&
    !(readOnly && method === "demos_sendRawTransfer")
  );
};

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
  const dispatchSlots = new DispatchSlots();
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
    if (Array.isArray(input) && (!input.length || input.length > 8))
      return json(failure(null, -32600, "Invalid request"));
    /** The answer; with `expired` true, no further call starts. */
    const answer = async (expired: () => boolean) => {
      if (Array.isArray(input)) {
        const results = [];
        for (const item of input) {
          if (expired()) break;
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
    };
    if (
      !(Array.isArray(input) ? input : [input]).some((item) =>
        needsDispatch(item, readOnly),
      )
    )
      return answer(() => false);
    const levels = [source, aggregate, coarse] as const;
    if (!(await dispatchSlots.acquire(levels))) return busyResponse();
    let expired = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = answer(() => expired);
      const outcome = await Promise.race([
        work,
        new Promise<undefined>((done) => {
          deadline = setTimeout(() => {
            expired = true;
            done(undefined);
          }, RPC_DISPATCH_DEADLINE_MS);
        }),
      ]);
      if (outcome) return outcome;
      work.catch(() => {});
      return Response.json(failure(null, busy().code, "Request timed out"), {
        status: 503,
        headers: { ...responseHeaders, "retry-after": "1" },
      });
    } finally {
      clearTimeout(deadline);
      dispatchSlots.release(levels);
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
