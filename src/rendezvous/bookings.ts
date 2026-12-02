import { createHash, createHmac } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { postgresConnection } from "../db/ssl";
import pilot from "../../deploy/rendezvous/pilot.json";
import {
  SeatNotifications,
  meetWaitSeconds,
  seatReadyChannel,
} from "./seatNotifications";
import schema from "./schema.sql" with { type: "text" };

export { pilot };
export const seatCapacity = 8;
const seatBytes = 32 * 1024 * 1024;
const seatRequests = 4096;
// run-store.sh changes both store identities on the 1st and the 15th UTC.
export function rotationPause(now: Date) {
  const y = now.getUTCFullYear(),
    m = now.getUTCMonth(),
    firstHalf = now.getUTCDate() < 15;
  const last = Date.UTC(y, m, firstHalf ? 1 : 15);
  const next = firstHalf ? Date.UTC(y, m, 15) : Date.UTC(y, m + 1, 1);
  return (
    now.getTime() - last < 10000 ||
    next - now.getTime() <=
      (pilot.startWithinSeconds + pilot.seconds + 5) * 1000
  );
}
export const bearerPattern = /^[A-Za-z0-9_-]{43}$/;
export function validBearer(value: string) {
  return (
    bearerPattern.test(value) &&
    Buffer.from(value, "base64url").toString("base64url") === value
  );
}
const digest = (key: string) =>
  createHash("sha256").update(Buffer.from(key, "base64url")).digest();
const derive = (key: string, purpose: string) =>
  createHmac("sha256", Buffer.from(key, "base64url"))
    .update("p2party/rendezvous/access/v1/" + purpose)
    .digest("base64url");
