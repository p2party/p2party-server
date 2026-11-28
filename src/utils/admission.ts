import { isIP } from "node:net";

import { MAX_SIGNALING_MESSAGE_CHARS } from "./signalingProtocol";
import { newTableEntry, SocketTable } from "./socketTable";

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

export const admissionLimits = Object.freeze({
  /**
   * The socket table: open sockets, and upgrades in progress, per process.
   * Sized so a full table of idle authenticated sockets, each also holding
   * MAX_SOCKET_BACKLOG_BYTES, fits 3 GiB of a 4 GB worker. Measured with Bun
   * 1.4.4: 2048 idle authenticated sockets added 61 MiB to the worker's
   * resident set, about 30 KiB each (18.6 KiB each at 4096), so 32 KiB plus
   * the 1 MiB backlog is 1056 KiB per socket, and 2816 * 1056 KiB = 2904 MiB.
   */
  connections: integer("MAX_CONNECTIONS", 2816, 1000000),
  /**
   * Sockets per source key (an IPv4 address or IPv6 /64). Carrier-grade NAT
   * puts many honest users behind one IPv4 address, so it is not lower.
   */
  connectionsPerIp: integer("MAX_CONNECTIONS_PER_IP", 32, 10000),
  /**
   * The share of the socket table one aggregate (an IPv4 /24 or an IPv6 /48)
   * may hold, in percent: 140 sockets at the default table. Any n aggregates
   * hold at most n times this share, so fewer than 20 can never fill the
   * table and fewer than 10 hold less than half. One /24 of a carrier's NAT
   * pool shares it.
   */
  aggregateSharePercent: integer("MAX_SHARE_PERCENT_PER_AGGREGATE", 5, 100),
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
  connectionsPerIdentity: integer("MAX_CONNECTIONS_PER_IDENTITY", 4, 100, 2),
  attemptsPerIpPerMinute: integer(
    "CONNECTION_ATTEMPTS_PER_IP_PER_MINUTE",
    60,
    10000,
  ),
  /**
   * Upgrade attempts per aggregate (IPv4 /24, IPv6 /48) per minute: ten
   * addresses' worth. Without it a /48's 65,536 /64s, or a /24's 256
   * addresses, would each have their own 60.
   */
  attemptsPerAggregatePerMinute: integer(
    "CONNECTION_ATTEMPTS_PER_AGGREGATE_PER_MINUTE",
    600,
    1000000,
  ),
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
   * the last minute refuses new keys, so filling it takes this many distinct
   * keys inside one minute.
   */
  trackedAddresses: integer("MAX_TRACKED_ADDRESSES", 100000, 10000000),
  newIdentitiesPerMinute: integer("NEW_IDENTITIES_PER_MINUTE", 120, 10000),
  newMembershipsPerMinute: integer("NEW_MEMBERSHIPS_PER_MINUTE", 600, 100000),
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
});

/**
 * How long a closed socket that still held unsent bytes keeps its admission
 * lease (socketSend.ts). Bun keeps such a socket's bytes until the client reads
 * them or its close timeout ends the connection. Measured with Bun 1.4.4: 100
 * sockets holding 1 MiB each kept the memory for 16 to 20 seconds after
 * close(). Keeping the lease until then counts those bytes against the
 * socket's source and the socket table, so a source cannot close and reopen
 * sockets to hold more than its share of MAX_SOCKET_BACKLOG_BYTES.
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

/**
 * Take `cost` tokens from a bucket that holds at most `capacity` and gains one
 * token every `intervalMs`; false, with nothing taken, when it holds fewer.
 */
const take = (
  bucket: TokenBucket,
  now: number,
  capacity: number,
  intervalMs: number,
  cost = 1,
): boolean => {
  bucket.tokens = Math.min(
    capacity,
    bucket.tokens + Math.max(0, now - bucket.at) / intervalMs,
  );
  bucket.at = now;
  if (bucket.tokens < cost) return false;
  bucket.tokens -= cost;
  return true;
};

/**
 * One source key (an IPv4 address or an IPv6 /64) may take at most this share
 * of a process-wide creation budget (new identities, new memberships) in one
 * window.
 */
export const MAX_CREATION_SHARE_PERCENT_PER_SOURCE = 5;
/**
 * One IPv6 /48 may take at most this share of a process-wide creation budget
 * in one window, and of the process-wide socket pool. A /48 holds 65,536 /64s,
 * so without it twenty /64s at 5% each would exhaust a budget.
 */
