import { isIP } from "node:net";

import { MAX_SIGNALING_MESSAGE_CHARS } from "./signalingProtocol";
import { newTableEntry, SocketTable } from "./socketTable";
import {
  coarsePrefixLimitDivisor,
  sourceLimitDivisor,
} from "../signalingWorkers";

/**
 * An address-key or aggregate limit as this worker applies it: the
 * configured limit divided by the workers sharing one port (rounded up), over
 * which the kernel spreads one source's connections (signalingWorkers.ts).
 * With one worker, or one port per worker behind a proxy that sends each
 * aggregate to one worker, it is the configured limit. Divided, the total a
 * source gets across the workers is the configured limit only approximately:
 * up to N - 1 more from rounding, and a source whose connections happen to
 * land unevenly is refused earlier.
 */
const perSource = (limit: number): number =>
  Math.max(1, Math.ceil(limit / sourceLimitDivisor()));

/**
 * A coarse-prefix limit as this worker applies it: divided by the workers
 * (rounded up) whenever there are several, since the proxy spreads one
 * coarse prefix's aggregates over them. Its total is approximate in the same
 * way.
 */
const perCoarsePrefix = (limit: number): number =>
  Math.max(1, Math.ceil(limit / coarsePrefixLimitDivisor()));

const integer = (
  name: string,
  fallback: number,
  max: number,
  min = 1,
): number => {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > max || Number(raw) < min)
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return Number(raw);
};

/*
 * Limits per level at the defaults, per origin pool (README, "Admission and
 * database security", has the same table):
 *
 *   resource             address  aggregate  coarse prefix  process
 *   attempts a minute         60        600          3,000  socket table
 *   open sockets              32    85 (5%)      255 (15%)  1,700
 *   new identities/min         6         12             60  1,200
 *   new memberships/min       30         60            300  6,000
 *   departure frames/min  48,768     97,536        487,680  none
 *   frames before proof   4 per socket, in all; no shared budget
 *
 * Each level's budget is shared by everyone inside it; that shared fate
 * stops at the level. A refused request charges no level, so one address
 * can spend at most its own column of its aggregate's and coarse prefix's
 * budgets, and one aggregate at most its own of its coarse prefix's, on
 * average. The windows are fixed per bucket, from each bucket's first use,
 * and not aligned with their parents' (a parent's roll would otherwise reset
 * every finer level at once), so in the worst single window of a parent one
 * address can charge it twice its column: the end of one of its own windows
 * and the start of the next. The creation columns are buckets holding a
 * minute's worth, so in any 60 s a source can take twice its rate too. To
 * use up one coarse prefix's budget therefore takes, at least, on average
 * and in the worst single window:
 *
 *   attempts         50 addresses in 5 aggregates, 25 in 3 (3,000 / 60, / 600)
 *   open sockets      8 addresses in 3 aggregates, no window (255 / 32, / 85)
 *   new identities   10 addresses in 5 aggregates, 5 in 3 (60 / 6, / 12)
 *   new memberships  10 addresses in 5 aggregates, 5 in 3 (300 / 30, / 60)
 *
 * Every column is per origin pool. A client outside a browser can send
 * either pool's Origin and hold two of each, which halves every number of
 * sources here for it.
 *
 * and the sources it then refuses are that prefix's own; every other prefix
 * keeps its budget. The overflow bucket, which counts the sources of coarse
 * prefixes the full coarse table cannot hold, has the same column and is used
 * up by the same numbers; it is shared only by such untracked sources of its
 * pool. Departure frames are shared in the same way and are charged whole or
 * skipped: a skipped announcement is recoverable, from the next roster
 * snapshot and from the members' own edges.
 */