const roles = ["host", "guest"] as const;
const ticket = (seat: string, index: number) => derive(seat, "store/" + index);
export class ServiceError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterSeconds?: number,
    readonly code?: "daily_allowance",
  ) {
    super(message);
  }
}
type Offer = {
  price: number;
  recipient: Buffer | null;
  suite: number | null;
  admitted: boolean;
  used: boolean;
  counted_today: boolean;
  group_claim?: Buffer | null;
  group_done?: boolean;
};
type StoreAccess = {
  endsAt: number;
  tickets: [string, string];
};
type Waiting = { waiting: true; startBy: number };
type Grant = { host: string; guest: string };
type BookingResult = {
  price: number;
  participants?: Grant;
  paymentRequest?: object;
};
export class Bookings {
  readonly pool: Pool;
  private readonly notices: SeatNotifications;
  constructor(
    url: string,
    private readonly sponsoredPerDay = 16,
    private readonly totalPerDay = 32,
    private readonly network: Pick<
      typeof pilot,
      "chainId" | "ledgerGenesis" | "genesisFileSha256"
    > = pilot,
  ) {
    this.pool = new Pool({
      ...postgresConnection(url),
      max: 6,
      connectionTimeoutMillis: 3000,
      statement_timeout: 4000,
      lock_timeout: 3000,
      idle_in_transaction_session_timeout: 5000,
    });
    this.notices = new SeatNotifications(this.pool, seatCapacity);
    this.pool.on("error", () =>
      console.error("Rendezvous database connection interrupted"),
    );
    if (
      !Number.isSafeInteger(sponsoredPerDay) ||
      sponsoredPerDay < 0 ||
      !Number.isSafeInteger(totalPerDay) ||
      totalPerDay < sponsoredPerDay
    )
      throw Error("Invalid daily booking limits");
  }
  async initialize(
    receivers: readonly { commitment: string; suite: number }[] = [],
  ) {
    for (const r of receivers) {
      if (
        !/^0x[0-9a-f]{128}$/.test(r.commitment) ||
        ![1, 2, 3, 4].includes(r.suite)
      )
        throw Error("Invalid operator payment request");
    }
    await this.transaction(async (db) => {
      // Gateways can boot together against a fresh schema. PostgreSQL's
      // IF NOT EXISTS alone doesn't serialize concurrent catalog updates.
      await db.query("SELECT pg_advisory_xact_lock(179246120,0)");
      await db.query(schema);
      for (const r of receivers)
        await db.query(
          "INSERT INTO p2party_rendezvous.receivers(commitment,suite) VALUES($1,$2) ON CONFLICT DO NOTHING",
          [Buffer.from(r.commitment.slice(2), "hex"), r.suite],
        );
    });
  }
  private async requirePaymentLedger(db: PoolClient) {
    const chain = await db
      .query<{ chain_id: Buffer; genesis_hash: Buffer }>(
        "SELECT chain_id,genesis_hash FROM p2party_ledger.chain WHERE singleton",
      )
      .catch(() => undefined);
    if (
      chain?.rowCount !== 1 ||
      "0x" + chain.rows[0].chain_id.toString("hex") !== this.network.chainId ||
      "0x" + chain.rows[0].genesis_hash.toString("hex") !==
        this.network.ledgerGenesis
    )
      throw new ServiceError(
        503,
        "Paid introductions require the pinned Hazel ledger. You can still create a free invitation.",
      );
  }
  private async transaction<T>(op: (db: PoolClient) => Promise<T>) {
    const db = await this.pool.connect();
    let discard = false;
    try {
      await db.query("BEGIN");
      const result = await op(db);
      await db.query("COMMIT");
      return result;
    } catch (e) {
      try {
        await db.query("ROLLBACK");
      } catch {
        discard = true;
      }
      throw e;
    } finally {
      db.release(discard);
    }
  }
  private async admit(
    db: PoolClient,
    id: Buffer,
    key: string,
    price: number,
    alreadyCounted: boolean,
  ) {
    const date = "(now() AT TIME ZONE 'UTC')::date";
    await db.query(
      "DELETE FROM p2party_rendezvous.seats WHERE COALESCE(ends_at,start_by)<=now()",
    );
    const active = await db.query(
      "SELECT COUNT(*)::int AS count, GREATEST(1, CEIL(EXTRACT(EPOCH FROM (MIN(COALESCE(ends_at,start_by))-now()))))::integer AS retry_after FROM p2party_rendezvous.seats",
    );
    if (active.rows[0].count + roles.length > seatCapacity)
      throw new ServiceError(
        429,
        "All introductions are in use. Try again when a place opens.",
        active.rows[0].retry_after,
      );
    if (!alreadyCounted) {
      const day = await db.query(
        `INSERT INTO p2party_rendezvous.days(day,sponsored,admitted) SELECT ${date}, $1::integer,1 WHERE $2::integer>0 AND ($1::integer=0 OR $3::integer>0)
      ON CONFLICT(day) DO UPDATE SET sponsored=p2party_rendezvous.days.sponsored+EXCLUDED.sponsored, admitted=p2party_rendezvous.days.admitted+1
      WHERE p2party_rendezvous.days.admitted<$2 AND ($1=0 OR p2party_rendezvous.days.sponsored<$3) RETURNING day`,
        [price === 0 ? 1 : 0, this.totalPerDay, this.sponsoredPerDay],
      );
      if (!day.rowCount) {
        const reset = await db.query(
          `SELECT CEIL(EXTRACT(EPOCH FROM ((${date} + 1)::timestamp - (now() AT TIME ZONE 'UTC'))))::int AS seconds`,
        );
        throw new ServiceError(
          429,
          "Today's introduction allowance has been used. Try again after midnight UTC.",
          reset.rows[0].seconds,
          "daily_allowance",
        );
      }
    }
    const seats = roles.map((role) => derive(key, role));
    const credits = seats.flatMap((seat) =>
      [0, 1].map((store) => ({
        seat: digest(seat),
        store,
        id: digest(ticket(seat, store)),
      })),
    );
    // A single round trip creates both seats and all four independent store credits.
    await db.query(
      `WITH admitted AS (
      INSERT INTO p2party_rendezvous.seats(id,booking,start_by)
      SELECT seat,$1,now()+$2*interval '1 second' FROM unnest($3::bytea[]) AS ids(seat)
      RETURNING id
    ) INSERT INTO p2party_rendezvous.tickets(id,seat,store,remaining,requests)
      SELECT t.id,t.seat,t.store,$7,$8
      FROM unnest($4::bytea[],$5::bytea[],$6::smallint[]) AS t(id,seat,store)
      JOIN admitted ON admitted.id=t.seat`,
      [
        id,
        pilot.startWithinSeconds,
        seats.map(digest),
        credits.map((t) => t.id),
        credits.map((t) => t.seat),
        credits.map((t) => t.store),
        seatBytes,
        seatRequests,
      ],
    );
    await db.query(
      "UPDATE p2party_rendezvous.bookings SET admitted_at=now() WHERE id=$1 RETURNING pg_notify($2, encode(id,'hex'))",
      [id, seatReadyChannel],
    );
  }
  async reserve(
    key: string,
    price: number,
    maxCharge: number,
    claim?: string,
  ): Promise<BookingResult> {
    if (
      !validBearer(key) ||
      (claim !== undefined && (price !== 0 || !validBearer(claim))) ||
      ![0, pilot.price].includes(price) ||
      !Number.isSafeInteger(maxCharge) ||
      maxCharge < price
    )
      throw new ServiceError(
        400,
        "The price exceeds the approved maximum or the request is invalid.",
      );
    if (rotationPause(new Date()))
      throw new ServiceError(
        503,
        "The stores are rotating their keys. Retry this checkout in a few minutes.",
      );
    return this.transaction(async (db) => {
      // Serialize the short booking decision across gateways. Data traffic never takes this lock.
      await db.query("SELECT pg_advisory_xact_lock(179246120,1)");
      const id = digest(key);
      const found = await db.query<Offer>(
        "SELECT b.price, b.recipient, r.suite,b.used,b.group_claim,b.group_done, (b.admitted_at AT TIME ZONE 'UTC')::date=(now() AT TIME ZONE 'UTC')::date AS counted_today, b.admitted_at IS NOT NULL AS admitted FROM p2party_rendezvous.bookings b LEFT JOIN p2party_rendezvous.receivers r ON r.commitment=b.recipient WHERE b.id=$1",
        [id],
      );
      let offer = found.rows[0];
      if (
        offer &&
        (claim
          ? !offer.group_claim?.equals(digest(claim)) || offer.group_done
          : !!offer.group_claim)
      )
        throw new ServiceError(409, "This introduction is already claimed.");
      if (offer && offer.price !== price)
        throw new ServiceError(
          409,
          "This checkout already has different terms.",
        );
      if (price > 0) await this.requirePaymentLedger(db);
      if (!offer) {
        let recipient: Buffer | null = null,
          suite: number | null = null;
        if (price > 0) {
          const quotes = await db.query(
            "SELECT COUNT(*)::int AS count FROM p2party_rendezvous.bookings WHERE price>0 AND booked_at>now()-interval '1 hour'",
          );
          if (quotes.rows[0].count >= 4)
            throw new ServiceError(
              429,
              "The hourly paid checkout allowance is in use. Try again later.",
            );
          const free = await db.query(
            "SELECT r.commitment,r.suite FROM p2party_rendezvous.receivers r WHERE NOT EXISTS(SELECT 1 FROM p2party_rendezvous.bookings b WHERE b.recipient=r.commitment) AND NOT EXISTS(SELECT 1 FROM p2party_ledger.units u WHERE u.commitment=r.commitment) ORDER BY r.commitment LIMIT 1",
          );
          if (!free.rowCount)
            throw new ServiceError(
              503,
              "The operator has no paid invitations available. Sponsored invitations use a separate allowance.",
            );
          ({ commitment: recipient, suite } = free.rows[0]);
        }
        await db.query(
          "INSERT INTO p2party_rendezvous.bookings(id,price,recipient,group_claim) VALUES($1,$2,$3,$4)",
          [id, price, recipient, claim ? digest(claim) : null],
        );
        offer = {
          price,
          recipient,
          suite,
          admitted: false,
          used: false,
          counted_today: false,
        };
      }
      if (offer.admitted) {
        const live = await db.query(
          "SELECT 1 FROM p2party_rendezvous.seats WHERE booking=$1 AND COALESCE(ends_at,start_by)>now() LIMIT 1",
          [id],
        );
        if (!live.rowCount) {
          if (offer.used || price === 0)
            throw new ServiceError(
              410,
              "This introduction has ended. Create a new invitation.",
            );
          // A paid reservation that neither party activated can be collected later.
          await this.admit(db, id, key, price, offer.counted_today);
        }
      } else {
        if (offer.recipient) {
          const credited = await db.query(
            "SELECT 1 FROM p2party_ledger.units WHERE commitment=$1 AND suite=$2 AND weight=$3 AND created>0",
            [offer.recipient, offer.suite, price],
          );
          if (!credited.rowCount)
            return {
              price,
              paymentRequest: {
                type: "p2party.payment-request",
                version: 2,
                chainId: this.network.chainId,
                genesis: this.network.genesisFileSha256,
                weight: "0x1",
                recipient: {
                  suite: offer.suite,
                  commitment: "0x" + offer.recipient.toString("hex"),
                },
              },
            };
        }
        await this.admit(db, id, key, price, false);
      }
      return {
        price,
        participants: {
          host: derive(key, "host"),
          guest: derive(key, "guest"),
        },
      };
    });
  }
  /** A host can wait for an invited browser without consuming two store seats
   * while the link is being shared. Only the checkout capability can look up
   * this free reservation. No room identifier or participant list is accepted. */
  async findSponsored(key: string, signal?: AbortSignal, wait = false) {
    if (!validBearer(key)) throw new ServiceError(401, "Invalid checkout key.");
    const id = digest(key);
    const lookup = async () => {
      const active = await this.pool.query(
        "SELECT 1 FROM p2party_rendezvous.seats s JOIN p2party_rendezvous.bookings b ON b.id=s.booking WHERE s.booking=$1 AND b.price=0 AND COALESCE(s.ends_at,s.start_by)>now() LIMIT 1",
        [id],
      );
      return active.rowCount
        ? { host: derive(key, "host"), guest: derive(key, "guest") }
        : { waiting: true as const };
    };
    if (!signal) return lookup();
    return this.waitForPair(id, lookup, signal, wait);
  }
  async findGroupOpening(key: string, signal: AbortSignal, wait: boolean) {
    if (!validBearer(key)) throw new ServiceError(401, "Invalid opening.");
    const id = digest(key);
    return this.waitForPair(
      id,
      async () => {
        const row = await this.pool.query(
          "SELECT b.group_claim IS NOT NULL AND NOT b.group_done AND EXISTS(SELECT 1 FROM p2party_rendezvous.seats s WHERE s.booking=b.id AND COALESCE(s.ends_at,s.start_by)>now()) AS available FROM p2party_rendezvous.bookings b WHERE b.id=$1",
          [id],
        );
        if (!row.rowCount) return { waiting: true as const };
        return { available: row.rows[0].available === true };
      },
      signal,
      wait,
    );
  }
  async finishGroupOpening(key: string, claim: unknown) {
    if (!validBearer(key) || typeof claim !== "string" || !validBearer(claim))
      throw new ServiceError(400, "Invalid opening.");
    await this.pool.query(
      "WITH finished AS (UPDATE p2party_rendezvous.bookings SET group_done=true WHERE id=$1 AND group_claim=$2 AND NOT group_done RETURNING id) DELETE FROM p2party_rendezvous.seats AS seat USING finished WHERE seat.booking=finished.id",
      [digest(key), digest(claim)],
    );
  }
  async close() {
    await this.notices.close();
    await this.pool.end();
  }

