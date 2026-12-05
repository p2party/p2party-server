import { randomUUID } from "node:crypto";

import type { Pool } from "pg";

import { DOOR_LIMITS } from "./protocol";

/**
 * Door state in PostgreSQL's UNLOGGED tables (prisma/migrations/
 * 20261206000000_door_tables and 20261206000100_door_lineage): one
 * authority for every worker and host that shares the database. The unique
 * key on the door's tag settles every race between registrations. A door's
 * instance id is new at every registration that opens or takes over a door,
 * so knocks and admissions bound to an earlier instance are void the moment
 * a door closes, moves or is taken over. The same instance owns the door's
 * next-day row once its holder's worker registered it before midnight
 * (registry.ts, carry): a takeover, a grace and a close act on every row of
 * the instance at once.
 *
 * No statement here carries a locator: only its day tag (tags.ts).
 */

/** Who holds a door: the worker, its host and the holder's socket session. */
export interface DoorHolder {
  worker: string;
  host: string;
  socket: string;
}

export type RegisterOutcome =
  | {
      kind: "opened";
      instance: string;
      /** The door instance this registration took over from a live holder. */
      replaced?: { worker: string; instance: string };
    }
  | { kind: "held"; key: string };

export interface DoorRoute {
  instance: string;
  worker: string;
  host: string;
}

/** How long a holder's worker may go without renewing its rows. */
export const DOOR_HEARTBEAT_MS = 5_000;
/**
 * How long before UTC midnight the holder's worker registers the next day's
 * tag of each door it holds (registry.ts, carry): from then on nobody else
 * can register that tag, so the door never passes through a free state.
 */
export const DOOR_CARRY_MS = 10 * 60_000;
/**
 * How long after UTC midnight the previous day's row of a carried door is
 * kept, still renewed and routed to the same holder: a worker whose clock
 * runs a little behind still computes that day's tag.
 */
export const DOOR_DAY_OVERLAP_MS = 60_000;
/** Rows one batched registration writes per statement. */
const BATCH_ROWS = 1_000;
/** A row not renewed for this long belongs to a worker that died. */
export const DOOR_STALE_MS = 30_000;
/** How long an admission lasts: a relay grant's lifetime (relay/grants.ts). */
const ADMISSION_MS = 900_000;

const interval = (ms: number) => `${String(ms)} milliseconds`;

interface DoorRow {
  instanceId: string;
  holderWorker: string;
  holderSocket: string | null;
  key: string;
  grace: boolean;
  graceOver: boolean;
}

export class DoorStore {
  constructor(private readonly pool: Pool) {}