export const admissionLimits = Object.freeze({
  /**
   * The socket table: open sockets, and upgrades in progress, per worker.
   * Sized so a full table fits 3 GiB of a 4 GB worker with every socket at
   * its bound in both directions. Measured with Bun 1.4.4: 2048 idle
   * authenticated sockets added 61 MiB to the worker's resident set, about
   * 30 KiB each (18.6 KiB each at 4096), so 32 KiB a socket; outbound,
   * MAX_SOCKET_BACKLOG_BYTES (1 MiB) of unsent frames; inbound,
   * MAX_QUEUED_MESSAGE_BYTES_PER_SOCKET (768 KiB) of queued frames
   * (socketMessageQueue.ts): 1824 KiB a socket. With the lingering share
   * (2%, 34 sockets, which hold only unsent bytes, their queues closed):
   * 1700 * 1824 KiB + 34 * 1 MiB = 3062 MiB. The process-wide inbound budget
   * (MAX_QUEUED_INBOUND_BYTES) keeps what a database stall queues far below
   * that inbound share in practice; this bound does not rely on it.
   */
  connections: integer("MAX_CONNECTIONS", 1700, 1000000),
  /**
   * Sockets per source key (an IPv4 address or IPv6 /64). Carrier-grade NAT
   * puts many honest users behind one IPv4 address, so it is not lower.
   */
  connectionsPerIp: perSource(integer("MAX_CONNECTIONS_PER_IP", 32, 10000)),
  /**
   * The share of the socket table one aggregate (an IPv4 /24 or an IPv6 /48)
   * may hold in each budget pool (AdmissionPool), in percent: 85 sockets at
   * the default table, 170 across both pools. Any n aggregates hold at most
   * 2n times this share, so fewer than 10 can never fill the table and fewer
   * than 5 hold less than half; within one pool, fewer than 20 and 10. One
   * /24 of a carrier's NAT pool shares it.
   */
  aggregateSharePercent: integer("MAX_SHARE_PERCENT_PER_AGGREGATE", 5, 100),
  /**
   * The share of the socket table one coarse prefix (an IPv4 /16 or an IPv6
   * /32, one organisation's allocation) may hold in each pool, in percent:
   * 255 sockets at the default table, 510 across both pools, room for a
   * university or a carrier at this deployment's size. Any n coarse prefixes
   * hold at most 30n%, so fewer than 4 can never fill the table. The overflow
   * bucket of sources no table tracks has the same share.
   */
  coarseSharePercent: integer("MAX_SHARE_PERCENT_PER_COARSE_PREFIX", 15, 100),
  /**
   * The share of the socket table, in percent, that sockets which have not
   * become current may hold. A newcomer past it evicts the oldest of them.
   * An honest login is current within a few round trips; this bounds what a
   * flood of upgrades that never authenticate can hold to a tenth.
   */
  unauthenticatedSharePercent: integer(
    "MAX_UNAUTHENTICATED_SHARE_PERCENT",
    10,
    100,
  ),
  /**
   * Evicted sockets that may still hold unsent bytes, in percent of the socket
   * table (34 at the default). An eviction gives the seat to the newcomer at
   * once, but such a socket's bytes stay in the process until Bun's close
   * timeout (SOCKET_LINGER_MS), so they stay counted here and against the
   * socket's address and aggregate until then. Past this share, an eviction
   * ends such an (open) socket without a close frame, which frees its bytes
   * at once. SOCKET_LINGER_MS gives the whole rule and the bound it makes:
   * (MAX_CONNECTIONS + this share) * MAX_SOCKET_BACKLOG_BYTES, 1734 MiB.
   */
  lingeringSharePercent: integer("MAX_LINGERING_SHARE_PERCENT", 2, 100),
  connectionsPerIdentity: integer("MAX_CONNECTIONS_PER_IDENTITY", 4, 100, 2),
  attemptsPerIpPerMinute: perSource(
    integer("CONNECTION_ATTEMPTS_PER_IP_PER_MINUTE", 60, 10000),
  ),
  /**
   * Upgrade attempts per aggregate (IPv4 /24, IPv6 /48) per minute: ten
   * addresses' worth. Without it a /48's 65,536 /64s, or a /24's 256
   * addresses, would each have their own 60.
   */
  attemptsPerAggregatePerMinute: perSource(
    integer("CONNECTION_ATTEMPTS_PER_AGGREGATE_PER_MINUTE", 600, 1000000),
  ),
  /**
   * Upgrade attempts per coarse prefix (IPv4 /16, IPv6 /32) per minute: five
   * aggregates' worth, 50 a second. One organisation's allocation then has a
   * ceiling: a /32's 65,536 /48s, or a /16's 256 /24s, share it.
   */
  attemptsPerCoarsePrefixPerMinute: perCoarsePrefix(
    integer("CONNECTION_ATTEMPTS_PER_COARSE_PREFIX_PER_MINUTE", 3000, 10000000),
  ),
  /**
   * Frames one socket may send before it proves an identity, in all, not per
   * minute: its own allowance, charged to no shared budget. An honest login
   * sends one, its `challenge` answer to the server's `authChallenge`; pings,
   * and so pongs, start only once the socket is current, and the SDK sends
   * nothing else until its proof is answered. Three more cover a duplicated
   * answer or an early frame racing the proof. The frame after the last is
   * refused with 1013. All frames before proof are then at most the admitted
   * attempts times this, which the attempt limits bound.
   */
  unprovedFramesPerSocket: integer("UNPROVED_FRAMES_PER_SOCKET", 4, 1000),
  messagesPerIdentityPerMinute: integer(
    "MESSAGES_PER_IDENTITY_PER_MINUTE",
    2400,
    100000,
  ),
  roomMutationsPerIdentityPerMinute: integer(
    "ROOM_MUTATIONS_PER_IDENTITY_PER_MINUTE",
    60,
    10000,
  ),
  /**
   * Entries in each accounting table (source keys, aggregates, identities),
   * about 300 bytes each: 30 MB per table at the default. A full source or
   * aggregate table whose least recently used idle entry was used within
   * the last minute takes no new key, and nothing is evicted; a source it
   * cannot take is counted on its aggregate, an aggregate on its coarse
   * prefix, a coarse prefix on its pool's overflow bucket, and still served
   * (AdmissionController.reserve).
   */
  trackedAddresses: integer("MAX_TRACKED_ADDRESSES", 100000, 10000000),
  /**
   * Entries in the coarse-prefix table, per pool keys included: larger than
   * the 131,072 IPv4 /16 keys of both pools, so IPv4 alone can never fill it;
   * filling the rest within a minute takes 18,928 distinct IPv6 /32s, more
   * than an attacker holds. About 300 bytes each: 45 MB at the default. A
   * source it cannot take is counted on the overflow bucket.
   */
  trackedCoarsePrefixes: integer(
    "MAX_TRACKED_COARSE_PREFIXES",
    150000,
    10000000,
  ),
  /**
   * New identities and new memberships are charged to continuously refilling
   * buckets in this worker, each holding one minute's worth: per source key,
   * per aggregate (IPv4 /24, IPv6 /48) and per coarse prefix. As a backstop
   * only, the whole fleet's are counted in PostgreSQL per minute, in the
   * transaction that creates the row (NEW_IDENTITIES_PER_MINUTE and
   * NEW_MEMBERSHIPS_PER_MINUTE, src/db/creationWindow.ts). The backstop is
   * reached only by more aggregates than these defaults name (1200 / 12 = 100
   * aggregates for identities, 6000 / 60 = 100 for memberships), as long as
   * each source reaches one worker (README, "Several workers").
   * PostgreSQL absorbs 100 membership inserts a second; new identities each
   * cost a serializable transaction with a count.
   */
  newIdentitiesPerSourcePerMinute: perSource(
    integer("NEW_IDENTITIES_PER_SOURCE_PER_MINUTE", 6, 100000),
  ),
  newIdentitiesPerAggregatePerMinute: perSource(
    integer("NEW_IDENTITIES_PER_AGGREGATE_PER_MINUTE", 12, 100000),
  ),
  /** Five aggregates' worth; 20 coarse prefixes reach the fleet backstop. */
  newIdentitiesPerCoarsePrefixPerMinute: perCoarsePrefix(
    integer("NEW_IDENTITIES_PER_COARSE_PREFIX_PER_MINUTE", 60, 100000),
  ),
  newIdentitiesPerMinute: integer("NEW_IDENTITIES_PER_MINUTE", 1200, 1000000),
  newMembershipsPerSourcePerMinute: perSource(
    integer("NEW_MEMBERSHIPS_PER_SOURCE_PER_MINUTE", 30, 100000),
  ),
  newMembershipsPerAggregatePerMinute: perSource(
    integer("NEW_MEMBERSHIPS_PER_AGGREGATE_PER_MINUTE", 60, 100000),
  ),
  /** Five aggregates' worth; 20 coarse prefixes reach the fleet backstop. */
  newMembershipsPerCoarsePrefixPerMinute: perCoarsePrefix(
    integer("NEW_MEMBERSHIPS_PER_COARSE_PREFIX_PER_MINUTE", 300, 1000000),
  ),
  newMembershipsPerMinute: integer(
    "NEW_MEMBERSHIPS_PER_MINUTE",
    6000,
    10000000,
  ),
  /**
   * New memberships are also charged per identity, from a bucket that refills
   * one membership a minute and holds more the older the identity is: this
   * many for an identity created now, MEMBERSHIP_ALLOWANCE_PER_HOUR_OF_AGE
   * more for each full hour of its age, at most MAX_ROOMS_PER_IDENTITY (64
   * at seven hours). A fresh identity cannot join 30 rooms in a second; an
   * established one can join every room it may hold at once. Rejoining a
   * room the identity is already a member of is not a new membership.
   */
  newMembershipsPerNewIdentity: integer(
    "NEW_MEMBERSHIPS_PER_NEW_IDENTITY",
    8,
    1000,
  ),
  membershipAllowancePerHourOfAge: integer(
    "MEMBERSHIP_ALLOWANCE_PER_HOUR_OF_AGE",
    8,
    1000,
  ),
  persistentIdentities: integer("MAX_PERSISTENT_IDENTITIES", 100000, 10000000),
  membershipTtlDays: integer("MEMBERSHIP_TTL_DAYS", 90, 36500),
  roomsPerIdentity: integer("MAX_ROOMS_PER_IDENTITY", 64, 1000),
  peersPerRoom: integer("MAX_PEERS_PER_ROOM", 128, 10000),
  authenticationTimeoutMs: integer("AUTHENTICATION_TIMEOUT_MS", 15000, 60000),
  /**
   * Bytes of server-originated frames one socket may have queued in user
   * space, not yet taken by the kernel. A send that would pass it is not
   * queued, and the socket is closed with 1013 (socketSend.ts).
   *
   * The largest frame an honest client can be sent is a relayed description:
   * the client's own frame is at most MAX_SIGNALING_MESSAGE_CHARS (512 Ki)
   * characters, an SDP is ASCII, and the relay adds about 300 characters, so
   * it is about 512 KiB. The 1 MiB default holds two such frames, or one on
   * top of half a MiB that the client has not read yet. The minimum is one
   * such frame. The limit is also Bun's backpressureLimit (wsServer.ts).
   */
  /**
   * Bytes of inbound frames all of this worker's sockets may have queued
   * together, beside each socket's own MAX_QUEUED_MESSAGE_BYTES_PER_SOCKET
   * (768 KiB): 128 MiB, about 170 sockets' full queues. When the database
   * stalls, frames queue behind the handler waiting on it; past this total,
   * every socket holding more than the fair share (this total divided by the
   * sockets with frames queued) stops being read, TCP backpressure on its
   * client, until the total is back to half, and one still over its share
   * when its 10-second grace ends is closed with 1013. A socket at or below
   * its share is never stopped or closed by it (socketMessageQueue.ts,
   * createInboundBudget). The memory bound in MAX_CONNECTIONS does not rely
   * on it: it counts every socket's own queue.
   */
  queuedInboundBytes: integer(
    "MAX_QUEUED_INBOUND_BYTES",
    128 * 1024 * 1024,
    16 * 1024 * 1024 * 1024,
    1024 * 1024,
  ),
  socketBacklogBytes: integer(
    "MAX_SOCKET_BACKLOG_BYTES",
    1024 * 1024,
    64 * 1024 * 1024,
    MAX_SIGNALING_MESSAGE_CHARS,
  ),
  /**
   * One roster snapshot per this many milliseconds per identity, after a
   * burst of ROSTER_SNAPSHOT_BURST: a continuously refilling bucket. A
   * snapshot lists every member of a room, about 24 KB for a full room of
   * 128, so without it a socket that sends a 170-byte `peers` request gets
   * about 100 times that back. Two seconds is the SDK's own minimum interval
   * between requests of one kind for one room. A request with no snapshot
   * left is served as a request without `rosterRequestId` (handlePeers.ts).
   */
  rosterSnapshotIntervalMs: integer(
    "ROSTER_SNAPSHOT_INTERVAL_MS",
    2000,
    3600000,
  ),
  /**
   * Snapshots an identity may receive at once: one per room after a
   * reconnect into 16 rooms. 16 full-room snapshots are about 375 KB, which
   * fits MAX_SOCKET_BACKLOG_BYTES with a maximum frame on top.
   */
  rosterSnapshotBurst: integer("ROSTER_SNAPSHOT_BURST", 16, 1000),
  /**
   * `peers` requests per identity per minute, counted apart from other
   * frames, after a burst of MAX_ROOMS_PER_IDENTITY (one per room after a
   * reconnect). The SDK asks for peers in one room at most once per 2 s for a
   * join, once per 2 s for a redial and once per 4 s for an empty-room
   * reconcile: 75 a minute per room at its most, so 240 serves three rooms
   * at that rate at once. A request past it is dropped.
   */
  peersRequestsPerIdentityPerMinute: integer(
    "PEERS_REQUESTS_PER_IDENTITY_PER_MINUTE",
    240,
    100000,
  ),
  /**
   * Introductions one member's `peers` requests may send to each other member
   * of one room, per minute, after a burst of INTRODUCTION_BURST: a bucket per
   * requesting identity and room. Each other member then receives at most
   * the burst plus this many a minute from one member, whatever it sends.
   * 120 is above the SDK's 75 a minute per room. A request past it is
   * answered without introductions (its snapshot, if any, still goes).
   */
  introductionsPerTargetPerMinute: integer(
    "INTRODUCTIONS_PER_TARGET_PER_MINUTE",
    120,
    100000,
  ),
  introductionBurst: integer("INTRODUCTION_BURST", 8, 1000),
});

