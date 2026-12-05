import { DOOR_LIMITS } from "./protocol";

/** Where a knock comes from, as admission.ts keys sources. */
export interface KnockSource {
  /** The IPv4 address, or the /64 of an IPv6 address. */
  key: string;
  /** The IPv4 /24 or IPv6 /48 that holds it. */
  aggregate: string;
}

interface SourceState {
  windowStart: number;
  count: number;
  /** When the source's last admitted knock arrived. */
  lastKnock: number;
  /** When the source's knocks were refused by a holder, oldest first. */
  refusals: number[];
}

interface AggregateState {
  windowStart: number;
  count: number;
}

/** Entries each table keeps; the least recently used one goes first. */
export const KNOCK_SOURCE_ENTRIES = 100_000;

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

/**
 * The server's online-guess limits on knocks (spec section 3.3), counted by
 * the worker the knocking socket is on. Each knock tests one guess of the
 * PIN, so:
 *
 * - a source may knock DOOR_LIMITS.knocksPerSourcePerMinute times a minute,
 *   and its /24 or /48 knocksPerAggregatePerMinute times, at any doors;
 * - once a holder refused `refusalsBeforeBackoff` of a source's knocks in
 *   the last ten minutes, n refusals make it wait 500 ms × 2^(n−3), up to
 *   five minutes, after its last knock or refusal before each knock.
 *
 * On the hosted deployment the proxy sends every connection from one /24 or
 * /48 to one worker, so these counts are whole; with a shared port they are
 * per worker. Fixed one-minute windows, like admission.ts; bounded tables.
 */
export class KnockLimits {
  private readonly sources: LruTable<SourceState>;
  private readonly aggregates: LruTable<AggregateState>;

  constructor(
    private readonly now: () => number = Date.now,
    capacity = KNOCK_SOURCE_ENTRIES,
  ) {
    this.sources = new LruTable(capacity);
    this.aggregates = new LruTable(capacity);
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

  /** Count one knock from `source`, or say how long it must wait. */
  admit(source: KnockSource): KnockAdmission {
    const now = this.now();
    const state = this.sources.use(source.key, () => ({
      windowStart: now,
      count: 0,
      lastKnock: 0,
      refusals: [],
    }));
    const aggregate = this.aggregates.use(source.aggregate, () => ({
      windowStart: now,
      count: 0,
    }));
    if (now - state.windowStart >= 60_000) {
      state.windowStart = now;
      state.count = 0;
    }
    if (now - aggregate.windowStart >= 60_000) {
      aggregate.windowStart = now;
      aggregate.count = 0;
    }
    this.prune(state, now);
    const wait = KnockLimits.backoffMs(state.refusals.length);
    if (wait > 0) {
      const after =
        Math.max(state.lastKnock, state.refusals.at(-1) ?? 0) + wait;
      if (now < after)
        return { admitted: false, retryAfterSeconds: seconds(after - now) };
    }
    if (state.count >= DOOR_LIMITS.knocksPerSourcePerMinute)
      return {
        admitted: false,
        retryAfterSeconds: seconds(state.windowStart + 60_000 - now),
      };
    if (aggregate.count >= DOOR_LIMITS.knocksPerAggregatePerMinute)
      return {
        admitted: false,
        retryAfterSeconds: seconds(aggregate.windowStart + 60_000 - now),
      };
    state.count++;
    aggregate.count++;
    state.lastKnock = now;
    return { admitted: true };
  }

  /** A holder refused a knock from `source` (`doorEnd {refused}`). */
  refused(source: KnockSource): void {
    const now = this.now();
    const state = this.sources.use(source.key, () => ({
      windowStart: now,
      count: 0,
      lastKnock: 0,
      refusals: [],
    }));
    this.prune(state, now);
    state.refusals.push(now);
    // Past the point where the wait is at its maximum, more refusals change
    // nothing; the list stays short.
    const cap = DOOR_LIMITS.refusalsBeforeBackoff + 16;
    if (state.refusals.length > cap)
      state.refusals.splice(0, state.refusals.length - cap);
  }

  /** Refusals counted for `source` in the window; for tests. */
  refusalsOf(source: KnockSource): number {
    const state = this.sources.peek(source.key);
    if (!state) return 0;
    this.prune(state, this.now());
    return state.refusals.length;
  }

  private prune(state: SourceState, now: number): void {
    const from = now - DOOR_LIMITS.refusalWindowMs;
    let drop = 0;
    while (drop < state.refusals.length && state.refusals[drop]! <= from)
      drop++;
    if (drop) state.refusals.splice(0, drop);
  }
}
