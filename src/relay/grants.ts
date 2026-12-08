import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { isIP } from "node:net";
import type { Pool, PoolClient } from "pg";
import {
  AdmissionWork,
  occupancyDifficulty,
  type WorkSolution,
} from "../admission/work";
import { inTransaction } from "../db/transaction";
import { validBearer, bookingBearerDigest } from "../rendezvous/bearer";
import schema from "./schema.sql" with { type: "text" };
import { startPeriodicCleanup } from "../db/periodicCleanup";
import { grantUsername, type RelayPermits } from "./permits";
import { GrantSourceLimits, type GrantSource } from "./sourceGrants";

export const relayGrantPath = "/service/relay-grant";
export const RELAY_LIMITS = Object.freeze({
  seconds: 900,
  bytesPerSecond: 32000,
  capacityBytesPerSecond: 4000000,
  allocations: 200,
  allocationsPerGrant: 4,
  accountGrantsPerHour: 4,
  /** Grants per rolling hour for one address (IPv4) or /64 (IPv6). */
  sourceGrantsPerHour: 4,
  /** Grants per rolling hour for one IPv4 /24 or IPv6 /48. */
  aggregateGrantsPerHour: 8,
});
type LimitValues = { [K in keyof typeof RELAY_LIMITS]: number };
export function relayLimits(env: NodeJS.ProcessEnv): LimitValues {
  if (env.P2PARTY_TURN_PROFILE === undefined) return RELAY_LIMITS;
  if (env.P2PARTY_TURN_PROFILE !== "bulk") throw Error("Unknown TURN profile");
  function setting(name: string, fallback: number, maximum: number) {
    const raw = env["P2PARTY_BULK_TURN_" + name];
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (
      !/^\d+$/.test(raw) ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > maximum
    )
      throw Error("Invalid bulk TURN " + name);
    return value;
  }
  const limits = {
    ...RELAY_LIMITS,
    seconds: setting("GRANT_SECONDS", 900, 86400),
    bytesPerSecond: setting("BYTES_PER_SECOND", 4 * 1024 * 1024, 1024 ** 3),
    capacityBytesPerSecond: setting(
      "CAPACITY_BYTES_PER_SECOND",
      16 * 1024 * 1024,
      4 * 1024 ** 3,
    ),
    allocations: setting("ALLOCATIONS", 16, 200),
    accountGrantsPerHour: setting("ACCOUNT_GRANTS_PER_HOUR", 12, 3600),
    sourceGrantsPerHour: setting("SOURCE_GRANTS_PER_HOUR", 12, 3600),
    aggregateGrantsPerHour: setting("AGGREGATE_GRANTS_PER_HOUR", 48, 14400),
  };
  if (
    limits.capacityBytesPerSecond < limits.bytesPerSecond ||
    limits.allocations < limits.allocationsPerGrant
  )
    throw Error("Bulk TURN capacity must allow a grant");
  return limits;
}
const grantCapacity = (limits: LimitValues) =>
  Math.min(
    Math.floor(limits.allocations / limits.allocationsPerGrant),
    Math.floor(limits.capacityBytesPerSecond / limits.bytesPerSecond),
  );