/**
 * How long Bun may keep a closed socket's unsent bytes. It keeps them until
 * the client reads them or its close timeout ends the connection: measured
 * with Bun 1.4.4, 100 sockets holding 1 MiB each kept the memory for 16 to 20
 * seconds after close(). terminate() on an open socket frees them at once;
 * terminate() after close() frees nothing.
 *
 * The rule, enforced in AdmissionController.reserve's lease alone: bytes a
 * socket may still hold (socketSend.ts, mayLinger) are counted until the
 * moment they are freed. On every path that gives up a seat:
 *
 * - a close without such bytes releases seat and source at once;
 * - a close with them (for the backlog or any other reason) keeps the seat
 *   and the source's counts for SOCKET_LINGER_MS, and the socket leaves the
 *   eviction tiers, since evicting it could free nothing;
 * - eviction only ever takes an open socket (socketTable.ts); one with such
 *   bytes gives its seat to the newcomer and keeps its source's counts and a
 *   place in the lingering share (MAX_LINGERING_SHARE_PERCENT) for
 *   SOCKET_LINGER_MS, or, with the share full, is terminate()d, which frees
 *   the bytes at once;
 * - stopping the server (P2PartyWS.stop) ends every connection, so it frees
 *   every socket's bytes: its own closes release at once, and every linger
 *   still pending ends then (settleLingering), its timer cleared.
 *
 * So `byteHolders`, seats plus the lingering share, counts every socket that
 * may hold bytes, and they are at most (MAX_CONNECTIONS + lingering share) *
 * MAX_SOCKET_BACKLOG_BYTES: (1700 + 34) * 1 MiB = 1734 MiB at the defaults.
 */
export const SOCKET_LINGER_MS = 30_000;

/** A continuously refilling bucket of tokens. */
interface TokenBucket {
  tokens: number;
  at: number;
}

const fullBucket = (capacity: number, now: number): TokenBucket => ({
  tokens: capacity,
  at: now,
});

/** Refill a bucket that holds at most `capacity` and gains one token every `intervalMs`. */
const refill = (
  bucket: TokenBucket,
  now: number,
  capacity: number,
  intervalMs: number,
): void => {
  bucket.tokens = Math.min(
    capacity,
    bucket.tokens + Math.max(0, now - bucket.at) / intervalMs,
  );
  bucket.at = now;
};

/** Take one token after refilling; false, with nothing taken, when it holds none. */
const take = (
  bucket: TokenBucket,
  now: number,
  capacity: number,
  intervalMs: number,
): boolean => {
  refill(bucket, now, capacity, intervalMs);
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
};

/** A bucket with the capacity and refill interval it is charged at. */
type Charge = [bucket: TokenBucket, capacity: number, intervalMs: number];

/** Refill every bucket; whether each holds at least one token. */
const holdsAll = (charges: readonly Charge[], now: number): boolean => {
  for (const [bucket, capacity, intervalMs] of charges)
    refill(bucket, now, capacity, intervalMs);
  return charges.every(([bucket]) => bucket.tokens >= 1);
};

/** One token from every bucket, all or none. */
const takeAll = (charges: readonly Charge[], now: number): boolean => {
  if (!holdsAll(charges, now)) return false;
  for (const [bucket] of charges) bucket.tokens -= 1;
  return true;
};

/** Give back one token taken by takeAll. */
const giveBack = (charges: readonly Charge[]): void => {
  for (const [bucket, capacity] of charges)
    bucket.tokens = Math.min(capacity, bucket.tokens + 1);
};

/** A per-minute rate as a bucket holding one minute's worth. */
const perMinute = (bucket: TokenBucket, rate: number): Charge => [
  bucket,
  rate,
  60_000 / rate,
];

const HOUR_MS = 3_600_000;

/**
 * How many times one identity's last socket closing is announced to its rooms
 * (`peerLeft` with reason "offline") per minute, per process. One announcement
 * sends one frame to every online member of every room the identity is in, at
 * most roomsPerIdentity * (peersPerRoom - 1) frames (8,128 with the defaults).
 * Connection attempts are limited per source address, not per identity, so
 * without this a member reconnecting from many addresses could make the server
 * send that many frames for each socket it opens and closes. A close past the
 * limit is not announced; members then learn of it only from their own edge.
 */
export const MAX_OFFLINE_ANNOUNCEMENTS_PER_IDENTITY_PER_MINUTE = 6;
/** The most frames one offline announcement can send: every room, full. */
export const MAX_FRAMES_PER_OFFLINE_ANNOUNCEMENT =
  admissionLimits.roomsPerIdentity * (admissionLimits.peersPerRoom - 1);
/**
 * Departure frames (`peerLeft`, "left" and "offline" alike) one source key —
 * the IPv4 address or IPv6 /64 the connection limits use — may cause per
 * minute, per process: what one identity may cause with its offline
 * announcements (6 * 8,128 = 48,768 with the defaults). Identities persist
 * and one source may create 6 a minute, so without it the frames one address
 * causes would grow with the identities it holds, up to the 60 connection
 * attempts a minute it may make (60 * 8,128 = 487,680). An announcement the
 * budget cannot hold whole is skipped whole.
 */