export const MAX_SHARE_PERCENT_PER_IPV6_48 = 10;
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
export const MAX_DEPARTURE_FRAMES_PER_SOURCE_PER_MINUTE =
  MAX_OFFLINE_ANNOUNCEMENTS_PER_IDENTITY_PER_MINUTE *
  MAX_FRAMES_PER_OFFLINE_ANNOUNCEMENT;
/**
 * The same budget for a whole aggregate (an IPv4 /24 or an IPv6 /48, whose
 * addresses or /64s each have their own): twice a source key's.
 */
export const MAX_DEPARTURE_FRAMES_PER_AGGREGATE_PER_MINUTE =
  2 * MAX_DEPARTURE_FRAMES_PER_SOURCE_PER_MINUTE;

/** At least one unit, so a small configured budget stays usable. */
const share = (budget: number, percent: number): number =>
  Math.max(1, Math.floor((budget * percent) / 100));

export interface AdmissionSources {
  /** The IPv4 address, or the /64 prefix of an IPv6 address. */
  key: string;
  /** The IPv4 /24 or the IPv6 /48 that holds `key`. */
  aggregate: string;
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
  };
};

/**
 * A source bucket untouched for this long holds no state: every counter in it
 * is per minute, and every refilling bucket in it refills within a minute.
 */
const BUCKET_REST_MS = 60_000;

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
}

/**
 * Rate and socket buckets, bounded at `capacity` entries apart from buckets
 * with open sockets, which are never evicted and which MAX_CONNECTIONS bounds.
 *
 * A newcomer to a full table takes the place of the least recently used idle
 * bucket (no open socket). With `keepActive`, a bucket used within the last
 * minute still holds counts that matter, so it is kept and the newcomer's key
 * is refused instead (`use` returns undefined): churning through fresh keys
 * then cannot reset another key's budget. Without it, as for identities, the
 * idle bucket is evicted whatever it holds. Each operation is O(1) amortized.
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
      bucket = {
        start: now,
        used: now,
        count: 0,
        active: 0,
        messages: 0,
        rooms: 0,
        offline: 0,
        departures: 0,
      };
      this.buckets.set(key, bucket);
    } else if (now - bucket.start >= 60000) {
      bucket.start = now;
      bucket.count = 0;
      bucket.messages = 0;
      bucket.rooms = 0;
      bucket.offline = 0;
      bucket.departures = 0;
    }
    bucket.used = now;
    if (bucket.active === 0) {
      // Re-inserting moves the key to the most recently used end.
      this.idle.delete(key);
      this.idle.set(key, bucket);
    }
    return bucket;
  }

  open(key: string, bucket: Bucket): void {
    if (bucket.active++ === 0) this.idle.delete(key);
  }

  close(key: string, bucket: Bucket): void {
    if (--bucket.active === 0) this.idle.set(key, bucket);
  }
}

type Creation = "identity" | "membership";
interface CreationWindow {
  start: number;
  count: number;
  /** Creations per source key and per aggregate in this window; at most 2 * `count` entries. */
  bySource: Map<string, number>;
  /** Creations in this window charged without a lease (process budget only). */
  leaseless: number;
}

/** Why the last refused reservation was refused. */
export type AdmissionRefusal = "source" | "capacity";

/** The close reason sent to a socket evicted to admit a newcomer. */
export const EVICTED_CLOSE_REASON = "Signaling server is at capacity";

export interface AdmissionLease {
  release(): void;
  /**
   * The upgraded socket opened: from now on it can be evicted, with
   * `close(1013, EVICTED_CLOSE_REASON)`, to admit a newcomer to a full table.
   */
  attach(close: (code: number, reason: string) => void): void;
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
  /** Charge one new durable identity to this socket's source key and /48, then the process. */
  newIdentity(): boolean;
  /**
   * Give back this socket's identity charge: its insert did not win, or was
   * undone. A no-op once the window it was charged to has ended.
   */
  refundIdentity(): void;
  /** Whether newMembership() would succeed now. Charges nothing. */
  canAddMembership(): boolean;
  /** Charge one new room membership to this socket's source key and /48, then the process. */
  newMembership(): boolean;
}

