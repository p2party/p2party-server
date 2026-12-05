import { randomUUID } from "node:crypto";

import type { Pool } from "pg";

import { DOOR_LIMITS } from "./protocol";

/**
 * Door state in PostgreSQL's UNLOGGED tables (prisma/migrations/
 * 20261206000000_door_tables and 20261206000100_door_lineage): one
 * authority for every worker and host that shares the database. The unique
 * key on the door's tag settles every race between registrations. A door's
 * instance id is new at every registration that opens or takes over a door,
 * so knocks bound to an earlier instance are void the moment a door closes,
 * moves or is taken over. The same instance owns the door's next-day row
 * once its holder's worker registered it before midnight (registry.ts,
 * carry): a takeover, a grace and a close act on every row of the instance
 * at once. An arrival's admission is not here: it belongs to the arrival's
 * socket, in its worker's memory (registry.ts, admitted).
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
   * still has its instance: only then does a `done` admit the arrival
   * (registry.ts, settleArrival).
   */
  async finishKnock(knockId: string): Promise<boolean> {
    const { rows } = await this.pool.query<{ accepted: boolean }>(
      `DELETE FROM "DoorKnock" k WHERE k."knockId" = $1
       RETURNING k."state" = 'accepted' AND EXISTS (SELECT 1 FROM "Door" d
         WHERE d."instanceId" = k."instanceId" AND d."graceUntil" IS NULL)
         AS accepted`,
      [knockId],
    );
    return rows[0]?.accepted === true;
  }

  /**
   * What the door table says of `socket`'s relay eligibility: `arrival`
   * while a live door's holder has accepted it in a knock still open, and
   * `holder` while a live door it holds has such a knock, as long as that
   * door keeps the instance the knock read (a carried next-day row keeps
   * it). A door with nobody entering gives its holder nothing (security
   * review of 6 December, H1). Undefined otherwise. An arrival admitted by a
   * knock that ended with `done` is eligible on its worker's word, not the
   * table's (registry.ts, relayRole).
   */
  async relayRole(socket: string): Promise<"holder" | "arrival" | undefined> {
    const { rows } = await this.pool.query<{ role: "holder" | "arrival" }>(
      `SELECT role FROM (
         SELECT CASE WHEN d."holderSocket" = $1 THEN 'holder' ELSE 'arrival'
           END AS role
         FROM "DoorKnock" k JOIN "Door" d ON d."instanceId" = k."instanceId"
         WHERE (k."arrivalSocket" = $1 OR d."holderSocket" = $1)
           AND k."state" = 'accepted' AND k."expiresAt" > now()
           AND d."graceUntil" IS NULL
       ) eligible ORDER BY role DESC LIMIT 1`,
      [socket],
    );
    return rows[0]?.role;
  }

  /**
   * PostgreSQL's clock, in milliseconds since the epoch: the door's clock
   * for every worker sharing the table (clock.ts).
   */
  async databaseTime(): Promise<number> {
    const { rows } = await this.pool.query<{ now: string }>(
      `SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now`,
    );
    return Number(rows[0]!.now);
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
   * Remove what has expired: doors of a day before `day`, graces that ended,
   * knocks past their minute or of an instance that is gone, signals nobody
   * drained. A live door whose worker stopped renewing it (the worker died)
   * turns into a grace. Every worker runs it; running it twice changes
   * nothing more. `day` is the door clock's day DOOR_DAY_OVERLAP_MS ago
   * (registry.ts, tick), and the door clock is PostgreSQL's (clock.ts): a
   * worker whose own clock runs ahead cannot sweep the day before early and
   * free its tags for another key while the others still knock with them.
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
      `DELETE FROM "DoorSignal" WHERE "createdAt" < now() - interval '60 seconds'`,
    );
  }
}