const DEPARTURE_FRAMES_PER_SOURCE =
  MAX_OFFLINE_ANNOUNCEMENTS_PER_IDENTITY_PER_MINUTE *
  MAX_FRAMES_PER_OFFLINE_ANNOUNCEMENT;
export const MAX_DEPARTURE_FRAMES_PER_SOURCE_PER_MINUTE = perSource(
  DEPARTURE_FRAMES_PER_SOURCE,
);
/**
 * The same budget for a whole aggregate (an IPv4 /24 or an IPv6 /48, whose
 * addresses or /64s each have their own): twice a source key's.
 */
export const MAX_DEPARTURE_FRAMES_PER_AGGREGATE_PER_MINUTE = perSource(
  2 * DEPARTURE_FRAMES_PER_SOURCE,
);
/**
 * The same for a coarse prefix (IPv4 /16, IPv6 /32) and for the overflow
 * bucket: five aggregates' worth, 487,680 frames, divided like the other
 * coarse-prefix limits.
 */
export const MAX_DEPARTURE_FRAMES_PER_COARSE_PREFIX_PER_MINUTE =
  perCoarsePrefix(10 * DEPARTURE_FRAMES_PER_SOURCE);

/**
 * A comma-separated list of exact web origins (`https://host[:port]`, or
 * `http://` for a local one), each as the browser sends it in `Origin`.
 * Unset or empty is undefined.
 */
export const parseOrigins = (
  name: string,
  raw: string | undefined,
): readonly string[] | undefined => {
  if (raw === undefined || raw.trim() === "") return undefined;
  const origins = raw.split(",").map((entry) => entry.trim());
  for (const origin of origins) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(origin);
    } catch {
      parsed = undefined;
    }
    if (
      !parsed ||
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.origin !== origin
    )
      throw new Error(
        `${name} must list exact origins such as https://p2party.com, separated by commas`,
      );
  }
  return Object.freeze([...new Set(origins)]);
};

/**
 * Which upgrades share a pool of per-source budgets. Browsers send `Origin`
 * and a web page cannot change it, so a page on another site can never spend
 * the budgets an upgrade from a SIGNALING_TRUSTED_ORIGINS page draws on. A
 * native or server-side client sends none, and anyone outside a browser can
 * send any, so the untrusted pool holds both. Each pool has the configured
 * per-source limits.
 */
export type AdmissionPool = "trusted" | "untrusted";

export const originPolicy = Object.freeze({
  /** SIGNALING_TRUSTED_ORIGINS: their upgrades draw on the trusted pool. */
  trusted:
    parseOrigins(
      "SIGNALING_TRUSTED_ORIGINS",
      process.env.SIGNALING_TRUSTED_ORIGINS,
    ) ?? [],
  /**
   * SIGNALING_ALLOWED_ORIGINS: when set, an upgrade whose `Origin` is not
   * listed is refused with 403. Unset admits every origin, as the hosted
   * service does so that third-party sites using the SDK keep working.
   * Upgrades without `Origin` are always admitted.
   */
  allowed: parseOrigins(
    "SIGNALING_ALLOWED_ORIGINS",
    process.env.SIGNALING_ALLOWED_ORIGINS,
  ),
});

/** Whether an upgrade with this `Origin` header (null: none) may be admitted. */
export const isAllowedOrigin = (
  origin: string | null,
  allowed: readonly string[] | undefined = originPolicy.allowed,
): boolean => origin === null || !allowed || allowed.includes(origin);

/** The budget pool of an upgrade with this `Origin` header. */
export const admissionPool = (
  origin: string | null,
  trusted: readonly string[] = originPolicy.trusted,
): AdmissionPool =>
  origin !== null && trusted.includes(origin) ? "trusted" : "untrusted";

/** At least one unit, so a small configured budget stays usable. */
const share = (budget: number, percent: number): number =>
  Math.max(1, Math.floor((budget * percent) / 100));

export interface AdmissionSources {
  /** The IPv4 address, or the /64 prefix of an IPv6 address. */
  key: string;
  /** The IPv4 /24 or the IPv6 /48 that holds `key`. */
  aggregate: string;
  /** The IPv4 /16 or the IPv6 /32 that holds `aggregate`. */
  coarse: string;
}

/**
 * Accounting keys for a client address. An IPv4-mapped IPv6 address counts as
 * its IPv4 address. One subscriber or host usually holds a whole /64, so
 * keying on the full IPv6 address would give it 2^64 separate budgets; one
 * operator usually holds a whole IPv4 /24 or IPv6 /48.
 */
export const admissionSources = (address: string): AdmissionSources => {
  const bare = (
    address.startsWith("[") && address.endsWith("]")
      ? address.slice(1, -1)
      : address
  ).split("%")[0]!;
  const ipv4 = (octets: readonly (number | string)[]): AdmissionSources => ({
    key: octets.join("."),
    aggregate: `${octets.slice(0, 3).join(".")}.0/24`,
    coarse: `${octets.slice(0, 2).join(".")}.0.0/16`,
  });
  if (isIP(bare) !== 6) return ipv4(bare.split("."));
  // URL canonicalization: lower-case hex groups, at most one "::", and any
  // dotted IPv4 tail rewritten as two hex groups.
  const canonical = new URL(`http://[${bare}]`).hostname.slice(1, -1);
  const [head, tail] = canonical.split("::") as [string, string | undefined];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const words = (
    tail === undefined
      ? left
      : [
          ...left,
          ...Array<string>(8 - left.length - right.length).fill("0"),
          ...right,
        ]
  ).map((group) => parseInt(group, 16));
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff)
    return ipv4([
      words[6]! >> 8,
      words[6]! & 0xff,
      words[7]! >> 8,
      words[7]! & 0xff,
    ]);
  const groups = words.map((word) => word.toString(16));
  return {
    key: `${groups.slice(0, 4).join(":")}::/64`,
    aggregate: `${groups.slice(0, 3).join(":")}::/48`,
    coarse: `${groups.slice(0, 2).join(":")}::/32`,
  };
};

/**
 * A source bucket untouched for this long holds no state: every counter in it
 * is per minute, and every refilling bucket in it refills within a minute.
 */
const BUCKET_REST_MS = 60_000;

/** A bucket with nothing counted yet. */
const emptyBucket = (now: number): Bucket => ({
  start: now,
  used: now,
  count: 0,
  active: 0,
  messages: 0,
  rooms: 0,
  offline: 0,
  departures: 0,
});

/** Start a bucket's next window once a minute has passed since this one began. */
const roll = (bucket: Bucket, now: number): Bucket => {
  if (now - bucket.start >= 60000) {
    bucket.start = now;
    bucket.count = 0;
    bucket.messages = 0;
    bucket.rooms = 0;
    bucket.offline = 0;
    bucket.departures = 0;
  }
  bucket.used = now;
  return bucket;
};

/** Attempts counted in a bucket's current window, read without changing it. */
const attemptsIn = (bucket: Bucket | undefined, now: number): number =>
  bucket && now - bucket.start < 60000 ? bucket.count : 0;

interface Bucket {
  start: number;
  /** Last use, for eviction from a full table. */
  used: number;
  count: number;
  active: number;
  messages: number;
  rooms: number;
  /** Offline announcements of this identity in the window. */
  offline: number;
  /** Departure frames this source key or aggregate caused in the window. */
  departures: number;
  /** Roster snapshots of this identity (ROSTER_SNAPSHOT_INTERVAL_MS). */
  snapshots?: TokenBucket;
  /** New identities charged to this source key or aggregate. */
  identities?: TokenBucket;
  /** New memberships charged to this source key, aggregate or identity. */
  memberships?: TokenBucket;
  /** `peers` requests of this identity (PEERS_REQUESTS_PER_IDENTITY_PER_MINUTE). */
  peers?: TokenBucket;
  /**
   * Introductions this identity's requests sent into each room, by room id;
   * at most MAX_ROOMS_PER_IDENTITY entries (INTRODUCTIONS_PER_TARGET_PER_MINUTE).
   */
  introductions?: Map<string, TokenBucket>;
}