export function relayConfig(env: NodeJS.ProcessEnv) {
  const secret = env.COTURN_SECRET;
  if (!secret) return;
  if (
    Buffer.byteLength(secret) < 32 ||
    /[\r\n\0]/.test(secret) ||
    secret.trim() !== secret
  )
    throw Error("COTURN_SECRET must contain at least 32 bytes on one line");
  const urls = [
    ...new Set(
      (env.COTURN_URLS ?? "")
        .split(",")
        .map((url) => url.trim())
        .filter(Boolean),
    ),
  ];
  if (!urls.length) return;
  const names = new Set<string>();
  const validHost = (name: string) =>
    name.startsWith("[")
      ? name.endsWith("]") && isIP(name.slice(1, -1)) === 6
      : name.length <= 253 &&
        name
          .split(".")
          .every((label) =>
            /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label),
          );
  for (const url of urls) {
    const endpoint =
      /^(turns?):(\[[a-fA-F0-9:.]+\]|[A-Za-z0-9.-]+)(?::([0-9]{1,5}))?(?:\?transport=(udp|tcp))?$/.exec(
        url,
      );
    if (
      !endpoint ||
      !validHost(endpoint[2]) ||
      (endpoint[3] && (+endpoint[3] === 0 || +endpoint[3] > 65535)) ||
      (endpoint[1] === "turns" && endpoint[4] === "udp") ||
      urls.length > 16
    )
      return;
    names.add(endpoint[2].toLowerCase());
  }
  // UDP, TLS and alternate names are front doors of one operator's relay.
  // Fix one realm when the advertised URLs use more than one hostname.
  const scope =
    env.COTURN_REALM?.toLowerCase() ??
    (names.size === 1 ? [...names][0] : undefined);
  if (!scope || !validHost(scope))
    throw Error("Set COTURN_REALM to this operator's relay hostname");
  return {
    secret,
    urls,
    scope,
    ...(env.P2PARTY_TURN_PROFILE && { limits: relayLimits(env) }),
  };
}
type RelayConfig = NonNullable<ReturnType<typeof relayConfig>>;
export type RelayPrincipal = { kind: "account" | "seat"; id: string };
export class RelayRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code:
      | "relay_busy"
      | "invalid_work"
      | "invalid_seat"
      | "invalid_account"
      | "invalid_grant",
    readonly retryAfterSeconds?: number,
  ) {
    super(code);
  }
}
export const relayUnavailable = () => new RelayRefusal(503, "relay_busy", 30);

function principalBinding(principal: RelayPrincipal) {
  return createHash("sha512")
    .update("p2party/relay/" + principal.kind + "/v2\0")
    .update(principal.id)
    .digest();
}

function grantPassword(config: RelayConfig, username: string) {
  return createHmac("sha512", config.secret).update(username).digest("base64");
}
function returnKey(config: RelayConfig, username: string) {
  return createHmac("sha512", config.secret)
    .update("p2party/relay/return/v1\0")
    .update(username)
    .digest();
}
function createTurnCredentials(
  config: RelayConfig,
  expiresAtUnixSeconds: number,
) {
  const username =
    expiresAtUnixSeconds + ":" + randomBytes(16).toString("base64url");
  return {
    urls: config.urls,
    username,
    credential: grantPassword(config, username),
    expiresAtUnixSeconds,
  };
}

export class RelayGrants {
  private readonly work: AdmissionWork;
  private readonly limits: LimitValues;
  private readonly capacity: number;
  private readonly baseBits: number;
  /** Every grant this process issues, counted per source (sourceGrants.ts). */
  private readonly sources: GrantSourceLimits;

