import { sourceLimitDivisor } from "../signalingWorkers";
import { LruTable } from "../utils/lruTable";
import { DOOR_LIMITS } from "./protocol";

/** Where a knock comes from, as admission.ts keys sources. */
export interface KnockSource {
  /** The IPv4 address, or the /64 of an IPv6 address. */
  key: string;
  /** The IPv4 /24 or IPv6 /48 that holds it. */
  aggregate: string;
}

/** A level's knocks in its current one-minute window, at any door. */
interface Window {
  windowStart: number;
  count: number;
}

/** A level's knocks at one door that ended without a valid answer. */
interface Failures {
  /** When the last admitted knock of this level at this door arrived. */
  lastKnock: number;
  /** When knocks of this level at this door were charged, oldest first. */
  refusals: number[];
}

/** Entries each table keeps; the least recently used one goes first. */
const KNOCK_SOURCE_ENTRIES = 100_000;

export type KnockAdmission =
  { admitted: true } | { admitted: false; retryAfterSeconds: number };

const seconds = (ms: number): number => Math.max(1, Math.ceil(ms / 1000));

/** A door's failure key for one level: never stored or logged. */
const atDoor = (level: string, door: string): string => `${level}\0${door}`;

/**
 * The server's online-guess limits on knocks (spec section 3.3), counted by
 * the worker the knocking socket is on. Each knock tests one guess of the
 * PIN, so:
 *
 * - a source may knock DOOR_LIMITS.knocksPerSourcePerMinute times a minute,
 *   and its /24 or /48 knocksPerAggregatePerMinute times, at any doors;
 * - once `refusalsBeforeBackoff` of a source's knocks at one door were
 *   charged in the last ten minutes, n of them make it wait
 *   500 ms × 2^(n−3), up to five minutes, after its last knock or charge
 *   before each knock at that door;
 * - the same backoff holds for the source's /24 or /48 at that door, its
 *   charges counted like one source's: every source of the aggregate waits
 *   as long as the longer of the two waits, so an aggregate that hands each
 *   knock to a fresh address meets the backoff of one source.
 *
 * Charges are kept per door (security review of 6 December, findings L3
 * and M4): repeated failures cost the source that made them at the door it
 * failed at, not its knocks at other doors, and not arrivals from elsewhere.
 * A hostile holder that refuses every PIN can therefore slow an honest
 * source at its own door only. `door` is the registry's per-process name for
 * the door (registry.ts, tableTag), never a locator or a stored tag.
 *
 * Which endings are charged is the registry's to decide (registry.ts,
 * settleArrival): only knocks that reached a holder and ended without the
 * holder's acceptance on the arrival's account.
 *
 * The counts are this worker's. On the hosted deployment the proxy sends
 * every connection from one /24 or /48 to one worker (Caddyfile.j2), so a
 * source's and its aggregate's counts are whole there; on a shared port the
 * per-minute counts are divided by the workers, as every per-source limit
 * is (admission.ts, sourceLimitDivisor), and a source's charges are counted
 * in each worker that saw them. Fixed one-minute windows, like admission.ts;
 * bounded tables.
 */
export class KnockLimits {
  private readonly sources: LruTable<Window>;
  private readonly aggregates: LruTable<Window>;
  private readonly failures: LruTable<Failures>;
  private readonly perSource: number;
  private readonly perAggregate: number;

  constructor(
    private readonly now: () => number = Date.now,
    capacity = KNOCK_SOURCE_ENTRIES,
    divisor = sourceLimitDivisor(),
  ) {
    this.sources = new LruTable(capacity);
    this.aggregates = new LruTable(capacity);
    this.failures = new LruTable(capacity);
    this.perSource = Math.max(
      1,
      Math.ceil(DOOR_LIMITS.knocksPerSourcePerMinute / divisor),
    );
    this.perAggregate = Math.max(
      1,
      Math.ceil(DOOR_LIMITS.knocksPerAggregatePerMinute / divisor),
    );
  }