/**
 * Rate and socket buckets, bounded at `capacity` entries apart from buckets
 * with open sockets, which are never evicted and which MAX_CONNECTIONS bounds.
 *
 * A newcomer to a full table takes the place of the least recently used idle
 * bucket (no open socket). With `keepActive`, a bucket used within the last
 * minute still holds counts that matter, so it is kept and the newcomer's key
 * gets no bucket (`use` returns undefined): churning through fresh keys then
 * cannot reset another key's budget. The caller counts that key at the next
 * level up instead of refusing it (AdmissionController.reserve). Without
 * `keepActive`, as for identities, the idle bucket is evicted whatever it
 * holds. Each operation is O(1) amortized.
 */
class BucketTable {
  private buckets = new Map<string, Bucket>();
  /** Idle buckets, least recently used first. */
  private idle = new Map<string, Bucket>();
  constructor(
    private readonly capacity: number,
    private readonly keepActive = false,
  ) {}

  get size(): number {
    return this.buckets.size;
  }

  has(key: string): boolean {
    return this.buckets.has(key);
  }

  /** The key's bucket, or undefined; reads only: creates, rolls and marks nothing. */
  peek(key: string): Bucket | undefined {
    return this.buckets.get(key);
  }

  /**
   * Whether `use` of a key the table does not hold would make it a bucket
   * now; reads only. It walks the idle buckets as `use` would evict them, so
   * the two always agree.
   */
  canTake(now: number): boolean {
    let evictions = this.buckets.size - this.capacity + 1;
    if (evictions <= 0 || !this.keepActive) return true;
    for (const bucket of this.idle.values()) {
      if (now - bucket.used < BUCKET_REST_MS) return false;
      if (--evictions === 0) return true;
    }
    // The rest have open sockets: the table grows past its capacity by those
    // alone, which MAX_CONNECTIONS bounds.
    return true;
  }

  /**
   * The key's bucket, created if needed, with its window rolled at `now`;
   * undefined when the table is full and keeps every bucket it holds.
   */
  use(key: string, now: number): Bucket | undefined {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      while (this.buckets.size >= this.capacity) {
        const leastRecent = this.idle.entries().next();
        if (leastRecent.done) break;
        const [idleKey, idleBucket] = leastRecent.value;
        if (this.keepActive && now - idleBucket.used < BUCKET_REST_MS)
          return undefined;
        this.idle.delete(idleKey);
        this.buckets.delete(idleKey);
      }
      bucket = emptyBucket(now);
      this.buckets.set(key, bucket);
    } else roll(bucket, now);
    if (bucket.active === 0) {
      // Re-inserting moves the key to the most recently used end.
      this.idle.delete(key);
      this.idle.set(key, bucket);
    }
    return bucket;
  }

  /**
   * Mark a bucket the caller already holds as used now, as `use` would: a
   * creation was just charged to it, so it holds counts for the next minute
   * and must not be the next one evicted. Nothing happens if the table no
   * longer holds this very bucket.
   */
  touch(key: string, bucket: Bucket, now: number): void {
    if (this.buckets.get(key) !== bucket) return;
    bucket.used = now;
    if (bucket.active === 0) {
      this.idle.delete(key);
      this.idle.set(key, bucket);
    }
  }

  open(key: string, bucket: Bucket): void {
    if (bucket.active++ === 0) this.idle.delete(key);
  }

  close(key: string, bucket: Bucket): void {
    if (--bucket.active === 0) this.idle.set(key, bucket);
  }
}

type Creation = "identity" | "membership";

/** Why the last refused reservation was refused. */
export type AdmissionRefusal = "source" | "capacity";

/** The close reason sent to a socket evicted to admit a newcomer. */
export const EVICTED_CLOSE_REASON = "Signaling server is at capacity";

export interface AdmissionLease {
  release(): void;
  /**
   * The upgraded socket opened: from now on it can be evicted, with
   * `close(1013, EVICTED_CLOSE_REASON)`, to admit a newcomer to a full table.
   * `holdsBytes` says whether it may still hold unsent bytes (socketSend.ts);
   * such a socket's address and aggregate keep counting it for
   * SOCKET_LINGER_MS, or, past MAX_LINGERING_SHARE_PERCENT, it is ended with
   * `terminate`, which frees its bytes at once.
   */
  attach(
    close: (code: number, reason: string) => void,
    holdsBytes?: () => boolean,
    terminate?: () => void,
    isOpen?: () => boolean,
  ): void;
  /**
   * The socket closed (its close handler runs this). With `holdsBytes`, it
   * keeps its seat and its source's counts for SOCKET_LINGER_MS and can no
   * longer be evicted; otherwise everything is released at once. A no-op
   * after an eviction, whose path already accounts for the bytes.
   */
  closed(holdsBytes: boolean): void;
  /** Bind the proved key; false past MAX_CONNECTIONS_PER_IDENTITY. */
  authenticate(identity: string): boolean;
  /** The socket became its identity's current socket. */
  current(): void;
  /** The socket was admitted to the room `roomId`. */
  joinedRoom(roomId: string): void;
  /** The socket left the room `roomId`. */
  leftRoom(roomId: string): void;
  /** A frame other than a heartbeat arrived: the socket is not idle. */
  activity(): void;
  message(): boolean;
  roomMutation(): boolean;
  /**
   * Charge one offline announcement to this socket's identity; false past
   * MAX_OFFLINE_ANNOUNCEMENTS_PER_IDENTITY_PER_MINUTE. Valid after release(),
   * since the close handler releases the lease before it learns whether the
   * socket was its identity's last. A socket that never authenticated has no
   * identity to charge and is refused.
   */
  offlineAnnouncement(): boolean;
  /**
   * Charge `frames` departure frames to this socket's source key and
   * aggregate, all or nothing: false, with nothing charged, when either budget
   * (MAX_DEPARTURE_FRAMES_PER_SOURCE_PER_MINUTE,
   * MAX_DEPARTURE_FRAMES_PER_AGGREGATE_PER_MINUTE) cannot hold them. Valid
   * after release(), like offlineAnnouncement().
   */
  departureFrames(frames: number): boolean;
  /**
   * Charge one roster snapshot to this socket's identity; false when its
   * bucket is empty (ROSTER_SNAPSHOT_INTERVAL_MS, ROSTER_SNAPSHOT_BURST) or
   * the socket has not proved one.
   */
  rosterSnapshot(): boolean;
  /** Charge one `peers` request to this socket's identity; false past its rate. */
  peersRequest(): boolean;
  /**
   * Charge one round of introductions into `roomId`, of which the identity is
   * a member, to its bucket for that room; false past its rate.
   */
  introductions(roomId: string): boolean;
  /**
   * Charge one new durable identity to this socket's source key, its
   * aggregate and its coarse prefix, all or none. The fleet backstop is
   * charged in the identity commit (src/db/creationWindow.ts).
   */
  newIdentity(): boolean;
  /** Give back this socket's identity charge: its insert did not win, or was undone. */
  refundIdentity(): void;
  /**
   * Whether newMembership(createdAt) would succeed now. Charges nothing.
   * `createdAt` is the identity row's; unknown counts as created now.
   */
  canAddMembership(createdAt?: Date): boolean;
  /**
   * Charge one new room membership to this socket's identity (its age's
   * allowance), source key, aggregate and coarse prefix, all or none. The
   * fleet backstop is charged in the join transaction.
   */
  newMembership(createdAt?: Date): boolean;
}

