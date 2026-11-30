import {
  hasTransferHexLength,
  isSuite,
  signatureSuites,
} from "../../clients/evm/src/suites.ts";
import { hasUpgradeHexLength } from "../../clients/evm/src/upgrade";
import { isPayoutHex, payoutCapacity } from "../../clients/evm/src/payout";
import {
  bytes,
  hexQuantity,
  invalidParams,
  quantity,
  RpcError,
  type LedgerConfig,
} from "./config";
import { LedgerStore, busy } from "./store";
import { ethRead } from "./ethReads";

const responseHeaders = { "cache-control": "no-store" };
const normalBodyBytes = 68 * 1024;
/** Includes hex expansion and the JSON envelope of the largest permitted payout. */
export const ledgerBodyLimit = (config: LedgerConfig) =>
  config.upgrade?.payoutHeight
    ? config.upgrade.payoutWireBytes
      ? 2 * config.upgrade.payoutWireBytes + 2048
      : 208 * 1024
    : normalBodyBytes;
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
 * dispatched, 1 waiting). A waiting request holds only its body's bytes, at
 * most 68 KiB, and is parsed again when it is dispatched: 32 * 68 KiB =
 * 2.1 MiB of bytes, 4.2 MiB measured with each request's own objects. (A
 * parsed 68 KiB body of empty objects takes about 24 times its size; 32 held
 * parsed measured 52.9 MiB. Only the 8 dispatched requests hold one.) With a
 * level of the queue full, a newcomer takes the place of the waiter there
 * that ranks last (DispatchSlots) if it ranks ahead of it.
 */
export const RPC_WAITING_PER_SOURCE = 1;
export const RPC_WAITING_PER_AGGREGATE = 4;
export const RPC_WAITING_PER_COARSE_PREFIX = 8;
export const RPC_WAITING = 32;
/**
 * The whole dispatch of one request, a batch of 8 calls included. At the
 * deadline the request answers 503 with Retry-After and gives its slot back;
 * no further call starts. The verifier receives the abort signal. A submit
 * checks it between reads and writes, before COMMIT and before every retry.
 * A query already handed to pg is bounded by the configured pool and SQL
 * timeouts. A transaction observing cancellation rolls back. A COMMIT
 * already sent may succeed; retrying the signed bytes returns the original id.
 */
export const RPC_DISPATCH_DEADLINE_MS = 4000;
/**
 * How long a request waits for a dispatch slot before answering 429 with
 * Retry-After. Longer than the deadline, so every slot held when a request
 * starts waiting is given back at least once before it gives up.
 */
export const RPC_DISPATCH_WAIT_MS = 4500;
/**
 * Served marks (DispatchSlots) a level keeps, and how long. With 1024
 * prefixes asking, one round of the 8 slots takes 1024 * t / 8, under a
 * second for calls up to 7.8 ms, so a source that waits Retry-After (1 s)
 * between reads asks less often than its turn comes. A mark measured 130
 * bytes (key string and Map entry): 3 * 1024 marks, 0.4 MB. Ten minutes is
 * long enough that marks run out by count before they run out by time even
 * at calls of the deadline's length: (8 / 4 s) * 600 s = 1200 prefixes
 * inside it, more than 1024.
 */
export const RPC_SERVED_MARKS = 1024;
export const RPC_SERVED_MARK_MS = 600_000;
/** Methods answered from the configuration alone, without a dispatch slot. */
export const RPC_CONFIGURATION_METHODS: readonly string[] = [
  "demos_getProtocol",
  "demos_getGenesisHash",
  "demos_chainId",
  "eth_chainId",
];
/** Methods that use the store or the verifier: `call` below. */
const STORE_METHODS = new Set([
  "demos_getSuitePolicy",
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
/** A body as JSON; throws for malformed UTF-8 or JSON. */
const parseBody = (body: Buffer): unknown =>
  JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));

