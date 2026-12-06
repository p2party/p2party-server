import { LruTable } from "../utils/lruTable";

/** Where a grant request comes from, as admission.ts keys sources. */
export interface GrantSource {
  /** The IPv4 address, or the /64 of an IPv6 address. */
  key: string;
  /** The IPv4 /24 or IPv6 /48 that holds it. */
  aggregate: string;
}

/** The one bucket of every request whose client address cannot be read. */
export const UNREADABLE_SOURCE: GrantSource = Object.freeze({
  key: "unparseable",
  aggregate: "unparseable",
});

export type GrantTake =
  | { taken: true; release(): void }
  | { taken: false; retryAfterSeconds: number };

const HOUR_MS = 3_600_000;
/** Entries each table keeps; the least recently used one goes first. */
const GRANT_SOURCE_ENTRIES = 100_000;

/**
 * Relay grants per network source: a source may take `perSource` grants in
 * any rolling hour, and its IPv4 /24 or IPv6 /48 `perAggregate`, however
 * many accounts, seats, sockets or signing keys it uses. An account is a
 * signing key, and a fresh key is free, so counting per account alone let
 * one address take the operator's whole relay with thirteen keys. A grant
 * counts for its hour even when it is returned early, as the
 * account budgets in grants.ts do.
 *
 * The counts live only in the memory of the process that issues the grants
 * (RelayGrants): no grant row holds an address or anything derived from
 * one. The relay role runs in one process (it is refused with more than one
 * worker), so its counts are whole.
 */
export class GrantSourceLimits {
  private readonly sources: LruTable<number[]>;
  private readonly aggregates: LruTable<number[]>;

  constructor(
    private readonly perSource: number,
    private readonly perAggregate: number,
    private readonly now: () => number = Date.now,
    capacity = GRANT_SOURCE_ENTRIES,
  ) {
    this.sources = new LruTable(capacity);
    this.aggregates = new LruTable(capacity);
  }

  /** The grants of `source` and its aggregate in the last hour, oldest first. */
  private levels(source: GrantSource, now: number): [number[], number[]] {
    const levels: [number[], number[]] = [
      this.sources.use(source.key, () => []),
      this.aggregates.use(source.aggregate, () => []),
    ];
    for (const issued of levels) {
      let drop = 0;
      while (drop < issued.length && issued[drop]! <= now - HOUR_MS) drop++;
      if (drop) issued.splice(0, drop);
    }
    return levels;
  }

  /** Seconds `source` must wait for its next grant; 0 when it may have one. */
  wait(source: GrantSource): number {
    const now = this.now();
    const [own, aggregate] = this.levels(source, now);
    const until = Math.max(
      own.length >= this.perSource ? own[0]! + HOUR_MS : 0,
      aggregate.length >= this.perAggregate ? aggregate[0]! + HOUR_MS : 0,
    );
    return until > now ? Math.max(1, Math.ceil((until - now) / 1000)) : 0;
  }

  /**
   * Count one grant for `source` before it is issued, so that two requests
   * of one source in flight at once cannot both pass; `release` takes it
   * back when no grant was issued after all.
   */
  take(source: GrantSource): GrantTake {
    const retryAfterSeconds = this.wait(source);
    if (retryAfterSeconds > 0) return { taken: false, retryAfterSeconds };
    const at = this.now();
    const levels = this.levels(source, at);
    for (const issued of levels) issued.push(at);
    let released = false;
    return {
      taken: true,
      release: () => {
        if (released) return;
        released = true;
        for (const issued of levels) {
          const index = issued.lastIndexOf(at);
          if (index >= 0) issued.splice(index, 1);
        }
      },
    };
  }
}

/**
 * An address that stands for `source`, for X-Real-IP when a signaling
 * worker asks the relay host's issuer on its client's behalf
 * (door/relayIssuer.ts): the IPv4 address, or the first address of the
 * IPv6 /64, which the issuer keys to the same source and aggregate.
 */
export const sourceAddress = (source: GrantSource): string =>
  source.key.endsWith("::/64") ? source.key.slice(0, -3) : source.key;