/** Fixed windows and least-recently-used eviction keep admission accounting bounded. */
export class AdmissionController {
  /** Keyed by `AdmissionSources.key`, not by the raw address. */
  private ips: BucketTable;
  /** IPv4 /24 and IPv6 /48 prefixes. */
  private aggregates: BucketTable;
  /** IPv4 /16 and IPv6 /32 prefixes. */
  private coarse: BucketTable;
  /**
   * One bucket per pool for every source no table tracks at any level, with
   * a coarse prefix's limits: no path is ever left uncharged.
   */
  private overflow: Record<AdmissionPool, Bucket>;
  private identities: BucketTable;
  private table = new SocketTable();
  /** Leases held, open or still upgrading. */
  private connections = 0;
  /** Leases whose socket has not become current. */
  private unauthenticated = 0;
  /** Evicted sockets whose unsent bytes may still be held (lingeringSharePercent). */
  private lingering = 0;
  /** Lingers not yet over, each ending its own at once when called. */
  private readonly pendingLingers = new Set<() => void>();
  /** Why the last reservation that returned undefined was refused. */
  lastRefusal: AdmissionRefusal | undefined;
  constructor(
    private readonly limits = admissionLimits,
    private readonly now = Date.now,
    /**
     * Runs `release` once SOCKET_LINGER_MS have passed; may return a function
     * that cancels that.
     */
    private readonly afterLinger: (release: () => void) => unknown = (
      release,
    ) => {
      const timer = setTimeout(release, SOCKET_LINGER_MS);
      return () => {
        clearTimeout(timer);
      };
    },
  ) {
    this.ips = new BucketTable(limits.trackedAddresses, true);
    this.aggregates = new BucketTable(limits.trackedAddresses, true);
    this.coarse = new BucketTable(limits.trackedCoarsePrefixes, true);
    this.overflow = {
      trusted: emptyBucket(now()),
      untrusted: emptyBucket(now()),
    };
    this.identities = new BucketTable(limits.trackedAddresses);
  }

  /** Hold `release` for SOCKET_LINGER_MS, or until settleLingering. */
  private linger(release: () => void): void {
    let cancel: unknown;
    const settle = () => {
      if (!this.pendingLingers.delete(settle)) return;
      if (typeof cancel === "function") (cancel as () => void)();
      release();
    };
    this.pendingLingers.add(settle);
    cancel = this.afterLinger(settle);
  }

  /**
   * Every connection has ended, so no socket's bytes are held any longer:
   * end every pending linger now and clear its timer. P2PartyWS.stop calls
   * this after stopping the server. Admission is per process and index.ts
   * runs one server in it.
   */
  settleLingering(): void {
    for (const settle of [...this.pendingLingers]) settle();
  }

  /** Sockets one aggregate may hold (MAX_SHARE_PERCENT_PER_AGGREGATE). */
  get connectionsPerAggregate(): number {
    return share(this.limits.connections, this.limits.aggregateSharePercent);
  }

  /** Sockets one coarse prefix, or the overflow bucket, may hold per pool. */
  get connectionsPerCoarsePrefix(): number {
    return share(this.limits.connections, this.limits.coarseSharePercent);
  }

  /**
   * Sockets that may hold unsent bytes in this process: every seat (open,
   * upgrading, or closed and lingering) and every evicted socket in the
   * lingering share. At most MAX_CONNECTIONS + lingeringConnections.
   */
  get byteHolders(): number {
    return this.connections + this.lingering;
  }

  /** Evicted sockets whose bytes may linger, at most (MAX_LINGERING_SHARE_PERCENT). */
  get lingeringConnections(): number {
    return share(this.limits.connections, this.limits.lingeringSharePercent);
  }

  /** Sockets that have not become current, at most (MAX_UNAUTHENTICATED_SHARE_PERCENT). */
  get unauthenticatedConnections(): number {
    return share(
      this.limits.connections,
      this.limits.unauthenticatedSharePercent,
    );
  }

  private refuse(refusal: AdmissionRefusal): undefined {
    this.lastRefusal = refusal;
    return undefined;
  }