/** The body's bytes, whole, within RPC_BODY_DEADLINE_MS and maxBody. */
async function readBody(request: Request, maxBody: number): Promise<Buffer> {
  if (Number(request.headers.get("content-length")) > maxBody)
    throw new RangeError();
  if (!request.body) throw new SyntaxError();
  request.signal.throwIfAborted();
  const reader = request.body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  request.signal.addEventListener("abort", cancel, { once: true });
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
      request.signal.throwIfAborted();
      if (expired) throw new RpcError(-32005, "Request timed out");
      if (part.done) break;
      length += part.value.length;
      if (length > maxBody) {
        void reader.cancel().catch(() => {});
        throw new RangeError();
      }
      parts.push(part.value);
    }
    return Buffer.concat(parts, length);
  } finally {
    clearTimeout(deadline);
    request.signal.removeEventListener("abort", cancel);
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

/** Time and timers for DispatchSlots; a test passes a virtual one. */
export interface DispatchClock {
  now(): number;
  /** Run `run` after `ms`; the returned function cancels it. */
  after(ms: number, run: () => void): () => void;
}
const realClock: DispatchClock = {
  now: () => performance.now(),
  after: (ms, run) => {
    const timer = setTimeout(run, ms);
    return () => {
      clearTimeout(timer);
    };
  },
};

interface Waiter {
  levels: Levels;
  arrival: number;
  cancel: () => void;
  settle: (granted: boolean) => void;
}

/**
 * Dispatch slots, limited per level and in total, and the requests waiting
 * for one, handed out fairly.
 *
 * The rule:
 *
 * 1. A request that fits every limit takes a slot at once. Otherwise it
 *    waits, for at most RPC_DISPATCH_WAIT_MS, and then answers 429.
 * 2. A freed slot goes to the waiting request that fits and ranks first:
 *    fewer slots held by its coarse prefix, then its aggregate, then its
 *    source; among requests that hold equally many at every level, the one
 *    least recently served, compared at the coarse prefix, then the
 *    aggregate, then the source; then arrival. A key with no mark has never
 *    been served, as far as this knows, and ranks ahead of every marked one.
 * 3. A newcomer that finds its aggregate's, its coarse prefix's or the whole
 *    queue full takes the place of the waiter there that ranks last under
 *    the same order, when it ranks ahead of it; the displaced request
 *    answers 429. A source already waiting is refused a second waiting
 *    request.
 *
 * Marks are what make 2 and 3 fair: each level remembers, for each key, when
 * it was last given a slot, and keeps that after the request ends, in
 * process memory only (never logged or stored). A level holds at most
 * RPC_SERVED_MARKS marks. Comparisons ignore marks older than RPC_SERVED_MARK_MS.
 * New grants prune expired and oldest entries; an idle worker keeps its bounded map. A source that keeps asking is therefore always marked recently
 * and ranks behind one that has not been served for longer.
 *
 * What that gives, with F other coarse prefixes asking as often as they can
 * and calls of t ms (tests/ledgerRpcFairness.test.ts, in virtual time):
 *
 * - Each prefix gets one turn in F + 1 of the 8 slots, one every
 *   (F + 1) * t / 8 ms. A source in a prefix of its own that asks no more
 *   often than that is never refused and is served within 2 * t: it ranks
 *   first, so it takes the next slot freed, and one frees within t. A
 *   source that waits Retry-After (1 s) between reads asks less often for
 *   any F up to RPC_SERVED_MARKS at calls up to 7.8 ms. Measured against
 *   48, 96 and 400 prefixes: no refusal, slowest read 1 ms at 1 ms calls
 *   and 8 ms at 5 ms calls. Asking more often, it gets that share.
 * - A source shares its aggregate's turn with the aggregate's other
 *   sources (n of them asking: one turn each per n * t / 4) and its coarse
 *   prefix's with the prefix's other aggregates (m: m * t / 6). A source
 *   elsewhere is not slowed.
 * - With calls that run to the deadline, a read waits for its turn, one in
 *   F + 1, trying again a Retry-After after each 429: with 40 prefixes,
 *   at most 8 tries measured, ceil(41 * 4 s / 8 / 1 s) = 21 at most.
 * - The first round of a flood of prefixes never served before, F * t / 8,
 *   has no marks and ranks by arrival: a read arriving then can be refused
 *   until the initial round ends. One retry suffices if that round is shorter than Retry-After.
 * - For continuously backlogged traffic a party may bring a key with no mark to every
 *   request: more than RPC_SERVED_MARKS coarse prefixes, so marks are
 *   evicted before they are used, or more than (8 / t) * RPC_SERVED_MARK_MS
 *   prefixes within RPC_SERVED_MARK_MS, so they expire; 1025 prefixes is
 *   the fewer at 1 ms, 5 ms and 4 s calls alike. Keys without marks then
 *   rank by arrival, as with no marks at all, and a source is refused at
 *   once whenever the queue is full of earlier ones.
 *
 * Memory: the held and waiting maps hold only keys with a slot or a waiting
 * request (at most RPC_IN_FLIGHT + RPC_WAITING a level); the marks at most
 * 3 * RPC_SERVED_MARKS entries.
 */
export class DispatchSlots {
  private total = 0;
  private readonly held = [new Map<string, number>(), new Map(), new Map()];
  private readonly waitingAt = [
    new Map<string, number>(),
    new Map(),
    new Map(),
  ];
  /** Per level, key to the time it was last given a slot, oldest first. */
  private readonly marks = [new Map<string, number>(), new Map(), new Map()];
  private readonly waiters: Waiter[] = [];
  private sequence = 0;
  private readonly perLevel: readonly number[];
  private readonly limit: number;
  private readonly waitingPerLevel: readonly number[];
  private readonly waitingLimit: number;
  private readonly waitMs: number;
  private readonly marksPerLevel: number;
  private readonly markMs: number;
  private readonly clock: DispatchClock;
  constructor({
    perLevel = [
      RPC_IN_FLIGHT_PER_SOURCE,
      RPC_IN_FLIGHT_PER_AGGREGATE,
      RPC_IN_FLIGHT_PER_COARSE_PREFIX,
    ],
    limit = RPC_IN_FLIGHT,
    waitingPerLevel = [
      RPC_WAITING_PER_SOURCE,
      RPC_WAITING_PER_AGGREGATE,
      RPC_WAITING_PER_COARSE_PREFIX,
    ],
    waitingLimit = RPC_WAITING,
    waitMs = RPC_DISPATCH_WAIT_MS,
    marks = RPC_SERVED_MARKS,
    markMs = RPC_SERVED_MARK_MS,
    clock = realClock,
  }: {
    perLevel?: readonly [number, number, number];
    limit?: number;
    waitingPerLevel?: readonly [number, number, number];
    waitingLimit?: number;
    waitMs?: number;
    marks?: number;
    markMs?: number;
    clock?: DispatchClock;
  } = {}) {
    this.perLevel = perLevel;
    this.limit = limit;
    this.waitingPerLevel = waitingPerLevel;
    this.waitingLimit = waitingLimit;
    this.waitMs = waitMs;
    this.marksPerLevel = marks;
    this.markMs = markMs;
    this.clock = clock;
  }

  /** Resolves true with a slot taken, false when refused or waited out. */
  acquire(levels: Levels, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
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
      let last: Waiter | undefined;
      for (const waiter of this.waiters)
        if (
          (full === undefined || waiter.levels[full] === levels[full]) &&
          (!last || this.compare(waiter, last) > 0)
        )
          last = waiter;
      if (!last || this.compare(last, { levels, arrival }) <= 0)
        return Promise.resolve(false);
      this.drop(last);
      last.settle(false);
    }
    return new Promise((settle) => {
      const withdraw = () => {
        this.drop(waiter);
        settle(false);
      };
      const cancelTimer = this.clock.after(this.waitMs, withdraw);
      const waiter: Waiter = {
        levels,
        arrival,
        settle,
        cancel: () => {
          cancelTimer();
          signal?.removeEventListener("abort", withdraw);
        },
      };
      signal?.addEventListener("abort", withdraw, { once: true });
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
    const now = this.clock.now();
    levels.forEach((key, level) => {
      const map = this.held[level]!;
      map.set(key, (map.get(key) ?? 0) + 1);
      const marks = this.marks[level]!;
      // Re-inserted, so the map stays in the order the marks were made.
      marks.delete(key);
      marks.set(key, now);
      for (const [oldest, at] of marks) {
        if (marks.size <= this.marksPerLevel && now - at <= this.markMs) break;
        marks.delete(oldest);
      }
    });
  }

  /** When `key` was last given a slot at `level`; -Infinity for no mark. */
  private markOf(level: number, key: string): number {
    const marks = this.marks[level]!;
    const at = marks.get(key);
    if (at === undefined) return -Infinity;
    if (this.clock.now() - at > this.markMs) {
      marks.delete(key);
      return -Infinity;
    }
    return at;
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
      const markA = this.markOf(level, a.levels[level]!);
      const markB = this.markOf(level, b.levels[level]!);
      if (markA !== markB) return markA < markB ? -1 : 1;
    }
    return a.arrival - b.arrival;
  }

  private drop(waiter: Waiter): void {
    const index = this.waiters.indexOf(waiter);
    if (index < 0) return;
    this.waiters.splice(index, 1);
    waiter.cancel();
    waiter.levels.forEach((key, level) => {
      const map = this.waitingAt[level]!;
      const waiting = (map.get(key) ?? 1) - 1;
      if (waiting > 0) map.set(key, waiting);
      else map.delete(key);
    });
  }
}

function argumentsOf(params: unknown, min: number, max = min): unknown[] {
  const p = params === undefined ? [] : params;
  if (!Array.isArray(p) || p.length < min || p.length > max)
    throw invalidParams();
  return p;
}
export function ledgerProtocol(config: LedgerConfig) {
  const policy = config.upgrade;
  return {
    chainId: config.chainId,
    genesisHash: "0x" + config.genesisHash,
    activationHeight: policy?.activationHeight ?? null,
    directSpendHeight: policy?.directSpendHeight ?? null,
    rulesDigest: policy?.rulesDigest ?? null,
    ...(policy?.payoutHeight && {
      payoutHeight: policy.payoutHeight,
      maxPayoutOutputs: Math.max(
        ...signatureSuites
          .filter(({ id }) => config.spendMask & (1 << (id - 1)))
          .map(({ id }) => payoutCapacity(id, policy.payoutWireBytes)),
      ),
      ...(policy.payoutWireBytes && {
        payoutWireBytes: policy.payoutWireBytes,
      }),
    }),
  };
}

type SubmitTransfer = (wire: Buffer, signal: AbortSignal) => Promise<string>;
type ReplicaHealth = {
  role: "replica";
  status: "ok" | "syncing" | "unavailable";
  sourceHeight: string | null;
  verifiedHeight: string | null;
};
async function call(
  store: LedgerStore,
  method: string,
  params: unknown,
  accepted: () => void,
  signal: AbortSignal,
  submit: SubmitTransfer,
) {
  switch (method) {
    case "demos_getSuitePolicy":
      argumentsOf(params, 0);
      return store.suitePolicy();
    case "demos_getProtocol": {
      argumentsOf(params, 0);
      return ledgerProtocol(store.config);
    }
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
      if (
        typeof raw !== "string" ||
        !(
          hasTransferHexLength(raw.length) ||
          (store.config.upgrade && hasUpgradeHexLength(raw.length)) ||
          (store.config.upgrade?.payoutHeight &&
            isPayoutHex(raw, store.config.upgrade.payoutWireBytes))
        )
      )
        throw invalidParams();
      const id = await submit(bytes(raw, (raw.length - 2) / 2), signal);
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
  signal: AbortSignal,
  submit: SubmitTransfer,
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
    const result = await call(store, method, params, accepted, signal, submit);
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
export function ledgerRpc(
  store: LedgerStore,
  {
    readOnly = false,
    submit = (wire, signal) => store.submit(wire, undefined, signal),
    replicaHealth,
  }: {
    readOnly?: boolean;
    submit?: SubmitTransfer;
    replicaHealth?: () => ReplicaHealth;
  } = {},
) {
  const maxBody = ledgerBodyLimit(store.config);
  const bodies = new Slots(
    RPC_BODIES_PER_SOURCE,
    Math.floor((RPC_BODIES * normalBodyBytes) / maxBody),
  );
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
        head = { value: await store.head(), at: performance.now() };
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
      if (performance.now() - head.at > RPC_HEAD_MAX_AGE_MS)
        return Response.json(
          { status: "unavailable" },
          { status: 503, headers: responseHeaders },
        );
      const replica = replicaHealth?.();
      return Response.json(
        {
          status: "ok",
          rpcChainId: hexQuantity(store.config.rpcChainId),
          ...head.value,
          ...replica,
        },
        {
          status: replica && replica.status !== "ok" ? 503 : 200,
          headers: responseHeaders,
        },
      );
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
    let body!: Buffer;
    let input: unknown;
    try {
      body = await readBody(request, maxBody);
      input = parseBody(body);
    } catch (e) {
      if (request.signal.aborted) return new Response(null, { status: 499 });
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
    const answer = async (parsed: unknown, signal: AbortSignal) => {
      if (signal.aborted) return new Response(null, { status: 499 });
      if (Array.isArray(parsed)) {
        const results = [];
        for (const item of parsed) {
          if (signal.aborted) break;
          const r = await reply(
            store,
            item,
            readOnly,
            accepted,
            signal,
            submit,
          );
          if (r !== undefined) results.push(r);
        }
        return results.length
          ? json(results)
          : new Response(null, { status: 204, headers: responseHeaders });
      }
      const result = await reply(
        store,
        parsed,
        readOnly,
        accepted,
        signal,
        submit,
      );
      return result === undefined
        ? new Response(null, { status: 204, headers: responseHeaders })
        : json(result);
    };
    if (
      !(Array.isArray(input) ? input : [input]).some((item) =>
        needsDispatch(item, readOnly),
      )
    )
      return answer(input, request.signal);
    // While it waits, the request holds only its body's bytes.
    input = undefined;
    const levels = [source, aggregate, coarse] as const;
    if (!(await dispatchSlots.acquire(levels, request.signal)))
      return request.signal.aborted
        ? new Response(null, { status: 499 })
        : busyResponse();
    const timerAbort = new AbortController();
    const signal = AbortSignal.any([request.signal, timerAbort.signal]);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = answer(parseBody(body), signal);
      const outcome = await Promise.race([
        work,
        new Promise<undefined>((done) => {
          deadline = setTimeout(() => {
            done(undefined);
            timerAbort.abort();
          }, RPC_DISPATCH_DEADLINE_MS);
        }),
      ]);
      if (request.signal.aborted) return new Response(null, { status: 499 });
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