  get size(): { sources: number; aggregates: number; failures: number } {
    return {
      sources: this.sources.size,
      aggregates: this.aggregates.size,
      failures: this.failures.size,
    };
  }

  /** The wait a level with `refusals` recent charges keeps between knocks. */
  static backoffMs(refusals: number): number {
    if (refusals < DOOR_LIMITS.refusalsBeforeBackoff) return 0;
    return Math.min(
      DOOR_LIMITS.backoffMaxMs,
      DOOR_LIMITS.backoffBaseMs *
        2 ** (refusals - DOOR_LIMITS.refusalsBeforeBackoff),
    );
  }

  /** The source's and its aggregate's charges at `door`, made if absent. */
  private levels(source: KnockSource, door: string, now: number): Failures[] {
    const fresh = (): Failures => ({ lastKnock: 0, refusals: [] });
    return [
      this.failures.use(atDoor(source.key, door), fresh),
      this.failures.use(atDoor(source.aggregate, door), fresh),
    ].map((level) => {
      this.prune(level, now);
      return level;
    });
  }

  /** Count one knock from `source` at `door`, or say how long it must wait. */
  admit(source: KnockSource, door: string): KnockAdmission {
    const now = this.now();
    const windows = [
      this.sources.use(source.key, () => ({ windowStart: now, count: 0 })),
      this.aggregates.use(source.aggregate, () => ({
        windowStart: now,
        count: 0,
      })),
    ];
    for (const window of windows)
      if (now - window.windowStart >= 60_000) {
        window.windowStart = now;
        window.count = 0;
      }
    const failures = this.levels(source, door, now);
    const after = Math.max(...failures.map(KnockLimits.waitUntil));
    if (now < after)
      return { admitted: false, retryAfterSeconds: seconds(after - now) };
    const [state, aggregate] = windows as [Window, Window];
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
    for (const level of failures) level.lastKnock = now;
    return { admitted: true };
  }

  private static waitUntil(level: Failures): number {
    const wait = KnockLimits.backoffMs(level.refusals.length);
    if (wait === 0) return 0;
    return Math.max(level.lastKnock, level.refusals.at(-1) ?? 0) + wait;
  }

  /**
   * Charge a knock from `source` at `door` that ended without a valid
   * answer, against the source and its aggregate at that door. Returns the
   * charge, for forgive().
   */
  refused(source: KnockSource, door: string): number {
    const now = this.now();
    // Past the point where the wait is at its maximum, more charges change
    // nothing; the lists stay short.
    const cap = DOOR_LIMITS.refusalsBeforeBackoff + 16;
    for (const level of this.levels(source, door, now)) {
      level.refusals.push(now);
      if (level.refusals.length > cap)
        level.refusals.splice(0, level.refusals.length - cap);
    }
    return now;
  }

  /**
   * Take back the charge `at` of `source` at `door`: the knock turned out to
   * have been accepted. A charge already pruned or dropped changes nothing.
   */
  forgive(source: KnockSource, door: string, at: number): void {
    for (const key of [source.key, source.aggregate]) {
      const level = this.failures.peek(atDoor(key, door));
      const index = level?.refusals.lastIndexOf(at) ?? -1;
      if (index >= 0) level!.refusals.splice(index, 1);
    }
  }

  /** Charges counted for `source` at `door` in the window; for tests. */
  refusalsOf(source: KnockSource, door: string): number {
    return this.count(source.key, door);
  }

  /** Charges counted for the aggregate of `source` at `door`; for tests. */
  aggregateRefusalsOf(source: KnockSource, door: string): number {
    return this.count(source.aggregate, door);
  }

  private count(level: string, door: string): number {
    const failures = this.failures.peek(atDoor(level, door));
    if (!failures) return 0;
    this.prune(failures, this.now());
    return failures.refusals.length;
  }

  private prune(level: Failures, now: number): void {
    const from = now - DOOR_LIMITS.refusalWindowMs;
    let drop = 0;
    while (drop < level.refusals.length && level.refusals[drop]! <= from)
      drop++;
    if (drop) level.refusals.splice(0, drop);
  }
}
