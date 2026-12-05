import { createHmac, hkdfSync } from "node:crypto";

/**
 * Door tags: what the database stores in place of a room's locator.
 *
 * tag = HMAC-SHA-512(dayKey, locator), dayKey = HKDF-SHA-512(secret,
 * salt "p2party/door-tag/v1", info "day\0" ‖ the UTC day number, 64 bytes).
 * Every worker that shares the database must hold the same secret
 * (DOOR_TAG_SECRET), so that a knock on one worker finds the door another
 * one registered. The key changes at each UTC midnight: rows of an earlier
 * day no longer match any tag and are swept (store.ts); holders register
 * again under the new day's tag (registry.ts). A database copy therefore
 * names no locator, and without the secret its tags cannot be tested
 * against a guessed one.
 */

const DAY_MS = 86_400_000;

/** The UTC day number of `now`: days since 1970-01-01. */
export const utcDay = (now = Date.now()): number => Math.floor(now / DAY_MS);

/** Milliseconds from `now` to the next UTC midnight. */
export const untilNextDay = (now = Date.now()): number =>
  (utcDay(now) + 1) * DAY_MS - now;

/**
 * The secret door tags derive from: DOOR_TAG_SECRET (at least 32 bytes), or,
 * when it is unset, the database URL, which every worker sharing the door
 * tables holds alike. The second is for development and tests; a deployment
 * sets the first (deploy/ansible, vault_door_tag_secret), so that a copy of
 * the database together with its credentials still cannot test a tag.
 */
export const doorTagSecret = (
  env: NodeJS.ProcessEnv = process.env,
): { secret: Buffer; configured: boolean } => {
  const configured = env.DOOR_TAG_SECRET;
  if (configured !== undefined) {
    if (Buffer.byteLength(configured) < 32 || /[\r\n\0]/.test(configured))
      throw new Error(
        "DOOR_TAG_SECRET must contain at least 32 bytes on one line",
      );
    return { secret: Buffer.from(configured, "utf8"), configured: true };
  }
  return {
    secret: Buffer.from(`p2party/door-tag/database\0${env.DATABASE_URL ?? ""}`),
    configured: false,
  };
};

export class DoorTags {
  private cached?: { day: number; key: Buffer };

  constructor(private readonly secret: Buffer) {}

  /** The tag key of UTC day `day`. */
  dayKey(day: number): Buffer {
    if (this.cached?.day === day) return this.cached.key;
    const key = Buffer.from(
      hkdfSync(
        "sha512",
        this.secret,
        "p2party/door-tag/v1",
        `day\0${String(day)}`,
        64,
      ),
    );
    this.cached = { day, key };
    return key;
  }

  /** The 64-byte tag of `locator` on UTC day `day`. */
  tag(locator: string, day: number): Buffer {
    return createHmac("sha512", this.dayKey(day)).update(locator).digest();
  }
}
