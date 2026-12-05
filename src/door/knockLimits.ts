import { sourceLimitDivisor } from "../signalingWorkers";
import { DOOR_LIMITS } from "./protocol";

/** Where a knock comes from, as admission.ts keys sources. */
export interface KnockSource {
  /** The IPv4 address, or the /64 of an IPv6 address. */
  key: string;
  /** The IPv4 /24 or IPv6 /48 that holds it. */
  aggregate: string;
}

interface LevelState {
  windowStart: number;
  count: number;
  /** When the last admitted knock of this level arrived. */
  lastKnock: number;
  /** When knocks of this level were charged as refusals, oldest first. */
  refusals: number[];
}

/** Entries each table keeps; the least recently used one goes first. */
const KNOCK_SOURCE_ENTRIES = 100_000;

/**
 * How many sources one aggregate is worth: the ratio of its knocks a minute
 * to a source's (60 to 10). An aggregate's refusals are counted in units of
 * this many, so a /48 that hands each knock to a fresh /64 meets the same
 * backoff as six sources sharing its budget, never as 65,536 fresh ones.
 */
const AGGREGATE_SOURCES =
  DOOR_LIMITS.knocksPerAggregatePerMinute /
  DOOR_LIMITS.knocksPerSourcePerMinute;

/** A Map in least-recently-used order, bounded at `capacity` entries. */
class LruTable<V> {
  private readonly entries = new Map<string, V>();
  constructor(private readonly capacity: number) {}
  get size(): number {
    return this.entries.size;
  }
  use(key: string, create: () => V): V {
    let value = this.entries.get(key);
    if (value === undefined) {
      if (this.entries.size >= this.capacity) {
        const oldest = this.entries.keys().next();
        if (!oldest.done) this.entries.delete(oldest.value);
      }
      value = create();
    } else this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }
  peek(key: string): V | undefined {
    return this.entries.get(key);
  }
}

export type KnockAdmission =
  { admitted: true } | { admitted: false; retryAfterSeconds: number };

const seconds = (ms: number): number => Math.max(1, Math.ceil(ms / 1000));

const fresh = (now: number): LevelState => ({
  windowStart: now,
  count: 0,
  lastKnock: 0,
  refusals: [],
});

/**
 * The server's online-guess limits on knocks (spec section 3.3), counted by
 * the worker the knocking socket is on. Each knock tests one guess of the
 * PIN, so:
 *
 * - a source may knock DOOR_LIMITS.knocksPerSourcePerMinute times a minute,
 *   and its /24 or /48 knocksPerAggregatePerMinute times, at any doors;
 * - once `refusalsBeforeBackoff` of a source's knocks were charged as
 *   refusals in the last ten minutes, n of them make it wait
 *   500 ms × 2^(n−3), up to five minutes, after its last knock or refusal
 *   before each knock;
 * - the same backoff holds for the source's aggregate, with its refusals
 *   counted in units of AGGREGATE_SOURCES: every source of an aggregate
 *   waits as long as the longer of the two waits.
 *
 * Which endings are charged is the registry's to decide (registry.ts,
 * settleArrival): only knocks that reached a holder and ended without the
 * holder's acceptance, for a reason of the arrival's side or a refused PIN.
 *
 * The counts are this worker's. On the hosted deployment the proxy sends
 * every connection from one /24 or /48 to one worker (Caddyfile.j2), so a
 * source's and its aggregate's counts are whole there; on a shared port the
 * per-minute counts are divided by the workers, as every per-source limit
 * is (admission.ts, sourceLimitDivisor), and a source's refusals are counted
 * in each worker that saw them. Fixed one-minute windows, like admission.ts;
 * bounded tables.
 */
export class KnockLimits {
  private readonly sources: LruTable<LevelState>;
  private readonly aggregates: LruTable<LevelState>;
  private readonly perSource: number;
  private readonly perAggregate: number;

  constructor(
    private readonly now: () => number = Date.now,
    capacity = KNOCK_SOURCE_ENTRIES,
    divisor = sourceLimitDivisor(),
  ) {
    this.sources = new LruTable(capacity);
    this.aggregates = new LruTable(capacity);
    this.perSource = Math.max(
      1,
      Math.ceil(DOOR_LIMITS.knocksPerSourcePerMinute / divisor),
    );
    this.perAggregate = Math.max(
      1,
      Math.ceil(DOOR_LIMITS.knocksPerAggregatePerMinute / divisor),
    );
  }