  /**
   * A lease for one upgrade from `ip` in `pool`, or undefined (see
   * lastRefusal).
   *
   * The source's own budgets are checked first: attempts a minute and sockets
   * per address, per aggregate and per coarse prefix. Only then, when the socket table is full or
   * the unauthenticated share is taken, is a socket evicted to make room
   * (socketTable.ts); the upgrade is refused for capacity only when none is
   * evictable.
   */
  reserve(
    ip: string,
    pool: AdmissionPool = "untrusted",
  ): AdmissionLease | undefined {
    const now = this.now();
    // Each pool keeps its own source and aggregate entries, so its budgets
    // are separate; the socket table is shared.
    const unpooled = admissionSources(ip);
    const sources: AdmissionSources = {
      key: `${pool}|${unpooled.key}`,
      aggregate: `${pool}|${unpooled.aggregate}`,
      coarse: `${pool}|${unpooled.coarse}`,
    };
    // The decision, all or none. Every decision charges a bucket that has a
    // limit, and an attempt charges every level or none:
    //
    // 1. Find each level: the address key, the aggregate, the coarse prefix.
    //    A level the tables do not hold and cannot take is replaced by the
    //    next coarser one, the coarse prefix by the pool's overflow bucket
    //    (a coarse prefix's limits); a full table is never by itself a reason
    //    to refuse, and nothing is evicted from it to make room.
    // 2. Check every level's attempt and socket limits, finest first; a level
    //    with no entry yet counts as nothing used. A refusal charges nothing
    //    and creates no entry, so a source past its own limit spends no
    //    coarser level's budget.
    // 3. Make room in the socket table, evicting as before; a refusal for
    //    capacity charges the source nothing either.
    // 4. Only then create the missing entries and count the attempt at every
    //    level.
    //
    // Entries are created here only for admitted attempts (departureFrames
    // also recreates the entries of an admitted socket whose own were
    // evicted after it closed), and an admitted attempt is counted at every
    // coarser level, so in one window an aggregate gains
    // at most its admitted attempts (600) in fresh address entries, and a
    // coarse prefix or the overflow bucket at most theirs (3000) in fresh
    // aggregate entries. An entry is kept from eviction for a minute after
    // its last use, so the entries one coarse prefix keeps fresh span at most
    // two windows: 6000 aggregates, or 6000 addresses (1200 an aggregate).
    const coarseHeld = this.coarse.peek(sources.coarse);
    const coarseNew = !coarseHeld && this.coarse.canTake(now);
    const overflow = coarseHeld || coarseNew ? undefined : this.overflow[pool];
    const aggregateHeld = this.aggregates.peek(sources.aggregate);
    const aggregateNew = !aggregateHeld && this.aggregates.canTake(now);
    const addressHeld = this.ips.peek(sources.key);
    const addressNew = !addressHeld && this.ips.canTake(now);
    const refusedAt = (
      tracked: boolean,
      bucket: Bucket | undefined,
      attempts: number,
      sockets: number,
    ) =>
      tracked &&
      (attemptsIn(bucket, now) >= attempts || (bucket?.active ?? 0) >= sockets);
    if (
      refusedAt(
        !!addressHeld || addressNew,
        addressHeld,
        this.limits.attemptsPerIpPerMinute,
        this.limits.connectionsPerIp,
      ) ||
      refusedAt(
        !!aggregateHeld || aggregateNew,
        aggregateHeld,
        this.limits.attemptsPerAggregatePerMinute,
        this.connectionsPerAggregate,
      ) ||
      refusedAt(
        true,
        coarseHeld ?? overflow,
        this.limits.attemptsPerCoarsePrefixPerMinute,
        this.connectionsPerCoarsePrefix,
      )
    )
      return this.refuse("source");
    if (
      this.unauthenticated >= this.unauthenticatedConnections &&
      !this.table.evictPending()
    )
      return this.refuse("capacity");
    while (this.connections >= this.limits.connections)
      if (!this.table.evictLeastValuable()) return this.refuse("capacity");
    // `canTake` walks the table as `use` does, so each level found above gets
    // its bucket here. Should an eviction just now have changed that, the
    // level is left out and the attempt is still counted at the coarser
    // ones, last on the overflow bucket.
    const coarseEntry =
      coarseHeld || coarseNew
        ? this.coarse.use(sources.coarse, now)
        : undefined;
    const coarse = coarseEntry ?? roll(overflow ?? this.overflow[pool], now);
    const aggregate =
      aggregateHeld || aggregateNew
        ? this.aggregates.use(sources.aggregate, now)
        : undefined;
    const address =
      addressHeld || addressNew ? this.ips.use(sources.key, now) : undefined;
    coarse.count++;
    if (aggregate) aggregate.count++;
    if (address) address.count++;
    // A public key is public: unproved sockets must never reserve its identity
    // quota, otherwise anyone could lock a known user's key out of the service.
    let identity = "";
    let key: Bucket | undefined;
    let identityCharge: Charge[] | undefined;
    /** Frames this socket sent before proof: its own allowance. */
    let unprovedFrames = 0;
    let current = false;
    const entry = newTableEntry();
    if (address) this.ips.open(sources.key, address);
    if (aggregate) this.aggregates.open(sources.aggregate, aggregate);
    if (coarseEntry) this.coarse.open(sources.coarse, coarseEntry);
    else coarse.active++;
    this.connections++;
    this.unauthenticated++;
    let released = false;
    /** Set once the socket closed, even while it lingers on its seat. */
    let socketClosed = false;
    /**
     * A creation was charged to the socket's levels: they hold counts for a
     * minute, so they are marked used and are not the next ones evicted,
     * even after the socket closes.
     */
    const markCharged = (now: number) => {
      if (address) this.ips.touch(sources.key, address, now);
      if (aggregate) this.aggregates.touch(sources.aggregate, aggregate, now);
      if (coarseEntry) this.coarse.touch(sources.coarse, coarseEntry, now);
    };
    /** The source's socket counts, held past release by a lingering eviction. */
    let sourceHeld = false;
    let sourceReleased = false;
    const releaseSource = () => {
      if (sourceReleased) return;
      sourceReleased = true;
      if (address) this.ips.close(sources.key, address);
      if (aggregate) this.aggregates.close(sources.aggregate, aggregate);
      if (coarseEntry) this.coarse.close(sources.coarse, coarseEntry);
      else coarse.active--;
    };
    const lease: AdmissionLease = {
      release: () => {
        if (released) return;
        released = true;
        this.table.remove(entry);
        if (key) this.identities.close(identity, key);
        this.connections--;
        if (!current) this.unauthenticated--;
        if (!sourceHeld) releaseSource();
      },
      attach: (close, holdsBytes = () => false, terminate, isOpen) => {
        if (released) return;
        // Eviction takes only open sockets (SOCKET_LINGER_MS gives the rule).
        this.table.attach(
          entry,
          () => {
            // The seat goes to the newcomer now. Bytes the socket may still
            // hold stay counted: against its address and aggregate, and in
            // the process's lingering share, until Bun has let them go.
            const holds = holdsBytes();
            if (holds && this.lingering < this.lingeringConnections) {
              sourceHeld = true;
              this.lingering++;
              this.linger(() => {
                this.lingering--;
                releaseSource();
              });
              lease.release();
              close(1013, EVICTED_CLOSE_REASON);
              return;
            }
            lease.release();
            // Open, so terminate() frees its bytes at once.
            if (holds && terminate) terminate();
            else close(1013, EVICTED_CLOSE_REASON);
          },
          isOpen,
        );
      },
      closed: (holdsBytes) => {
        if (released) return;
        socketClosed = true;
        if (!holdsBytes) {
          lease.release();
          return;
        }
        this.table.remove(entry);
        this.linger(() => {
          lease.release();
        });
      },
      authenticate: (provedIdentity) => {
        if (released) return false;
        if (key) return identity === provedIdentity;
        identity = provedIdentity;
        const candidate = this.identities.use(identity, this.now())!;
        if (candidate.active >= this.limits.connectionsPerIdentity)
          return false;
        key = candidate;
        this.identities.open(identity, key);
        return true;
      },
      current: () => {
        if (released || !key || current) return;
        current = true;
        this.unauthenticated--;
        this.table.authenticated(entry, identity);
      },
      // A join that completes after the socket closed (lingering on its
      // seat) does not put it back in the room index.
      joinedRoom: (roomId) => {
        if (!released && current && !socketClosed)
          this.table.joined(entry, roomId);
      },
      leftRoom: (roomId) => {
        if (!released) this.table.left(entry, roomId);
      },
      activity: () => {
        if (!released) this.table.touch(entry);
      },
      message: () => {
        if (released) return false;
        const now = this.now();
        if (key)
          return (
            ++this.identities.use(identity, now)!.messages <=
            this.limits.messagesPerIdentityPerMinute
          );
        // Before proof: the socket's own allowance and nothing shared.
        return ++unprovedFrames <= this.limits.unprovedFramesPerSocket;
      },
      roomMutation: () =>
        !released &&
        !!key &&
        ++this.identities.use(identity, this.now())!.rooms <=
          this.limits.roomMutationsPerIdentityPerMinute,
      offlineAnnouncement: () =>
        !!key &&
        ++this.identities.use(identity, this.now())!.offline <=
          MAX_OFFLINE_ANNOUNCEMENTS_PER_IDENTITY_PER_MINUTE,
      departureFrames: (frames) => {
        const now = this.now();
        // Looked up again rather than captured: a bucket evicted while idle
        // is replaced by a new one under the same key. A level the tables
        // cannot hold is replaced by the next coarser one, the overflow
        // bucket last, as in reserve.
        // Each level on its own, as in reserve: a tracked address or
        // aggregate is charged whether or not its coarse prefix is.
        const wide = this.coarse.use(sources.coarse, now);
        const top = wide ?? roll(this.overflow[pool], now);
        const prefix = this.aggregates.use(sources.aggregate, now);
        const source = this.ips.use(sources.key, now);
        if (
          (source &&
            source.departures + frames >
              MAX_DEPARTURE_FRAMES_PER_SOURCE_PER_MINUTE) ||
          (prefix &&
            prefix.departures + frames >
              MAX_DEPARTURE_FRAMES_PER_AGGREGATE_PER_MINUTE) ||
          top.departures + frames >
            MAX_DEPARTURE_FRAMES_PER_COARSE_PREFIX_PER_MINUTE
        )
          return false;
        if (source) source.departures += frames;
        if (prefix) prefix.departures += frames;
        top.departures += frames;
        return true;
      },
      rosterSnapshot: () => {
        if (released || !key) return false;
        const now = this.now();
        const bucket = this.identities.use(identity, now)!;
        bucket.snapshots ??= fullBucket(this.limits.rosterSnapshotBurst, now);
        return take(
          bucket.snapshots,
          now,
          this.limits.rosterSnapshotBurst,
          this.limits.rosterSnapshotIntervalMs,
        );
      },
      peersRequest: () => {
        if (released || !key) return false;
        const now = this.now();
        const bucket = this.identities.use(identity, now)!;
        const burst = this.limits.roomsPerIdentity;
        bucket.peers ??= fullBucket(burst, now);
        return take(
          bucket.peers,
          now,
          burst,
          60_000 / this.limits.peersRequestsPerIdentityPerMinute,
        );
      },
      introductions: (roomId) => {
        if (released || !key) return false;
        const now = this.now();
        const rooms = (this.identities.use(identity, now)!.introductions ??=
          new Map());
        let bucket = rooms.get(roomId);
        if (!bucket) {
          // Only rooms the identity is in reach here; a full map drops its
          // oldest room, as one the identity has left.
          if (rooms.size >= this.limits.roomsPerIdentity)
            rooms.delete(rooms.keys().next().value!);
          rooms.set(
            roomId,
            (bucket = fullBucket(this.limits.introductionBurst, now)),
          );
        }
        return take(
          bucket,
          now,
          this.limits.introductionBurst,
          60_000 / this.limits.introductionsPerTargetPerMinute,
        );
      },
      // Creation needs a proved socket; unproved ones only read.
      newIdentity: () => {
        if (released || !key) return false;
        const now = this.now();
        const charges = this.charges("identity", now, {
          address,
          aggregate,
          coarse,
        });
        if (!takeAll(charges, now)) return false;
        identityCharge = charges;
        markCharged(now);
        return true;
      },
      refundIdentity: () => {
        if (identityCharge) giveBack(identityCharge);
        identityCharge = undefined;
      },
      canAddMembership: (createdAt) => {
        if (released || !key) return false;
        const now = this.now();
        const charges = this.charges(
          "membership",
          now,
          { address, aggregate, coarse },
          { identity, createdAt },
        );
        return holdsAll(charges, now);
      },
      newMembership: (createdAt) => {
        if (released || !key) return false;
        const now = this.now();
        const charges = this.charges(
          "membership",
          now,
          { address, aggregate, coarse },
          { identity, createdAt },
        );
        if (!takeAll(charges, now)) return false;
        markCharged(now);
        return true;
      },
    };
    return lease;
  }