  async meet(seat: string, signal: AbortSignal, wait: boolean) {
    return this.waitForPair(
      digest(seat),
      () => this.activate(seat, true),
      signal,
      wait,
    );
  }
  private async waitForPair<T extends object>(
    id: Buffer,
    read: () => Promise<T>,
    signal: AbortSignal,
    wait: boolean,
  ) {
    const first = await read();
    if (!("waiting" in first) || first.waiting !== true) return first;
    const hint = { ...first, waitSeconds: meetWaitSeconds };
    if (!wait) return hint;
    const duration =
      "startBy" in first && typeof first.startBy === "number"
        ? Math.max(
            0,
            Math.min(meetWaitSeconds * 1000, first.startBy - Date.now()),
          )
        : meetWaitSeconds * 1000;
    const watch = await this.notices.watch(
      id.toString("hex"),
      signal,
      duration,
    );
    if (!watch) return first;
    try {
      // Subscribe before rechecking so a commit during LISTEN setup cannot be lost.
      const current = await read();
      if (!("waiting" in current) || current.waiting !== true) return current;
      await watch.event;
      signal.throwIfAborted();
      const last = await read();
      return "waiting" in last && last.waiting === true
        ? { ...last, waitSeconds: meetWaitSeconds }
        : last;
    } finally {
      watch.close();
    }
  }