  /**
   * Register the door `tag` for `holder` under `key` (spec section 2.2):
   *
   * - a free tag is inserted under `lineage`, a new instance unless the
   *   caller carries an instance it already holds: the unique key admits
   *   exactly one of several registrations at once, and the others read the
   *   winner;
   * - a live door under the same key is taken over only with `replace`, the
   *   same socket's own door excepted;
   * - a door in its grace is taken over by the same key at once, by another
   *   key only once the grace is over;
   * - anything else is held, and the key holding it is returned.
   *
   * A takeover is one conditional UPDATE of every row of the instance it
   * read (today's and a carried next-day row), in the state it read (live or
   * in its grace), so it changes nothing if another registration got there
   * first: it then reads again. Whoever held
   * a live door that was taken over is named in `replaced`, so that its
   * worker tells it `doorReplaced`.
   */
  async register(
    tag: Buffer,
    day: number,
    key: string,
    holder: DoorHolder,
    replace: boolean,
    lineage: string = randomUUID(),
  ): Promise<RegisterOutcome> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const inserted = await this.pool.query(
        `INSERT INTO "Door" ("locatorTag", "day", "instanceId", "holderWorker",
           "holderHost", "holderSocket", "key")
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT ("locatorTag") DO NOTHING RETURNING "instanceId"`,
        [tag, day, lineage, holder.worker, holder.host, holder.socket, key],
      );
      if (inserted.rowCount) return { kind: "opened", instance: lineage };
      const { rows } = await this.pool.query<DoorRow>(
        `SELECT "instanceId", "holderWorker", "holderSocket", "key",
           "graceUntil" IS NOT NULL AS grace,
           coalesce("graceUntil" < now(), false) AS "graceOver"
         FROM "Door" WHERE "locatorTag" = $1`,
        [tag],
      );
      const row = rows[0];
      if (!row) continue; // deleted meanwhile: insert again
      if (!row.grace && row.holderSocket === holder.socket && row.key === key)
        return { kind: "opened", instance: row.instanceId };
      const mayTake =
        row.key === key ? row.grace || replace : row.grace && row.graceOver;
      if (!mayTake) return { kind: "held", key: row.key };
      const taken = await this.pool.query(
        `UPDATE "Door" SET "instanceId" = $2, "holderWorker" = $3,
           "holderHost" = $4, "holderSocket" = $5, "key" = $6,
           "since" = now(), "seenAt" = now(), "graceUntil" = NULL
         WHERE "instanceId" = $1 AND ("graceUntil" IS NOT NULL) = $7
           AND ("key" = $6 OR "graceUntil" < now())
         RETURNING "instanceId"`,
        [
          row.instanceId,
          lineage,
          holder.worker,
          holder.host,
          holder.socket,
          key,
          row.grace,
        ],
      );
      if (taken.rowCount)
        return {
          kind: "opened",
          instance: lineage,
          replaced:
            row.grace || row.instanceId === lineage
              ? undefined
              : { worker: row.holderWorker, instance: row.instanceId },
        };
    }
    throw new Error("Door registration did not settle");
  }

  /**
   * Register many free tags at once, each under the instance of the holding
   * it belongs to: the heartbeat's batch for a new day's tags and for doors
   * whose rows were lost (registry.ts). Returns the tags, in hex, that were
   * free and are now registered; a tag that has a row already is left as it
   * is, for register() to settle one by one.
   */
  async registerMany(
    entries: readonly {
      tag: Buffer;
      instance: string;
      socket: string;
      key: string;
    }[],
    day: number,
    worker: string,
    host: string,
  ): Promise<Set<string>> {
    const registered = new Set<string>();
    for (let at = 0; at < entries.length; at += BATCH_ROWS) {
      const batch = entries.slice(at, at + BATCH_ROWS);
      const { rows } = await this.pool.query<{ tag: string }>(
        `INSERT INTO "Door" ("locatorTag", "day", "instanceId", "holderWorker",
           "holderHost", "holderSocket", "key")
         SELECT u.tag, $1, u.instance, $2, $3, u.socket, u.key
         FROM unnest($4::bytea[], $5::uuid[], $6::uuid[], $7::text[])
           AS u(tag, instance, socket, key)
         ON CONFLICT ("locatorTag") DO NOTHING
         RETURNING encode("locatorTag", 'hex') AS tag`,
        [
          day,
          worker,
          host,
          batch.map((entry) => entry.tag),
          batch.map((entry) => entry.instance),
          batch.map((entry) => entry.socket),
          batch.map((entry) => entry.key),
        ],
      );
      for (const row of rows) registered.add(row.tag);
    }
    return registered;
  }

  /**
   * The holder's socket closed: the door keeps its key for the grace, on
   * every row of the instance.
   */
  async startGrace(instance: string): Promise<void> {
    await this.pool.query(
      `UPDATE "Door" SET "holderSocket" = NULL,
         "graceUntil" = now() + $2::interval
       WHERE "instanceId" = $1 AND "graceUntil" IS NULL`,
      [instance, interval(DOOR_LIMITS.graceMs)],
    );
  }

  /** `doorClose`: the door is forgotten at once, key, rows of both days and all. */
  async close(instance: string): Promise<void> {
    await this.pool.query(`DELETE FROM "Door" WHERE "instanceId" = $1`, [
      instance,
    ]);
  }

  /**
   * Renew every row of the live doors `instances` held by this worker (a
   * carried next-day row, and the day before's until the sweep takes it);
   * returns the instances that have no live row of day `day` (a takeover, a
   * sweep or a crash of the database emptied it, or the day turned with
   * nothing carried).
   */
  async heartbeat(
    instances: readonly string[],
    day: number,
  ): Promise<Set<string>> {
    if (instances.length === 0) return new Set();
    const { rows } = await this.pool.query<{
      instanceId: string;
      day: number;
    }>(
      `UPDATE "Door" SET "seenAt" = now()
       WHERE "instanceId" = ANY($1::uuid[]) AND "graceUntil" IS NULL
       RETURNING "instanceId", "day"`,
      [instances],
    );
    const alive = new Set(
      rows.filter((row) => row.day === day).map((row) => row.instanceId),
    );
    return new Set(instances.filter((instance) => !alive.has(instance)));
  }

  /** Where a knock for `tag` goes: the live door's instance and worker. */
  async route(tag: Buffer): Promise<DoorRoute | undefined> {
    const { rows } = await this.pool.query<DoorRoute>(
      `SELECT "instanceId" AS instance, "holderWorker" AS worker,
         "holderHost" AS host
       FROM "Door" WHERE "locatorTag" = $1 AND "graceUntil" IS NULL`,
      [tag],
    );
    return rows[0];
  }

  /** Record a knock; false when its id is in use. */
  async insertKnock(
    knockId: string,
    tag: Buffer,
    instance: string,
    arrivalWorker: string,
    arrivalSocket: string,
  ): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `INSERT INTO "DoorKnock" ("knockId", "locatorTag", "instanceId",
         "arrivalWorker", "arrivalSocket", "state", "expiresAt")
       VALUES ($1, $2, $3, $4, $5, 'open', now() + $6::interval)
       ON CONFLICT ("knockId") DO NOTHING`,
      [
        knockId,
        tag,
        instance,
        arrivalWorker,
        arrivalSocket,
        interval(DOOR_LIMITS.knockMs),
      ],
    );
    return rowCount === 1;
  }

  /**
   * The holder accepts a knock: only while the knock is bound to the door's
   * current, live instance.
   */
  async accept(knockId: string, instance: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE "DoorKnock" k SET "state" = 'accepted'
       WHERE k."knockId" = $1 AND k."instanceId" = $2 AND k."state" = 'open'
         AND EXISTS (SELECT 1 FROM "Door" d WHERE d."instanceId" = $2
                     AND d."graceUntil" IS NULL)`,
      [knockId, instance],
    );
    return rowCount === 1;
  }

  /**
   * A knock ended; forget it. Returns whether it was accepted by a door that
   * still has its instance: only then does a `done` admit the arrival.
   */
  async finishKnock(
    knockId: string,
  ): Promise<{ accepted: boolean; tag: Buffer; instance: string } | undefined> {
    const { rows } = await this.pool.query<{
      accepted: boolean;
      locatorTag: Buffer;
      instanceId: string;
    }>(
      `DELETE FROM "DoorKnock" k WHERE k."knockId" = $1
       RETURNING k."locatorTag", k."instanceId",
         k."state" = 'accepted' AND EXISTS (SELECT 1 FROM "Door" d
           WHERE d."instanceId" = k."instanceId" AND d."graceUntil" IS NULL)
         AS accepted`,
      [knockId],
    );
    const row = rows[0];
    return (
      row && {
        accepted: row.accepted,
        tag: row.locatorTag,
        instance: row.instanceId,
      }
    );
  }

  /** Admit the arrival `socket` to the door instance it was accepted by. */
  async admit(socket: string, tag: Buffer, instance: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO "DoorAdmission" ("socketId", "locatorTag", "instanceId", "expiresAt")
       SELECT $1, $2, $3, now() + $4::interval
       WHERE EXISTS (SELECT 1 FROM "Door" WHERE "instanceId" = $3
                     AND "graceUntil" IS NULL)
       ON CONFLICT ("socketId", "locatorTag") DO UPDATE
         SET "instanceId" = EXCLUDED."instanceId",
             "expiresAt" = EXCLUDED."expiresAt"`,
      [socket, tag, instance, interval(ADMISSION_MS)],
    );
  }

  /** The socket closed: its admissions go. */
  async forgetSocket(socket: string): Promise<void> {
    await this.pool.query(`DELETE FROM "DoorAdmission" WHERE "socketId" = $1`, [
      socket,
    ]);
  }

  /**
   * Whether `socket` may draw on door relay grants, and as what: `holder`
   * while it holds a live door, `arrival` while a live door's holder has
   * accepted it in a knock still open or the door admitted it, as long as
   * that door keeps the same instance (a carried next-day row keeps it).
   * Undefined otherwise. The grants themselves are counted per socket, under
   * an account no table maps to a door (handleDoorMessage.ts).
   */
  async relayRole(socket: string): Promise<"holder" | "arrival" | undefined> {
    const { rows } = await this.pool.query<{ role: "holder" | "arrival" }>(
      `SELECT role FROM (
         SELECT 'holder' AS role FROM "Door" d WHERE d."holderSocket" = $1
         UNION ALL
         SELECT 'arrival' FROM "DoorKnock" k
           JOIN "Door" d ON d."instanceId" = k."instanceId"
           WHERE k."arrivalSocket" = $1 AND k."state" = 'accepted'
             AND k."expiresAt" > now() AND d."graceUntil" IS NULL
         UNION ALL
         SELECT 'arrival' FROM "DoorAdmission" a
           JOIN "Door" d ON d."instanceId" = a."instanceId"
           WHERE a."socketId" = $1 AND a."expiresAt" > now()
             AND d."graceUntil" IS NULL
       ) eligible ORDER BY role DESC LIMIT 1`,
      [socket],
    );
    return rows[0]?.role;
  }

  /** Queue `payload` for a worker on another host and wake it. */
  async signal(target: string, source: string, payload: string): Promise<void> {
    await this.pool.query(
      `WITH queued AS (
         INSERT INTO "DoorSignal" ("targetWorker", "sourceWorker", "payload")
         VALUES ($1, $2, $3) RETURNING 1
       ), commit_setting AS (
         SELECT set_config('synchronous_commit', 'off', true)
       )
       SELECT pg_notify('door_' || $1::text, ''), (SELECT count(*) FROM queued),
         (SELECT count(*) FROM commit_setting)`,
      [target, source, payload],
    );
  }

  /** Take the signals queued for `worker`, oldest first. */
  async drain(
    worker: string,
  ): Promise<{ sourceWorker: string; payload: string }[]> {
    const { rows } = await this.pool.query<{
      sourceWorker: string;
      payload: string;
    }>(
      `WITH taken AS (
         DELETE FROM "DoorSignal" WHERE "targetWorker" = $1
         RETURNING "id", "sourceWorker", "payload"
       ) SELECT "sourceWorker", "payload" FROM taken ORDER BY "id"`,
      [worker],
    );
    return rows;
  }

  /**
   * Remove what has expired: doors of an earlier day, graces that ended,
   * knocks past their minute, admissions past their time or of an instance
   * that is gone, signals nobody drained. A live door whose worker stopped
   * renewing it (the worker died) turns into a grace. Every worker runs it;
   * running it twice changes nothing more.
   */
  async sweep(day: number): Promise<void> {
    await this.pool.query(
      `DELETE FROM "Door" WHERE "day" < $1 OR "graceUntil" < now()`,
      [day],
    );
    await this.pool.query(
      `UPDATE "Door" SET "holderSocket" = NULL,
         "graceUntil" = now() + $1::interval
       WHERE "graceUntil" IS NULL AND "seenAt" < now() - $2::interval`,
      [interval(DOOR_LIMITS.graceMs), interval(DOOR_STALE_MS)],
    );
    await this.pool.query(
      `DELETE FROM "DoorKnock" k WHERE k."expiresAt" < now() - interval '5 seconds'
         OR NOT EXISTS (SELECT 1 FROM "Door" d WHERE d."instanceId" = k."instanceId")`,
    );
    await this.pool.query(
      `DELETE FROM "DoorAdmission" a WHERE a."expiresAt" < now()
         OR NOT EXISTS (SELECT 1 FROM "Door" d WHERE d."instanceId" = a."instanceId")`,
    );
    await this.pool.query(
      `DELETE FROM "DoorSignal" WHERE "createdAt" < now() - interval '60 seconds'`,
    );
  }
}
