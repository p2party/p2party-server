import {
  AdmissionWork,
  occupancyDifficulty,
  type WorkSolution,
} from "../admission/work";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { inTransaction } from "../db/transaction";
import { startPeriodicCleanup } from "../db/periodicCleanup";
import { pruneTextBoard } from "./textBoard";
import {
  validBearer,
  bookingBearerDigest as digest,
  bookingAccess as derive,
} from "./bearer";
export { bearerPattern, validBearer } from "./bearer";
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
const defaultSeatCapacity = 8;
export function seatsForUplink(bitsPerSecond: string | undefined) {
  if (bitsPerSecond === undefined) return defaultSeatCapacity;
  const compactWindowBytes = 141_296;
  const bitsPerSeat =
    compactWindowBytes * pilot.stores.length * 8 * (1000 / pilot.windowMs);
  const bitsPerPair = bitsPerSeat * pilot.participants;
  const budget = Number(bitsPerSecond);
  if (
    !/^[1-9]\d*$/.test(bitsPerSecond) ||
    !Number.isSafeInteger(budget) ||
    budget < bitsPerPair
  )
    throw Error(
      "The introduction uplink budget must support at least one pair",
    );
  return 2 * Math.floor(budget / bitsPerPair);
}
export type SplitRole = "primary" | "secondary";
type SponsoredProof = WorkSolution & { retry?: string };
const seatBytes = 32 * 1024 * 1024;
const seatRequests = 4096;
// The hosted store changes both identities on the 1st and the 15th UTC.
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
const roles = ["host", "guest"] as const;
const ticket = (seat: string, index: number) => derive(seat, "store/" + index);
export class ServiceError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterSeconds?: number,
    readonly code?: "capacity" | "puzzle_required",
    readonly details?: Record<string, unknown>,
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
  group_claim?: Buffer | null;
  group_done?: boolean;
  split_role?: SplitRole | null;
};
type StoreAccess = {
  endsAt: number;
  tickets: string[];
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
  private work!: AdmissionWork;
  private seatKey!: Buffer;
  readonly capacity: number;
  readonly paidEnabled: boolean;
  private readonly baseBits: number;
  private readonly schemaOwner?: string;
  private stopCleanup?: () => Promise<void>;
  constructor(
    url: string,
    options: {
      capacity?: number;
      baseBits?: number;
      paid?: boolean;
      schemaOwner?: string;
    } = {},
    private readonly network: Pick<
      typeof pilot,
      "chainId" | "ledgerGenesis" | "genesisFileSha256"
    > = pilot,
  ) {
    this.paidEnabled = options.paid ?? true;
    this.schemaOwner = options.schemaOwner;
    this.capacity = options.capacity ?? defaultSeatCapacity;
    this.baseBits = options.baseBits ?? 19;
    if (
      !Number.isSafeInteger(this.capacity) ||
      this.capacity < 2 ||
      this.capacity % 2 !== 0 ||
      !Number.isInteger(this.baseBits) ||
      this.baseBits < 1 ||
      this.baseBits > 20
    )
      throw Error("Invalid introduction admission settings");
    this.pool = new Pool({
      ...postgresConnection(url),
      max: 6,
      connectionTimeoutMillis: 3000,
      statement_timeout: 4000,
      lock_timeout: 3000,
      idle_in_transaction_session_timeout: 5000,
    });
    this.notices = new SeatNotifications(this.pool, this.capacity);
    this.pool.on("error", () =>
      console.error("Rendezvous database connection interrupted"),
    );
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
    const secret = await inTransaction(this.pool, async (db) => {
      // Gateways can boot together against a fresh schema. PostgreSQL's
      // IF NOT EXISTS alone doesn't serialize concurrent catalog updates.
      await db.query("SELECT pg_advisory_xact_lock(179246120,0)");
      // All booking workers must create tables under the same schema owner.
      // PostgreSQL verifies membership and restores the login role at commit.
      if (this.schemaOwner)
        await db.query("SELECT set_config('role',$1,true)", [this.schemaOwner]);
      await db.query(schema);
      if (this.paidEnabled) {
        const outstanding =
          await db.query(`SELECT 1 FROM p2party_rendezvous.bookings b
          WHERE b.price>0 AND octet_length(b.id)=32 AND (NOT b.used OR EXISTS (
            SELECT 1 FROM p2party_rendezvous.seats s WHERE s.booking=b.id
            AND COALESCE(s.ends_at,s.start_by)>statement_timestamp())) LIMIT 1`);
        if (outstanding.rowCount)
          throw Error(
            "Settle outstanding v1 paid checkouts before enabling paid introductions with this release.",
          );
      }
      await db.query(
        "INSERT INTO p2party_rendezvous.admission_key(singleton,secret) VALUES(true,$1) ON CONFLICT DO NOTHING",
        [randomBytes(64)],
      );
      const {
        rows: [{ secret }],
      } = await db.query<{ secret: Buffer }>(
        "SELECT secret FROM p2party_rendezvous.admission_key WHERE singleton",
      );
      for (const r of receivers)
        await db.query(
          "INSERT INTO p2party_rendezvous.receivers(commitment,suite) VALUES($1,$2) ON CONFLICT DO NOTHING",
          [Buffer.from(r.commitment.slice(2), "hex"), r.suite],
        );
      return secret;
    });
    this.work = new AdmissionWork(
      secret.toString("hex"),
      "sponsored-introduction",
    );
    this.seatKey = createHmac("sha512", secret)
      .update("p2party/rendezvous/split-seat-key/v1")
      .digest();
    this.stopCleanup ??= startPeriodicCleanup(
      async () => {
        await this.pruneSponsoredBookings();
        await pruneTextBoard(this.pool);
      },
      () => console.error("Rendezvous cleanup failed"),
    );
  }

  async pruneSponsoredBookings() {
    // Hosts examine the current and previous opening windows. Keep the claim
    // through both windows and one full lease so a lost reply can be retried.
    // Paid bookings keep the buyer's right to redeem an outstanding quote.
    const retainSeconds = 2 * pilot.startWithinSeconds + pilot.seconds;
    await inTransaction(this.pool, async (db) => {
      const lock = await db.query(
        "SELECT pg_try_advisory_xact_lock(179246120,1) AS acquired",
      );
      if (!lock.rows[0].acquired) return;
      const expired = await db.query<{ id: Buffer }>(
        `SELECT b.id FROM p2party_rendezvous.bookings b WHERE b.price=0
         AND b.booked_at < now() - $1 * interval '1 second'
         AND NOT EXISTS (SELECT FROM p2party_rendezvous.seats s WHERE s.booking=b.id
                         AND COALESCE(s.ends_at,s.start_by)>now())
         ORDER BY b.booked_at LIMIT 1024 FOR UPDATE`,
        [retainSeconds],
      );
      if (!expired.rowCount) return;
      const ids = expired.rows.map((row) => row.id);
      await db.query(
        "DELETE FROM p2party_rendezvous.seats WHERE booking=ANY($1::bytea[])",
        [ids],
      );
      await db.query(
        "DELETE FROM p2party_rendezvous.bookings WHERE id=ANY($1::bytea[])",
        [ids],
      );
    });
  }

  private participants(key: string, split?: SplitRole | null): Grant {
    // Separate operators cannot derive one another’s credentials, even when a
    // caller accidentally presents the same checkout bearer at both origins.
    const local = split
      ? createHmac("sha512", this.seatKey)
          .update(split + "\0")
          .update(Buffer.from(key, "base64url"))
          .digest()
          .subarray(0, 32)
          .toString("base64url")
      : key;
    return {
      host: derive(local, "host"),
      guest: derive(local, "guest"),
    };
  }
  private async requirePaymentLedger(db: PoolClient) {
    if (!this.paidEnabled)
      throw new ServiceError(
        503,
        "Paid introductions are disabled on this server. You can still create a free invitation.",
      );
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
        "Paid introductions require the pinned testnet ledger. You can still create a free invitation.",
      );
  }
  private async availability(db: PoolClient | Pool) {
    const {
      rows: [state],
    } = await db.query<{ count: number; now: Date; retry_after: number }>(
      `SELECT COUNT(*)::int AS count, statement_timestamp() AS now,
        GREATEST(1, CEIL(EXTRACT(EPOCH FROM (MIN(COALESCE(ends_at,start_by))-statement_timestamp()))))::integer AS retry_after
        FROM p2party_rendezvous.seats WHERE COALESCE(ends_at,start_by)>statement_timestamp()`,
    );
    return state;
  }
  private async checkAdmission(
    db: PoolClient | Pool,
    sponsored?: { binding: string; solution?: SponsoredProof },
  ) {
    const state = await this.availability(db);
    const now = state.now.getTime();
    const verified =
      sponsored?.solution &&
      this.work.verify("sponsored", sponsored.binding, sponsored.solution);
    const live =
      verified &&
      Math.max(
        verified.expiresAt,
        this.work.retryExpiry(verified.id, sponsored?.solution?.retry),
      ) > now;
    if (state.count + roles.length > this.capacity) {
      // Include time to make the round trip after Retry-After. If the service is
      // still full, a timely retry can renew the same proof again.
      const retry =
        verified && live
          ? this.work.retryReceipt(
              verified.id,
              now + 1000 * state.retry_after + 30_000,
            )
          : undefined;
      throw new ServiceError(
        429,
        "All introductions are in use. Try again when a place opens.",
        // A guest can finish an opening well before the seats expire. Recheck
        // on the normal rendezvous interval while retaining the proof above.
        sponsored
          ? Math.min(state.retry_after, meetWaitSeconds)
          : state.retry_after,
        "capacity",
        retry ? { retry } : undefined,
      );
    }
    if (sponsored && !live)
      throw new ServiceError(
        428,
        "Solve the introduction puzzle and retry this checkout.",
        undefined,
        "puzzle_required",
        this.work.issue(
          "sponsored",
          sponsored.binding,
          occupancyDifficulty(this.baseBits, state.count, this.capacity),
          now,
        ),
      );
  }
  private async admit(
    db: PoolClient,
    id: Buffer,
    key: string,
    split: SplitRole | undefined,
    ready: string[],
  ) {
    await db.query(
      "DELETE FROM p2party_rendezvous.seats WHERE COALESCE(ends_at,start_by)<=statement_timestamp()",
    );
    const passes = this.participants(key, split);
    const seats = roles.map((role) => passes[role]);
    const stores = split ? [0] : [0, 1];
    const credits = seats.flatMap((seat) =>
      stores.map((store) => ({
        seat: digest(seat),
        store,
        id: digest(ticket(seat, store)),
      })),
    );
    // Insert both seats and the credits for the stores this operator will serve.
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
        seats.map((seat) => digest(seat)),
        credits.map((t) => t.id),
        credits.map((t) => t.seat),
        credits.map((t) => t.store),
        seatBytes,
        seatRequests,
      ],
    );
    await db.query(
      "UPDATE p2party_rendezvous.bookings SET admitted_at=now() WHERE id=$1",
      [id],
    );
    ready.push(id.toString("hex"));
  }
  /**
   * Wake the requests waiting on these bookings or seats, once the
   * transaction that changed them has committed (seatNotifications.ts).
   *
   * In its own transaction, committed asynchronously: PostgreSQL serializes
   * the commits of notifying transactions together with their WAL flush, so a
   * notification sent from the booking's own transaction held every gateway's
   * and every signaling worker's notifying commit behind that flush (about
   * 230 notifying commits a second with real flushes, against 26,000 to
   * 30,000 committed asynchronously; 2026-12-04 scalability report). Nothing
   * durable is written here: the seats and bookings committed synchronously
   * before. A crash can lose this notification, which costs a waiting request
   * its wake-up: it reads the same committed state at its next poll. A failed
   * notification is dropped for the same reason.
   */
  private async notifyReady(ready: readonly string[]) {
    if (ready.length === 0) return;
    await this.pool
      .query(
        "SELECT set_config('synchronous_commit','off',true), pg_notify($1, ready) FROM unnest($2::text[]) AS ready",
        [seatReadyChannel, ready],
      )
      .catch(() => undefined);
  }
  async reserve(
    key: string,
    price: number,
    maxCharge: number,
    claim?: string,
    solution?: SponsoredProof,
    splitRole?: SplitRole,
  ): Promise<BookingResult> {
    if (
      !validBearer(key) ||
      (splitRole !== undefined &&
        (price !== 0 ||
          !claim ||
          !["primary", "secondary"].includes(splitRole))) ||
      (solution !== undefined && price !== 0) ||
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
    const id = digest(key);
    const binding = createHash("sha512")
      .update(
        JSON.stringify([
          key,
          price,
          maxCharge,
          claim ?? null,
          ...(splitRole ? [splitRole] : []),
        ]),
      )
      .digest("hex");
    const sponsored = price === 0 ? { binding, solution } : undefined;
    // Anonymous challenge requests need a read of the shared occupancy, not a
    // checkout row or a place in the serialized redemption queue.
    if (sponsored && !solution) {
      const existing = await this.pool.query(
        "SELECT 1 FROM p2party_rendezvous.bookings WHERE id=$1",
        [id],
      );
      if (!existing.rowCount) await this.checkAdmission(this.pool, sponsored);
    }
    const ready: string[] = [];
    const result = await inTransaction(this.pool, async (db) => {
      // Serialize the short booking decision across gateways. Data traffic never takes this lock.
      await db.query("SELECT pg_advisory_xact_lock(179246120,1)");
      const found = await db.query<Offer>(
        "SELECT b.price, b.recipient, r.suite,b.used,b.group_claim,b.group_done,b.split_role, b.admitted_at IS NOT NULL AS admitted FROM p2party_rendezvous.bookings b LEFT JOIN p2party_rendezvous.receivers r ON r.commitment=b.recipient WHERE b.id=$1",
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
      if (
        offer &&
        (offer.price !== price || (offer.split_role ?? undefined) !== splitRole)
      )
        throw new ServiceError(
          409,
          "This checkout already has different terms.",
        );
      if (price > 0) await this.requirePaymentLedger(db);
      if (sponsored && !offer?.admitted)
        await this.checkAdmission(db, sponsored);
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
              "The operator has no paid invitations available. Choose a sponsored invitation instead.",
            );
          ({ commitment: recipient, suite } = free.rows[0]);
        }
        await db.query(
          "INSERT INTO p2party_rendezvous.bookings(id,price,recipient,group_claim,split_role) VALUES($1,$2,$3,$4,$5)",
          [
            id,
            price,
            recipient,
            claim ? digest(claim) : null,
            splitRole ?? null,
          ],
        );
        offer = {
          price,
          recipient,
          suite,
          admitted: false,
          used: false,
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
          await this.checkAdmission(db);
          await this.admit(db, id, key, splitRole, ready);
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
        if (!sponsored) await this.checkAdmission(db);
        await this.admit(db, id, key, splitRole, ready);
      }
      return {
        price,
        participants: this.participants(key, splitRole),
      };
    });
    await this.notifyReady(ready);
    return result;
  }
  /** A host can wait for an invited browser without consuming two store seats
   * while the link is being shared. Only the checkout capability can look up
   * this free reservation. No room identifier or participant list is accepted. */
  async findSponsored(key: string, signal?: AbortSignal, wait = false) {
    if (!validBearer(key)) throw new ServiceError(401, "Invalid checkout key.");
    const id = digest(key);
    const lookup = async () => {
      const active = await this.pool.query<{ split_role: SplitRole | null }>(
        "SELECT b.split_role FROM p2party_rendezvous.seats s JOIN p2party_rendezvous.bookings b ON b.id=s.booking WHERE s.booking=$1 AND b.price=0 AND COALESCE(s.ends_at,s.start_by)>now() LIMIT 1",
        [id],
      );
      return active.rowCount
        ? this.participants(key, active.rows[0].split_role)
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
    const id = digest(key);
    await this.pool.query(
      "WITH finished AS (UPDATE p2party_rendezvous.bookings SET group_done=true WHERE id=$1 AND group_claim=$2 AND NOT group_done RETURNING id) DELETE FROM p2party_rendezvous.seats AS seat USING finished WHERE seat.booking=finished.id",
      [id, digest(claim)],
    );
  }
  async close() {
    await this.stopCleanup?.();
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
    const ready: string[] = [];
    const result = await inTransaction<StoreAccess | Waiting>(
      this.pool,
      async (db) => {
        // Serialize admission for this booking across gateway processes. Read the
        // seats in a subsequent statement so a concurrent commit is visible.
        const booking = await db.query(
          `SELECT b.id,b.split_role FROM p2party_rendezvous.bookings b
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
          if (other) ready.push(other.id.toString("hex"));
          await db.query(
            "UPDATE p2party_rendezvous.bookings SET used=true WHERE id=$1 AND NOT used",
            [bookingId],
          );
        }
        return {
          endsAt: ends.getTime(),
          tickets: (booking.rows[0].split_role ? [0] : [0, 1]).map((store) =>
            ticket(seat, store),
          ),
        };
      },
    );
    await this.notifyReady(ready);
    return result;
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
