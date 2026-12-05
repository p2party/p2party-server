import { createHmac, hkdfSync } from "node:crypto";

/**
 * Door tags: what the database stores in place of a room's locator.
 *
 * tag = HMAC-SHA-512(dayKey, locator), dayKey = HKDF-SHA-512(secret,
 * salt "p2party/door-tag/v1", info "day\0" ‖ the UTC day number, 64 bytes).
 * Every worker that shares the database must hold the same secret
 * (DOOR_TAG_SECRET), so that a knock on one worker finds the door another
 * one registered. The key changes at each UTC midnight: rows of an earlier
 * day no longer match any tag and are swept (store.ts). Before midnight the
 * holder's worker registers the next day's tag of each door it holds under
 * the same instance (registry.ts, carry), so the door is never free at the
 * turn of the day. A database copy therefore names no locator, and without
 * the secret its tags cannot be tested against a guessed one.
 *
 * Why the day keys are not a forward-secret ratchet (security review of 5
 * December, finding 4). A ratchet, dayKey(d) = HKDF(dayKey(d − 1)) with the
 * older keys erased, protects past tags only if no party keeps anything from
 * which they can be recomputed. Here every worker and every host that shares
 * the database must derive the same day key, and the only thing they share
 * apart from the database is DOOR_TAG_SECRET: a static value from the
 * operator's vault, rendered into every host's environment file at every
 * deploy and read again by every worker that starts or restarts. Whoever can
 * read that value can run the ratchet forward from its start to any day, so
 * erasing the day keys in memory would add nothing. Real forward secrecy
 * needs a mutable key that every worker and host advances in step, that no
 * vault, environment file or database keeps, and that a new or rebuilt host
 * copies from a live one; the hosts share no channel for that but the
 * database, which must not hold it (a copy of the database together with the
 * day key could test every tag of that day). What protects past tags instead:
 * they exist only in the UNLOGGED door tables, which reach no WAL, replica
 * or base backup and are swept the day after; and no logged table holds a
 * door-derived value (relay grants are counted per socket, store.ts and
 * handleDoorMessage.ts).
 */

const DAY_MS = 86_400_000;

/** The UTC day number of `now`: days since 1970-01-01. */
export const utcDay = (now = Date.now()): number => Math.floor(now / DAY_MS);

/** Milliseconds from `now` to the next UTC midnight. */
export const untilNextDay = (now = Date.now()): number =>
  (utcDay(now) + 1) * DAY_MS - now;

/**
 * The secret door tags derive from: DOOR_TAG_SECRET, at least 32 bytes on
 * one line, the same on every worker and host sharing the door tables. It is
 * required wherever the signaling role runs (index.ts checks it before
 * anything starts): there is no fallback, so a copy of the database together
 * with its credentials can never test a tag.
 */
export const doorTagSecret = (env: NodeJS.ProcessEnv = process.env): Buffer => {
  const configured = env.DOOR_TAG_SECRET;
  if (configured === undefined || configured === "")
    throw new Error(
      "DOOR_TAG_SECRET must be set for the signaling role: at least 32 bytes on one line, the same on every worker and host sharing the database",
    );
  if (Buffer.byteLength(configured) < 32 || /[\r\n\0]/.test(configured))
    throw new Error(
      "DOOR_TAG_SECRET must contain at least 32 bytes on one line",
    );
  return Buffer.from(configured, "utf8");
};

export class DoorTags {
  private readonly cached = new Map<number, Buffer>();
  private resolved?: Buffer;

  /** `secret`, or a function that reads it at the first tag. */
  constructor(private readonly secret: Buffer | (() => Buffer)) {}

  /** The tag key of UTC day `day`; today's and tomorrow's stay cached. */
  dayKey(day: number): Buffer {
    let key = this.cached.get(day);
    if (key) return key;
    this.resolved ??=
      typeof this.secret === "function" ? this.secret() : this.secret;
    key = Buffer.from(
      hkdfSync(
        "sha512",
        this.resolved,
        "p2party/door-tag/v1",
        `day\0${String(day)}`,
        64,
      ),
    );
    if (this.cached.size >= 2)
      this.cached.delete(Math.min(...this.cached.keys()));
    this.cached.set(day, key);
    return key;
  }

  /** The 64-byte tag of `locator` on UTC day `day`. */
  tag(locator: string, day: number): Buffer {
    return createHmac("sha512", this.dayKey(day)).update(locator).digest();
  }
}