  async activate(seat: string): Promise<StoreAccess>;
  async activate(seat: string, together: true): Promise<StoreAccess | Waiting>;
  async activate(
    seat: string,
    together = false,
  ): Promise<StoreAccess | Waiting> {
    if (!validBearer(seat))
      throw new ServiceError(401, "Invalid invitation pass.");
    const id = digest(seat);
    const expired = () =>
      new ServiceError(
        410,
        "This invitation's time has ended. Ask for a new invitation.",
      );
    return this.transaction(async (db) => {
      // Serialize admission for this booking across gateway processes. Read the
      // seats in a subsequent statement so a concurrent commit is visible.
      const booking = await db.query(
        `SELECT b.id FROM p2party_rendezvous.bookings b
           JOIN p2party_rendezvous.seats s ON s.booking=b.id
          WHERE s.id=$1 FOR UPDATE OF b`,
        [id],
      );
      if (!booking.rowCount) throw expired();
      const bookingId = booking.rows[0].id;
      const seats = await db.query<{
        id: Buffer;
        own: boolean;
        live: boolean;
        ready: boolean;
        start_by: Date;
        ends_at: Date | null;
      }>(
        `SELECT id, id=$2 AS own, COALESCE(ends_at,start_by)>statement_timestamp() AS live,
                ready_at>statement_timestamp()-interval '10 seconds' AS ready, start_by, ends_at
           FROM p2party_rendezvous.seats WHERE booking=$1 FOR UPDATE`,
        [bookingId, id],
      );
      const own = seats.rows.find((s) => s.own);
      const other = seats.rows.find((s) => !s.own);
      if (!own?.live) throw expired();
      let ends = own.ends_at;
      if (!ends) {
        if (together) {
          if (!other?.live) throw expired();
          if (!other.ends_at && !other.ready) {
            await db.query(
              "UPDATE p2party_rendezvous.seats SET ready_at=statement_timestamp() WHERE id=$1",
              [id],
            );
            return { waiting: true, startBy: own.start_by.getTime() };
          }
        }
        // Older clients activate one seat. A newer client joining an active
        // seat can use only its remaining time. Retries never extend a grant.
        const active = await db.query<{ ends_at: Date }>(
          `UPDATE p2party_rendezvous.seats
              SET ends_at=COALESCE(ends_at,$4::timestamptz,statement_timestamp()+$3*interval '1 second')
            WHERE booking=$1 AND ($2::bytea IS NULL OR id=$2) RETURNING ends_at`,
          [
            bookingId,
            together ? null : id,
            pilot.seconds,
            together ? other?.ends_at : null,
          ],
        );
        ends = active.rows[0].ends_at;
        if (other)
          await db.query("SELECT pg_notify($1,$2)", [
            seatReadyChannel,
            other.id.toString("hex"),
          ]);
        await db.query(
          "UPDATE p2party_rendezvous.bookings SET used=true WHERE id=$1 AND NOT used",
          [bookingId],
        );
      }
      return {
        endsAt: ends.getTime(),
        tickets: [ticket(seat, 0), ticket(seat, 1)],
      };
    });
  }
  /** Atomically debit a bounded block before a gateway serves it. On restart
   * unused reserved bytes are discarded. Replica caches cannot overspend. */
  async allot(raw: string, store: number, minBytes: number, minCalls: number) {
    if (!validBearer(raw))
      throw new ServiceError(401, "A valid introduction pass is required.");
    const q = await this.pool.query(
      `WITH active AS (
      SELECT t.id,LEAST(t.remaining,GREATEST($3::int,524288)) AS bytes,LEAST(t.requests,64) AS calls,s.ends_at
      FROM p2party_rendezvous.tickets t JOIN p2party_rendezvous.seats s ON s.id=t.seat
      WHERE t.id=$1 AND t.store=$2 AND s.ends_at>now() AND t.remaining >= $3 AND t.requests >= $4 FOR UPDATE OF t)
      UPDATE p2party_rendezvous.tickets t SET remaining=t.remaining-a.bytes, requests=t.requests-a.calls FROM active a WHERE t.id=a.id RETURNING a.bytes,a.calls,a.ends_at`,
      [digest(raw), store, minBytes, minCalls],
    );
    if (!q.rowCount)
      throw new ServiceError(
        403,
        "The introduction pass expired or used its allowance.",
      );
    const row = q.rows[0];
    return {
      bytes: Number(row.bytes),
      calls: Number(row.calls),
      endsAt: row.ends_at.getTime(),
    };
  }
}