  /**
   * The buckets one creation is charged to: the identity's age allowance (a
   * membership only), the source key and its aggregate where the tables
   * track them, and its coarse prefix or the overflow bucket. These are this
   * worker's; the fleet-wide budgets (NEW_IDENTITIES_PER_MINUTE,
   * NEW_MEMBERSHIPS_PER_MINUTE) are charged in PostgreSQL, in the
   * transaction that creates the row (src/db/creationWindow.ts).
   */
  private charges(
    kind: Creation,
    now: number,
    levels?: { address?: Bucket; aggregate?: Bucket; coarse: Bucket },
    member?: { identity: string; createdAt?: Date },
  ): Charge[] {
    const charges: Charge[] = [];
    if (member) {
      const ageHours = member.createdAt
        ? Math.max(0, Math.floor((now - member.createdAt.getTime()) / HOUR_MS))
        : 0;
      const allowance = Math.min(
        this.limits.roomsPerIdentity,
        this.limits.newMembershipsPerNewIdentity +
          ageHours * this.limits.membershipAllowancePerHourOfAge,
      );
      const bucket = this.identities.use(member.identity, now)!;
      // One a minute, up to the age's allowance; created full.
      charges.push([
        (bucket.memberships ??= fullBucket(allowance, now)),
        allowance,
        60_000,
      ]);
    }
    // The levels the socket's lease holds: an address or aggregate the tables
    // could not take is replaced by the next coarser level (reserve).
    if (levels) {
      const { address: source, aggregate, coarse } = levels;
      const [perSource, perAggregate, perCoarse] =
        kind === "identity"
          ? [
              this.limits.newIdentitiesPerSourcePerMinute,
              this.limits.newIdentitiesPerAggregatePerMinute,
              this.limits.newIdentitiesPerCoarsePrefixPerMinute,
            ]
          : [
              this.limits.newMembershipsPerSourcePerMinute,
              this.limits.newMembershipsPerAggregatePerMinute,
              this.limits.newMembershipsPerCoarsePrefixPerMinute,
            ];
      const field = kind === "identity" ? "identities" : "memberships";
      if (source)
        charges.push(
          perMinute((source[field] ??= fullBucket(perSource, now)), perSource),
        );
      if (aggregate)
        charges.push(
          perMinute(
            (aggregate[field] ??= fullBucket(perAggregate, now)),
            perAggregate,
          ),
        );
      // The coarse prefix, or the overflow bucket for a source no table
      // tracks: some level always.
      charges.push(
        perMinute((coarse[field] ??= fullBucket(perCoarse, now)), perCoarse),
      );
    }
    return charges;
  }
}

export const admission = new AdmissionController();

/**
 * The bracketed canonical form of an IPv6 address, or undefined when URL
 * parsing rejects it. node:net accepts some forms URL does not, such as a zone
 * id (`fe80::1%en0`) or a dotted IPv4 tail after `::` in a non-mapped address.
 */
const canonicalIpv6 = (address: string): string | undefined => {
  try {
    return new URL(`http://[${address}]`).hostname;
  } catch {
    return undefined;
  }
};

/** One spelling of an address, for comparing a peer with a configured one. */
const proxyKey = (address: string): string | undefined => {
  if (isIP(address) === 4) return address;
  const canonical = canonicalIpv6(address)?.slice(1, -1);
  // URL canonicalization writes an IPv4-mapped address in hex.
  const mapped = canonical?.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!mapped) return canonical;
  const [high, low] = [parseInt(mapped[1]!, 16), parseInt(mapped[2]!, 16)];
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
};

/**
 * TRUSTED_PROXY_ADDRESSES: a comma-separated list of IP addresses whose
 * X-Real-IP names the client, such as the private address of the host whose
 * Caddy fronts this one (the relay host trusts the signaling host's). An
 * entry that is not an IP address stops the server at startup.
 */
export const trustedProxyAddresses = (
  value: string | undefined,
): ReadonlySet<string> => {
  const addresses = new Set<string>();
  for (const entry of value?.split(",") ?? []) {
    const address = entry.trim();
    if (!address) continue;
    const key = isIP(address) ? proxyKey(address) : undefined;
    if (!key)
      throw Error("TRUSTED_PROXY_ADDRESSES must list IP addresses only");
    addresses.add(key);
  }
  return addresses;
};
let configuredProxies: ReadonlySet<string> | undefined;
/** This process's TRUSTED_PROXY_ADDRESSES, read once. */
export const configuredTrustedProxies = (): ReadonlySet<string> =>
  (configuredProxies ??= trustedProxyAddresses(
    process.env.TRUSTED_PROXY_ADDRESSES,
  ));

/**
 * Only a trusted proxy may supply the address: a loopback one when
 * `trustLocalProxy` (TRUST_LOCAL_PROXY=true), and one at an address in
 * `trustedProxies`. Arbitrary forwarded headers never win. Undefined refuses
 * the upgrade, for unparseable input of any kind.
 */
export const admissionAddress = (
  remote: string | undefined,
  forwarded: string | null,
  trustLocalProxy: boolean,
  trustedProxies: ReadonlySet<string> = configuredTrustedProxies(),
): string | undefined => {
  if (!remote || !isIP(remote)) return undefined;
  const loopback =
    remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  const proxied =
    (trustLocalProxy && loopback) || trustedProxies.has(proxyKey(remote)!);
  const address = proxied ? forwarded : remote;
  if (!address || !isIP(address)) return undefined;
  return isIP(address) === 6 ? canonicalIpv6(address) : address;
};

/**
 * The accounting keys of an HTTP request's client (admissionAddress), or
 * one shared "unparseable" bucket when its address cannot be read.
 */
export const requestSources = (
  remote: string | undefined,
  request: Request,
): AdmissionSources => {
  const address = admissionAddress(
    remote,
    request.headers.get("x-real-ip"),
    process.env.TRUST_LOCAL_PROXY === "true",
  );
  return address
    ? admissionSources(address)
    : { key: "unparseable", aggregate: "unparseable", coarse: "unparseable" };
};