  constructor(
    private readonly pool: Pool,
    private readonly config: RelayConfig,
    private readonly ready: () => boolean,
    private readonly permits: Pick<RelayPermits, "issue" | "retire">,
    options: { capacity?: number; baseBits?: number; now?: () => number } = {},
  ) {
    this.limits = config.limits ?? RELAY_LIMITS;
    const defaultCapacity = grantCapacity(this.limits);
    this.work = new AdmissionWork(config.secret, config.scope);
    this.sources = new GrantSourceLimits(
      this.limits.sourceGrantsPerHour,
      this.limits.aggregateGrantsPerHour,
      options.now,
    );
    this.capacity = options.capacity ?? defaultCapacity;
    this.baseBits = options.baseBits ?? 18;
    if (
      !Number.isInteger(this.capacity) ||
      this.capacity < 1 ||
      this.capacity > defaultCapacity ||
      !Number.isInteger(this.baseBits) ||
      this.baseBits < 1 ||
      this.baseBits > 20
    )
      throw Error("Invalid relay admission limits");
  }
  async initialize() {
    await inTransaction(this.pool, async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(179246122,0)");
      await db.query(schema);
    });
  }

  startCleanup(intervalMs?: number) {
    return startPeriodicCleanup(
      async () => {
        // Scopes change when TURN endpoints change. The same operator database
        // still holds the old rows. Returned account grants count for a full hour.
        await this.pool.query(`
        DELETE FROM p2party_relay.grants WHERE (scope,puzzle) IN (
          SELECT scope,puzzle FROM p2party_relay.grants
          WHERE (account IS NULL AND ends_at<=statement_timestamp())
             OR (account IS NOT NULL AND issued_at<=statement_timestamp()-interval '1 hour')
          LIMIT 1024 FOR UPDATE SKIP LOCKED
        )`);
      },
      () => console.error("p2party: could not prune relay grant records"),
      intervalMs,
    );
  }

  private async available(
    db: PoolClient,
    principal: RelayPrincipal,
    binding: Buffer,
  ) {
    if (!this.ready()) throw relayUnavailable();
    if (principal.kind === "seat") {
      if (!validBearer(principal.id))
        throw new RelayRefusal(401, "invalid_seat");
      const { rows } = await db.query<{ live: boolean }>(
        "SELECT p2party_rendezvous.active_primary_relay_seat($1) AS live",
        [bookingBearerDigest(principal.id)],
      );
      if (!rows[0]?.live) throw new RelayRefusal(401, "invalid_seat");
    }
    const {
      rows: [state],
    } = await db.query(
      `
      WITH previous_accounts AS (
        SELECT count(*)::int AS issued, min(issued_at) AS oldest
        FROM p2party_relay.grants
        WHERE scope=$1 AND $2::bytea IS NOT NULL AND octet_length(account)=32
          AND issued_at>statement_timestamp()-interval '1 hour'
        GROUP BY account ORDER BY count(*) DESC, min(issued_at) DESC LIMIT 1
      )
      SELECT floor(extract(epoch FROM statement_timestamp())*1000)::bigint AS now_ms,
        count(*) FILTER (WHERE returned_at IS NULL AND ends_at>statement_timestamp())::int AS active,
        min(ends_at) FILTER (WHERE returned_at IS NULL AND ends_at>statement_timestamp()) AS next_capacity,
        count(*) FILTER (WHERE account=$2 AND issued_at>statement_timestamp()-interval '1 hour')::int AS hourly,
        min(issued_at) FILTER (WHERE account=$2 AND issued_at>statement_timestamp()-interval '1 hour') AS oldest,
        coalesce((SELECT issued FROM previous_accounts),0) AS previous_count,
        (SELECT oldest FROM previous_accounts) AS previous_oldest
      FROM p2party_relay.grants WHERE scope=$1`,
      [this.config.scope, principal.kind === "account" ? binding : null],
    );
    const now = Number(state.now_ms);
    const until = Math.max(
      state.active >= this.capacity ? state.next_capacity.getTime() : 0,
      // V1 stored only a one-way account ID. For that last rolling hour a
      // returning caller could own any one old account, including the busiest.
      state.hourly + state.previous_count >= this.limits.accountGrantsPerHour
        ? Math.min(
            state.oldest?.getTime() ?? Infinity,
            state.previous_oldest?.getTime() ?? Infinity,
          ) + 3600000
        : 0,
    );
    if (until)
      throw new RelayRefusal(
        429,
        "relay_busy",
        Math.max(1, Math.ceil((until - now) / 1000)),
      );
    return { now, active: state.active as number };
  }

  private async transaction<T>(operation: (db: PoolClient) => Promise<T>) {
    if (!this.ready()) throw relayUnavailable();
    try {
      return await inTransaction(this.pool, operation);
    } catch (error) {
      if (error instanceof RelayRefusal) throw error;
      throw relayUnavailable();
    }
  }

  /**
   * A puzzle for `principal`'s next grant. `source` is the client's network
   * source (admission.ts, admissionSources): every path that issues grants
   * (HTTP accounts and seats, signaling sockets) names one, and a source
   * past its hourly budget is refused before any work is asked of it.
   */
  challenge(principal: RelayPrincipal, source: GrantSource) {
    const binding = principalBinding(principal);
    const wait = this.sources.wait(source);
    if (wait) return Promise.reject(new RelayRefusal(429, "relay_busy", wait));
    return this.transaction(async (db) => {
      const { now, active } = await this.available(db, principal, binding);
      return this.work.issue(
        "relay",
        binding.toString("hex"),
        occupancyDifficulty(this.baseBits, active, this.capacity),
        now,
      );
    });
  }

  async redeem(
    principal: RelayPrincipal,
    solution: WorkSolution,
    source: GrantSource,
    authorize?: () => Promise<boolean>,
  ) {
    if (!this.ready()) throw relayUnavailable();
    const binding = principalBinding(principal);
    const puzzle = this.work.verify("relay", binding.toString("hex"), solution);
    if (!puzzle || (authorize && !(await authorize())))
      throw new RelayRefusal(401, "invalid_work");
    // Counted before the grant is issued, so that requests of one source in
    // flight at once cannot all pass; taken back if none is issued.
    const take = this.sources.take(source);
    if (!take.taken)
      throw new RelayRefusal(429, "relay_busy", take.retryAfterSeconds);
    try {
      return await this.issue(principal, binding, puzzle);
    } catch (error) {
      take.release();
      throw error;
    }
  }

  private issue(
    principal: RelayPrincipal,
    binding: Buffer,
    puzzle: NonNullable<ReturnType<AdmissionWork["verify"]>>,
  ) {
    return this.transaction(async (db) => {
      // The shared lock serializes redemption only. Hash and signature verification happen before it.
      await db.query("SELECT pg_advisory_xact_lock(179246123,hashtext($1))", [
        this.config.scope,
      ]);
      const { now } = await this.available(db, principal, binding);
      if (puzzle.expiresAt <= now) throw new RelayRefusal(401, "invalid_work");
      const expiresAt = Math.floor(now / 1000) + this.limits.seconds;
      const grant = createTurnCredentials(this.config, expiresAt);
      const inserted = await db.query(
        `INSERT INTO p2party_relay.grants(scope,puzzle,account,issued_at,ends_at,return_key)
        VALUES ($1,$2,$3,to_timestamp($4::double precision/1000),to_timestamp($5),$6) ON CONFLICT DO NOTHING`,
        [
          this.config.scope,
          puzzle.id,
          principal.kind === "account" ? binding : null,
          now,
          expiresAt,
          returnKey(this.config, grant.username),
        ],
      );
      if (!inserted.rowCount) throw new RelayRefusal(401, "invalid_work");
      await this.permits.issue(grant.username);
      return grant;
    });
  }

  async returnGrant(username: unknown, credential: unknown) {
    if (
      typeof username !== "string" ||
      !grantUsername.test(username) ||
      typeof credential !== "string" ||
      credential.length !== 88 ||
      !/^[A-Za-z0-9+/]{86}==$/.test(credential) ||
      !timingSafeEqual(
        Buffer.from(credential),
        Buffer.from(grantPassword(this.config, username)),
      )
    )
      throw new RelayRefusal(401, "invalid_grant");
    const key = returnKey(this.config, username);
    return this.transaction(async (db) => {
      const row = await db.query(
        `SELECT returned_at IS NOT NULL AS returned, ends_at<=clock_timestamp() AS expired
         FROM p2party_relay.grants WHERE scope=$1 AND return_key=$2 FOR UPDATE`,
        [this.config.scope, key],
      );
      if (!row.rowCount) throw new RelayRefusal(401, "invalid_grant");
      if (!row.rows[0].returned && !row.rows[0].expired) {
        await this.permits.retire(username);
        await db.query(
          "UPDATE p2party_relay.grants SET returned_at=clock_timestamp() WHERE scope=$1 AND return_key=$2",
          [this.config.scope, key],
        );
      }
      return { returned: true as const };
    });
  }
}