/** Fixed windows and least-recently-used eviction keep admission accounting bounded. */
export class AdmissionController {
  /** Keyed by `AdmissionSources.key`, not by the raw address. */
  private ips: BucketTable;
  /** IPv4 /24 and IPv6 /48 prefixes. */
  private aggregates: BucketTable;
  private identities: BucketTable;
  private table = new SocketTable();
  /** Leases held, open or still upgrading. */
  private connections = 0;
  /** Leases whose socket has not become current. */
  private unauthenticated = 0;
  /** Why the last reservation that returned undefined was refused. */
  lastRefusal: AdmissionRefusal | undefined;
  private created: Record<Creation, CreationWindow> = {
    identity: { start: 0, count: 0, bySource: new Map(), leaseless: 0 },
    membership: { start: 0, count: 0, bySource: new Map(), leaseless: 0 },
  };
  constructor(
    private readonly limits = admissionLimits,
    private readonly now = Date.now,
  ) {
    this.ips = new BucketTable(limits.trackedAddresses, true);
    this.aggregates = new BucketTable(limits.trackedAddresses, true);
    this.identities = new BucketTable(limits.trackedAddresses);
  }

  /** Sockets one aggregate may hold (MAX_SHARE_PERCENT_PER_AGGREGATE). */
  get connectionsPerAggregate(): number {
    return share(this.limits.connections, this.limits.aggregateSharePercent);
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
   * A lease for one upgrade from `ip`, or undefined (see lastRefusal).
   *
   * The source's own budgets are checked first: attempts a minute and sockets
   * per address and per aggregate. Only then, when the socket table is full or
   * the unauthenticated share is taken, is a socket evicted to make room
   * (socketTable.ts); the upgrade is refused for capacity only when none is
   * evictable.
   */
  reserve(ip: string): AdmissionLease | undefined {
    const now = this.now();
    const sources = admissionSources(ip);
    const address = this.ips.use(sources.key, now);
    const aggregate = address && this.aggregates.use(sources.aggregate, now);
    if (!address || !aggregate) return this.refuse("source");
    // Both counted before either is checked: a refused attempt still counts.
    address.count++;
    aggregate.count++;
    if (
      address.count > this.limits.attemptsPerIpPerMinute ||
      aggregate.count > this.limits.attemptsPerAggregatePerMinute ||
      address.active >= this.limits.connectionsPerIp ||
      aggregate.active >= this.connectionsPerAggregate
    )
      return this.refuse("source");
    if (
      this.unauthenticated >= this.unauthenticatedConnections &&
      !this.table.evictPending()
    )
      return this.refuse("capacity");
    while (this.connections >= this.limits.connections)
      if (!this.table.evictLeastValuable()) return this.refuse("capacity");
    // A public key is public: unproved sockets must never reserve its identity
    // quota, otherwise anyone could lock a known user's key out of the service.
    let identity = "";
    let key: Bucket | undefined;
    let identityCharge: CreationWindow | undefined;
    let current = false;
    const entry = newTableEntry();
    this.ips.open(sources.key, address);
    this.aggregates.open(sources.aggregate, aggregate);
    this.connections++;
    this.unauthenticated++;
    let released = false;
    const lease: AdmissionLease = {
      release: () => {
        if (released) return;
        released = true;
        this.table.remove(entry);
        this.ips.close(sources.key, address);
        this.aggregates.close(sources.aggregate, aggregate);
        if (key) this.identities.close(identity, key);
        this.connections--;
        if (!current) this.unauthenticated--;
      },
      attach: (close) => {
        if (released) return;
        this.table.attach(entry, () => {
          lease.release();
          close(1013, EVICTED_CLOSE_REASON);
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
      joinedRoom: (roomId) => {
        if (!released && current) this.table.joined(entry, roomId);
      },
      leftRoom: (roomId) => {
        if (!released) this.table.left(entry, roomId);
      },
      activity: () => {
        if (!released) this.table.touch(entry);
      },
      message: () => {
        if (released) return false;
        const bucket = key
          ? this.identities.use(identity, this.now())
          : this.ips.use(sources.key, this.now());
        return (
          !!bucket &&
          ++bucket.messages <= this.limits.messagesPerIdentityPerMinute
        );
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
        // is replaced by a new one under the same key. A full table that
        // keeps every bucket refuses the announcement.
        const source = this.ips.use(sources.key, now);
        const prefix = source && this.aggregates.use(sources.aggregate, now);
        if (
          !source ||
          !prefix ||
          source.departures + frames >
            MAX_DEPARTURE_FRAMES_PER_SOURCE_PER_MINUTE ||
          prefix.departures + frames >
            MAX_DEPARTURE_FRAMES_PER_AGGREGATE_PER_MINUTE
        )
          return false;
        source.departures += frames;
        prefix.departures += frames;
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
      // Creation needs a proved socket; unproved ones only read.
      newIdentity: () => {
        if (released || !key) return false;
        identityCharge = this.charge("identity", sources);
        return identityCharge !== undefined;
      },
      refundIdentity: () => {
        if (identityCharge) this.refund("identity", identityCharge, sources);
        identityCharge = undefined;
      },
      canAddMembership: () =>
        !released && !!key && this.create("membership", sources, false),
      newMembership: () =>
        !released && !!key && this.create("membership", sources),
    };
    return lease;
  }

  /** With `charge` false, only reports whether the creation would be admitted. */
  private create(
    kind: Creation,
    sources?: AdmissionSources,
    charge = true,
  ): boolean {
    return charge
      ? this.charge(kind, sources) !== undefined
      : this.admits(kind, sources);
  }

  private admits(kind: Creation, sources?: AdmissionSources): boolean {
    const window = this.window(kind);
    const limits = this.charges(kind, sources);
    return (
      limits.every(
        ([source, limit]) => (window.bySource.get(source) ?? 0) < limit,
      ) && window.count < this.budget(kind)
    );
  }

  /** Charge one creation; the window charged, or undefined when refused. */
  private charge(
    kind: Creation,
    sources?: AdmissionSources,
  ): CreationWindow | undefined {
    if (!this.admits(kind, sources)) return undefined;
    const window = this.window(kind);
    for (const [source] of this.charges(kind, sources))
      window.bySource.set(source, (window.bySource.get(source) ?? 0) + 1);
    window.count++;
    if (!sources) window.leaseless++;
    return window;
  }

  /** Undo one charge, if the window it was made in is still the current one. */
  private refund(
    kind: Creation,
    window: CreationWindow,
    sources?: AdmissionSources,
  ): void {
    if (this.created[kind] !== window || window.count === 0) return;
    window.count--;
    if (!sources) window.leaseless = Math.max(0, window.leaseless - 1);
    for (const [source] of this.charges(kind, sources)) {
      const count = (window.bySource.get(source) ?? 0) - 1;
      if (count > 0) window.bySource.set(source, count);
      else window.bySource.delete(source);
    }
  }

  private budget(kind: Creation): number {
    return kind === "identity"
      ? this.limits.newIdentitiesPerMinute
      : this.limits.newMembershipsPerMinute;
  }

  /** The kind's current window, started afresh once a minute has passed. */
  private window(kind: Creation): CreationWindow {
    const now = this.now();
    if (now - this.created[kind].start >= 60000)
      this.created[kind] = {
        start: now,
        count: 0,
        bySource: new Map(),
        leaseless: 0,
      };
    return this.created[kind];
  }

  /**
   * The source key and its /48, with each one's share of the budget. They are
   * checked before the process budget, and their counts belong to the process
   * window, so neither can take more than its share of any one window.
   */
  private charges(
    kind: Creation,
    sources?: AdmissionSources,
  ): [string, number][] {
    const budget = this.budget(kind);
    const charges: [string, number][] = [];
    if (sources) {
      charges.push([
        sources.key,
        share(budget, MAX_CREATION_SHARE_PERCENT_PER_SOURCE),
      ]);
      // Creation budgets charge an IPv6 /48; an IPv4 /24 is not charged.
      if (sources.key.endsWith("/64"))
        charges.push([
          sources.aggregate,
          share(budget, MAX_SHARE_PERCENT_PER_IPV6_48),
        ]);
    }
    return charges;
  }

  /** Process-wide budget only, for callers that hold no socket lease. */
  newIdentity(): boolean {
    return this.create("identity");
  }

  /** Give back one leaseless identity charge of the current window. */
  refundIdentity(): void {
    const window = this.created.identity;
    if (window.leaseless > 0) this.refund("identity", window);
  }

  /** Process-wide budget only, for callers that hold no socket lease. Charges nothing. */
  canAddMembership(): boolean {
    return this.create("membership", undefined, false);
  }

  /** Process-wide budget only, for callers that hold no socket lease. */
  newMembership(): boolean {
    return this.create("membership");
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

/**
 * Only a loopback proxy may supply the address; arbitrary forwarded headers
 * never win. Undefined refuses the upgrade, for unparseable input of any kind.
 */
export const admissionAddress = (
  remote: string | undefined,
  forwarded: string | null,
  trustLocalProxy: boolean,
): string | undefined => {
  if (!remote || !isIP(remote)) return undefined;
  const loopback =
    remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  const address = trustLocalProxy && loopback ? forwarded : remote;
  if (!address || !isIP(address)) return undefined;
  return isIP(address) === 6 ? canonicalIpv6(address) : address;
};