  get size(): { sources: number; aggregates: number } {
    return { sources: this.sources.size, aggregates: this.aggregates.size };
  }

  /** The wait a source with `refusals` recent refusals keeps between knocks. */
  static backoffMs(refusals: number): number {
    if (refusals < DOOR_LIMITS.refusalsBeforeBackoff) return 0;
    return Math.min(
      DOOR_LIMITS.backoffMaxMs,
      DOOR_LIMITS.backoffBaseMs *
        2 ** (refusals - DOOR_LIMITS.refusalsBeforeBackoff),
    );
  }

  /** The wait an aggregate with `refusals` recent refusals keeps. */
  static aggregateBackoffMs(refusals: number): number {
    return KnockLimits.backoffMs(Math.floor(refusals / AGGREGATE_SOURCES));
  }

  /** Count one knock from `source`, or say how long it must wait. */
  admit(source: KnockSource): KnockAdmission {
    const now = this.now();
    const state = this.sources.use(source.key, () => fresh(now));
    const aggregate = this.aggregates.use(source.aggregate, () => fresh(now));
    for (const level of [state, aggregate]) {
      if (now - level.windowStart >= 60_000) {
        level.windowStart = now;
        level.count = 0;
      }
      this.prune(level, now);
    }
    const after = Math.max(
      KnockLimits.waitUntil(
        state,
        KnockLimits.backoffMs(state.refusals.length),
      ),
      KnockLimits.waitUntil(
        aggregate,
        KnockLimits.aggregateBackoffMs(aggregate.refusals.length),
      ),
    );
    if (now < after)
      return { admitted: false, retryAfterSeconds: seconds(after - now) };
    if (state.count >= this.perSource)
      return {
        admitted: false,
        retryAfterSeconds: seconds(state.windowStart + 60_000 - now),
      };
    if (aggregate.count >= this.perAggregate)
      return {
        admitted: false,
        retryAfterSeconds: seconds(aggregate.windowStart + 60_000 - now),
      };
    state.count++;
    aggregate.count++;
    state.lastKnock = now;
    aggregate.lastKnock = now;
    return { admitted: true };
  }

  private static waitUntil(level: LevelState, wait: number): number {
    if (wait === 0) return 0;
    return Math.max(level.lastKnock, level.refusals.at(-1) ?? 0) + wait;
  }

  /**
   * Charge a knock from `source` as a refused guess, against the source and
   * its aggregate. Returns the charge, for forgive().
   */
  refused(source: KnockSource): number {
    const now = this.now();
    const state = this.sources.use(source.key, () => fresh(now));
    const aggregate = this.aggregates.use(source.aggregate, () => fresh(now));
    // Past the point where the wait is at its maximum, more refusals change
    // nothing; the lists stay short.
    const cap = DOOR_LIMITS.refusalsBeforeBackoff + 16;
    for (const [level, most] of [
      [state, cap],
      [aggregate, cap * AGGREGATE_SOURCES],
    ] as const) {
      this.prune(level, now);
      level.refusals.push(now);
      if (level.refusals.length > most)
        level.refusals.splice(0, level.refusals.length - most);
    }
    return now;
  }

  /**
   * Take back the charge `at` of `source`: the knock turned out to have been
   * accepted. A charge already pruned or dropped changes nothing.
   */
  forgive(source: KnockSource, at: number): void {
    for (const level of [
      this.sources.peek(source.key),
      this.aggregates.peek(source.aggregate),
    ]) {
      const index = level?.refusals.lastIndexOf(at) ?? -1;
      if (index >= 0) level!.refusals.splice(index, 1);
    }
  }

  /** Refusals counted for `source` in the window; for tests. */
  refusalsOf(source: KnockSource): number {
    const state = this.sources.peek(source.key);
    if (!state) return 0;
    this.prune(state, this.now());
    return state.refusals.length;
  }

  /** Refusals counted for the aggregate of `source`; for tests. */
  aggregateRefusalsOf(source: KnockSource): number {
    const aggregate = this.aggregates.peek(source.aggregate);
    if (!aggregate) return 0;
    this.prune(aggregate, this.now());
    return aggregate.refusals.length;
  }

  private prune(level: LevelState, now: number): void {
    const from = now - DOOR_LIMITS.refusalWindowMs;
    let drop = 0;
    while (drop < level.refusals.length && level.refusals[drop]! <= from)
      drop++;
    if (drop) level.refusals.splice(0, drop);
  }
}
