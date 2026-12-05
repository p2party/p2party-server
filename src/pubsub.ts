import pg from "pg";
import { retireWorker, WORKER_LEASE_MS } from "./db/workerLease";
import { expireCreationWindows } from "./db/creationWindow";
import {
  MAINTENANCE_TASKS,
  underMaintenanceLock,
  type MaintenanceDatabase,
} from "./db/maintenance";
import databaseDeadlines from "./db/deadlines.json";

import { postgresConnection } from "./db/ssl";
import { SERVER_ID } from "./serverId";
import { pgPool, prisma } from "./prismaClient";
import { SiblingMesh, type SiblingMessage } from "./siblings";
import { DOOR_SIBLING_TAGS, doorRegistry } from "./door/registry";
import type { DoorSiblingMessage } from "./door/registry";
import { createBatcher } from "./utils/batch";
import {
  knownMember,
  learnMembership,
  membershipEpoch,
} from "./utils/roomMembership";
import { wsClients } from "./wsServer";
import { peerLogTag } from "./utils/logTag";
import { describeError } from "./utils/logError";
import {
  evictSocket,
  hasPendingActivation,
  isCurrentVerifiedSocket,
} from "./utils/socketAuth";

import type { ProcessPrismaClient } from "./prismaClient";
import type { P2PartyWSClient } from "./wsServer";
import type { RoutingClaim } from "./utils/peerIdentity";
import { sendBounded } from "./utils/socketSend";

/**
 * Cross-instance signal routing.
 *
 * Supported production currently runs one signaling process because one
 * identity's room mutations are ordered only within a process (sessions are
 * fenced across processes: evictReplacedClaim). Operators can explicitly opt into
 * multiple Caddy upstreams, and each process then holds its own in-memory
 * `wsClients` map. With N workers, a pair shares a process with probability
 * 1/N. Without the routing below, every other pair's offer, answer and ICE
 * candidates are looked up in the wrong map, miss, and are dropped in silence.
 *
 * So each process claims a `SERVER_ID`, records it on every peer row it holds a
 * socket for, and delivers to peers it does not hold by writing a PendingSignal
 * row and a NOTIFY on the owning process's channel, in one statement on the
 * pool. The owner wakes, drains its rows, and delivers locally.
 *
 * Processes of one host (SIGNALING_WORKERS > 1, or any that share
 * SIGNALING_SIBLING_DIR) hand each other the same frames over local Unix
 * sockets instead (siblings.ts): no row, no WAL, no NOTIFY. Each also
 * announces which identities' sockets it holds, so a relayed frame between
 * two members held by two siblings needs no query at all. PostgreSQL stays
 * the path to every other instance, and to a sibling whose link is down.
 */

export { SERVER_ID };

const CHANNEL = `server_${SERVER_ID}`;
/** Catches anything a lost NOTIFY would otherwise strand. */
const SAFETY_POLL_MS = 5_000;
/** Fail fast instead of hanging: see the note at the pg.Client construction. */
const CONNECT_TIMEOUT_MS = databaseDeadlines.listenMs;
/**
 * The longest one drain pass may take before it is abandoned and the next
 * wake-up may start a fresh one. The pool also bounds each SQL operation. A healthy pass is one indexed
 * read, local sends and one delete. Twice the safety poll, so a slow but
 * working database is not cut off at every poll; a stalled pass then delays
 * delivery by at most this plus one safety poll (15 s), well inside the
 * PENDING_SIGNAL_MAX_AGE_MS (120 s) after which queued rows are swept, so the
 * rows queued meanwhile are still there for the fresh pass.
 */
export const PENDING_SIGNAL_PASS_DEADLINE_MS = 2 * SAFETY_POLL_MS;
/**
 * A queued offer, answer or ICE candidate is stale long before this. Older
 * rows are deleted whichever process they are addressed to: a live owner
 * drains within one safety poll, so an older row belongs to a dead process or
 * to a peer that never came back.
 */
export const PENDING_SIGNAL_MAX_AGE_MS = 120_000;
/**
 * How often the age sweep runs. While no more than one run's batches of rows
 * age out per period, a row lives at most MAX_AGE plus this.
 */
const PENDING_SIGNAL_SWEEP_MS = 30_000;
/**
 * How often each process checks that the claims of its current sockets are
 * still its own. It bounds how long a socket replaced on another instance can
 * stay live when the eviction row for it is lost.
 */
export const CLAIM_RECONCILIATION_MS = 30_000;
/** Peer ids one reconciliation query names. */
const CLAIM_RECONCILIATION_BATCH = 1_000;
/** Rows one delete statement may remove, as in room retention. */
export const PENDING_SIGNAL_SWEEP_BATCH = 1_000;
/** Batches one sweep run may delete, so a run is bounded after an outage. */
export const PENDING_SIGNAL_SWEEP_MAX_BATCHES = 10;
/** Prefix of the LISTEN session's application_name; see routingSessionName. */
const ROUTING_SESSION_PREFIX = "p2party-signaling:";
/**
 * PostgreSQL closes the LISTEN session of a host that vanished without a TCP
 * reset within about a minute, instead of the operating system's defaults of
 * two hours idle or about fifteen minutes with data unacknowledged, so its
 * liveness ends with it. Keepalive values are seconds; the user timeout is
 * milliseconds (PostgreSQL 12 and later).
 */
const SESSION_KEEPALIVE = {
  tcp_keepalives_idle: "30",
  tcp_keepalives_interval: "10",
  tcp_keepalives_count: "3",
  tcp_user_timeout: "60000",
} as const;

let listenClient: pg.Client | undefined;
let stopListener: (() => void) | undefined;
/**
 * Reconnection of a lost LISTEN connection: the first attempt waits half to
 * all of LISTEN_RETRY_MIN_MS, and each failed one doubles the wait up to
 * LISTEN_RETRY_MAX_MS, so a restarted database is not met by every worker at
 * once and a worker that cannot reach it tries at least every 3 seconds. The
 * safety poll (SAFETY_POLL_MS) delivers meanwhile.
 */
export const LISTEN_RETRY_MIN_MS = 100;
export const LISTEN_RETRY_MAX_MS = 3000;
let safetyPoll: ReturnType<typeof setInterval> | undefined;
let pendingSignalSweep: ReturnType<typeof setInterval> | undefined;
let claimReconciliation: ReturnType<typeof setInterval> | undefined;

type RoutingStore = Pick<ProcessPrismaClient, "peer" | "pendingSignal">;

/**
 * What queueing a row for another process needs: one statement on the pool
 * (queueForServer). The Prisma client has it.
 */
export type RoutingQueue = Pick<ProcessPrismaClient, "$queryRaw">;

/**
 * The pool rows are queued through, set once routing is initialised. Until
 * then nothing is queued, so a unit test that never runs initPubSub cannot
 * open a database connection through a relay.
 */
let routingQueue: RoutingQueue | undefined;

/** This process's links to its siblings on this host, when configured. */
let mesh: SiblingMesh | undefined;

/** Which sibling holds which identity's current socket, as each announced. */
const siblingPresence = new Map<
  string,
  { serverId: string; generation: string }
>();

/**
 * The sibling holding `peerId`'s current socket and its generation, by the
 * sibling's own announcement, while its link is open; undefined otherwise. A
 * hint: the sibling delivers only to a socket it still holds.
 */
export const siblingPresenceOf = (
  peerId: string,
): { serverId: string; generation: string } | undefined => {
  const entry = siblingPresence.get(peerId);
  return entry && mesh?.linked(entry.serverId) ? entry : undefined;
};

/** How often each worker reads which workers are live (checkFleet). */
const FLEET_CHECK_MS = 1_000;
/** How long one read of the live workers is trusted, from when it began. */
export const FLEET_TRUST_MS = 1_500;
/**
 * How long a worker that finds others live waits, after its lease row
 * commits, before it accepts sockets (awaitFleetNotice): longer than
 * FLEET_TRUST_MS, so every worker that trusts its registry has read the
 * newcomer's row, and stopped trusting it, before the newcomer can take any
 * of its claims.
 */
export const FLEET_NOTICE_MS = 2_000;

/** The live workers as last read, and when that read began. */
let fleet: { live: string[]; readAt: number } | undefined;
let fleetCheck: ReturnType<typeof setInterval> | undefined;

/**
 * Whether a relay may trust this process's registry for a target held here,
 * without reading the target's claim (findRoomPeers.ts, relayFromSibling).
 *
 * Only when every live worker in the fleet, as read less than
 * FLEET_TRUST_MS ago, is this process or a sibling linked both ways: a
 * session that replaces a socket here can then only have committed on a
 * sibling, whose eviction arrives over its link within a fraction of a
 * millisecond of that commit. A replacement on another host's worker is
 * announced through PostgreSQL, which can take seconds, and frames meant for
 * the new session would reach the replaced socket meanwhile; with any such
 * worker live, or a sibling's link down either way, relays read the claim, as
 * before. A worker that starts while others are live accepts no socket for
 * FLEET_NOTICE_MS, so it cannot take a claim from a worker that has not yet
 * read its row.
 */
export const localRegistryTrusted = (now = performance.now()): boolean =>
  fleet !== undefined &&
  now - fleet.readAt < FLEET_TRUST_MS &&
  fleet.live.every(
    (serverId) =>
      serverId === SERVER_ID || mesh?.linkedBothWays(serverId) === true,
  );

const liveWorkerIds = async (): Promise<string[]> =>
  (
    await pgPool.query<{ serverId: string }>({
      name: "p2party-live-workers",
      text: `SELECT "serverId" FROM "Worker"
        WHERE "lastSeenAt" > now() - $1::integer * interval '1 millisecond'`,
      values: [WORKER_LEASE_MS],
    })
  ).rows.map(({ serverId }) => serverId);

const checkFleet = async (): Promise<void> => {
  const readAt = performance.now();
  try {
    fleet = { live: await liveWorkerIds(), readAt };
  } catch {
    fleet = undefined;
  }
};

/**
 * Before this worker accepts sockets: when other workers are live, wait
 * FLEET_NOTICE_MS (see localRegistryTrusted). A worker alone starts at once.
 */
export const awaitFleetNotice = async (): Promise<void> => {
  const others = (await liveWorkerIds()).filter((id) => id !== SERVER_ID);
  if (others.length > 0) await Bun.sleep(FLEET_NOTICE_MS);
};

/** Frames for a socket of this process that is still activating. */
const held = new Map<
  string,
  { frames: string[]; bytes: number; since: number }
>();
/** At most this many frames, and bytes, wait for one activating socket. */
const HELD_FRAMES = 64;
const HELD_BYTES = 1024 * 1024;
/** A held frame older than this is dropped, as a PendingSignal row would be. */
const HELD_MAX_AGE_MS = 30_000;

/** Send what was held for `ws`'s identity while it activated, in order. */
const flushHeld = (ws: P2PartyWSClient): void => {
  const entry = held.get(ws.data.peerId);
  if (!entry) return;
  held.delete(ws.data.peerId);
  for (const frame of entry.frames) if (!sendBounded(ws, frame)) break;
};

/**
 * Deliver a frame a sibling handed over, as a drained PendingSignal row is
 * delivered (deliverPendingSignal): to the identity's current socket here;
 * held while a socket for it is activating, and sent the moment it becomes
 * current (siblingSocketBecameCurrent), ahead of anything sent after.
 */
export const deliverFromSibling = (
  toPeerId: string,
  payload: string,
  clients: Map<string, P2PartyWSClient> = wsClients,
): boolean => {
  const target = clients.get(toPeerId);
  if (target && isCurrentVerifiedSocket(clients, target)) {
    flushHeld(target);
    return sendBounded(target, payload);
  }
  if (!hasPendingActivation(clients, toPeerId)) return false;
  let entry = held.get(toPeerId);
  if (!entry)
    held.set(toPeerId, (entry = { frames: [], bytes: 0, since: Date.now() }));
  if (
    entry.frames.length >= HELD_FRAMES ||
    entry.bytes + payload.length > HELD_BYTES
  )
    return false;
  entry.frames.push(payload);
  entry.bytes += payload.length;
  return true;
};

/** Relays waiting on a membership read, per target, in arrival order. */
const relayChains = new Map<string, Promise<void>>();

/**
 * Deliver `payload` to `toPeerId` if it is a member of `roomId`: the claim
 * read with the membership decides where (deliverByClaim). The fallback for
 * a relay whose target's membership no process has in memory.
 */
export const relayByMembership = async (
  toPeerId: string,
  roomId: string,
  payload: string,
  clients: Map<string, P2PartyWSClient> = wsClients,
): Promise<boolean> => {
  const local = clients.get(toPeerId);
  const epoch = local ? membershipEpoch(local) : 0;
  try {
    const { rows } = await pgPool.query<TargetClaim>({
      name: "p2party-member-claim",
      text: `SELECT t."serverId", t."socketGeneration"
        FROM "_PeerRooms" m JOIN "Peer" t ON t.id = m."A"
        WHERE m."A" = $1::uuid AND m."B" = $2::uuid`,
      values: [toPeerId, roomId],
    });
    const claim = rows[0];
    if (!claim) return false;
    if (
      local &&
      clients.get(toPeerId) === local &&
      claim.serverId === SERVER_ID &&
      claim.socketGeneration === local.data.socketGeneration
    )
      learnMembership(local, roomId, epoch);
    return await deliverByClaim(toPeerId, claim, payload, clients);
  } catch (error) {
    console.error(
      "p2party: failed to route signal to peer",
      peerLogTag(toPeerId),
      describeError(error),
    );
    return false;
  }
};

/**
 * A relayed frame a sibling handed over: its sender is a verified member of
 * `roomId`; it is delivered here when the target's current socket is the
 * announced one and this process has the target's membership in memory, and
 * otherwise after a membership read, in order with the target's other
 * relayed frames.
 */
const relayFromSibling = (
  toPeerId: string,
  roomId: string,
  generation: string,
  payload: string,
): void => {
  const target = wsClients.get(toPeerId);
  if (
    localRegistryTrusted() &&
    !relayChains.has(toPeerId) &&
    target &&
    isCurrentVerifiedSocket(wsClients, target) &&
    target.data.socketGeneration === generation &&
    knownMember(target, roomId)
  ) {
    flushHeld(target);
    sendBounded(target, payload);
    return;
  }
  const previous = relayChains.get(toPeerId) ?? Promise.resolve();
  const next = previous.then(async () => {
    await relayByMembership(toPeerId, roomId, payload);
  });
  relayChains.set(toPeerId, next);
  void next.finally(() => {
    if (relayChains.get(toPeerId) === next) relayChains.delete(toPeerId);
  });
};

const onSiblingMessage = (from: string, message: SiblingMessage): void => {
  if (DOOR_SIBLING_TAGS.has(message[0])) {
    doorRegistry.fromSibling(from, message as DoorSiblingMessage);
    return;
  }
  switch (message[0]) {
    case "d":
      deliverFromSibling(message[1], message[2]);
      return;
    case "r":
      relayFromSibling(message[1], message[2], message[3], message[4]);
      return;
    case "e":
      evictSocket(wsClients, message[1], message[2]);
      return;
    case "h":
      siblingPresence.set(message[1], {
        serverId: from,
        generation: message[2],
      });
      return;
    case "g": {
      const entry = siblingPresence.get(message[1]);
      if (entry?.serverId === from && entry.generation === message[2])
        siblingPresence.delete(message[1]);
      return;
    }
  }
};

/**
 * A socket here became its identity's current one: send what siblings
 * handed over while it activated, then tell them it is here.
 */
export const siblingSocketBecameCurrent = (ws: P2PartyWSClient): void => {
  flushHeld(ws);
  siblingPresence.delete(ws.data.peerId);
  mesh?.broadcast(["h", ws.data.peerId, ws.data.socketGeneration]);
};

/** A socket here stopped being its identity's current one. */
export const siblingSocketGone = (peerId: string, generation: string): void => {
  if (generation.length > 0) mesh?.broadcast(["g", peerId, generation]);
};

/** Drop held frames past their age, as the age sweep drops old rows. */
const expireHeld = (now = Date.now()): void => {
  for (const [peerId, entry] of held)
    if (now - entry.since > HELD_MAX_AGE_MS) held.delete(peerId);
};

/**
 * Where siblings meet: SIGNALING_SIBLING_DIR, which the supervisor of
 * SIGNALING_WORKERS sets for the processes it starts (signalingWorkers.ts).
 */
const startSiblingMesh = (): void => {
  const dir = process.env.SIGNALING_SIBLING_DIR;
  if (!dir) return;
  const siblings = new SiblingMesh(dir, SERVER_ID, {
    message: onSiblingMessage,
    lost: (from) => {
      for (const [peerId, entry] of siblingPresence)
        if (entry.serverId === from) siblingPresence.delete(peerId);
      doorRegistry.siblingLost(from);
    },
    presence: function* () {
      for (const [peerId, ws] of wsClients)
        if (isCurrentVerifiedSocket(wsClients, ws))
          yield [peerId, ws.data.socketGeneration] as const;
    },
    announcements: () => doorRegistry.announcements(),
  });
  mesh = siblings;
  // Door mode shares this host's doors over the same links (door/registry.ts).
  doorRegistry.attach(SERVER_ID, {
    send: (serverId, message) => siblings.send(serverId, message),
    broadcast: (message) => {
      siblings.broadcast(message);
    },
    linked: (serverId) => siblings.linked(serverId),
  });
  siblings.start();
};

/** The LISTEN channel of the process `serverId`. */
const channelOf = (serverId: string): string => `server_${serverId}`;

/**
 * Queue one row for the process `serverId` and wake it, in one statement on
 * the pool. The insert and its pg_notify commit together, so a wake-up is
 * sent exactly when a row is, and nothing waits on this process's LISTEN
 * connection, which only receives. Returns whether the row was queued.
 */
const queueForServer = async (
  store: RoutingQueue,
  serverId: string,
  toPeerId: string,
  kind: "frame" | "evict",
  payload: string,
): Promise<boolean> => {
  // Committed asynchronously (synchronous_commit off for this statement's
  // transaction alone): the row is a frame in transit, gone within seconds
  // either way, so a database crash loses at most the frames of its last
  // fraction of a second, which the clients' own retries cover, as they cover
  // a frame lost with a worker. A synchronous commit holds PostgreSQL's
  // notify commit lock through a WAL flush, which capped notifying commits at
  // about 230 a second with real flushes (2026-12-04 scalability report).
  // Identities, memberships, claims and everything else commit synchronously.
  const rows = await store.$queryRaw<{ queued: bigint }[]>`
    WITH relaxed AS MATERIALIZED (
      SELECT set_config('synchronous_commit', 'off', true)
    ), queued AS (
      INSERT INTO "PendingSignal" (id, "createdAt", "targetServerId", "targetPeerId", kind, payload)
      SELECT gen_random_uuid(), now() AT TIME ZONE 'UTC', ${serverId}, ${toPeerId}::uuid, ${kind}, ${payload}
      FROM relaxed
      WHERE EXISTS (SELECT 1 FROM "Worker" WHERE "serverId"=${serverId}
        AND "lastSeenAt" > now() - ${WORKER_LEASE_MS} * interval '1 millisecond' FOR KEY SHARE)
      RETURNING 1
    ), woken AS (
      SELECT pg_notify(${channelOf(serverId)}, '') FROM queued
    )
    SELECT count(*) AS queued FROM woken`;
  return Number(rows[0]?.queued ?? 0) > 0;
};

interface PendingSignalFrame {
  id: string;
  targetPeerId: string;
  /** "frame" for a relayed frame, "evict" for an eviction (schema.prisma). */
  kind?: string;
  payload: string;
}

/**
 * Deliver queued rows to this process's sockets, in the order given; returns
 * the ids that are done with (delivered, or undeliverable here for good).
 *
 * Frames for one recipient keep their queue order: once one of its rows is
 * kept for a later pass (its socket is activating, not current, or did not
 * take the frame), its later rows in this pass are kept too, so none of them
 * overtakes it.
 */
export const deliverPendingSignalsLocally = (
  signals: readonly PendingSignalFrame[],
  clients: Map<string, P2PartyWSClient> = wsClients,
  /** Checked before every row; false stops delivery (an abandoned pass). */
  stillCurrent: () => boolean = () => true,
): string[] => {
  const settled: string[] = [];
  /** Recipients with a row kept in this pass. */
  const waiting = new Set<string>();
  for (const signal of signals) {
    if (!stillCurrent()) break;
    if (signal.kind !== "evict" && waiting.has(signal.targetPeerId)) continue;
    const delivered = deliverPendingSignal(signal, clients);
    if (delivered) settled.push(signal.id);
    else waiting.add(signal.targetPeerId);
  }
  return settled;
};

/** One row: whether it is done with (see deliverPendingSignalsLocally). */
const deliverPendingSignal = (
  signal: PendingSignalFrame,
  clients: Map<string, P2PartyWSClient>,
): boolean => {
  if (signal.kind === "evict") {
    // A newer session of this identity committed on another instance. The
    // payload names the replaced socket's generation, so a socket of the
    // same identity that is newer still is left alone. Done either way.
    evictSocket(clients, signal.targetPeerId, signal.payload);
    return true;
  }
  const target = clients.get(signal.targetPeerId);
  if (!target) {
    // A proved socket is registered only once its routing claim commits.
    // Retain the row while one is activating rather than delete the only
    // queued copy.
    if (hasPendingActivation(clients, signal.targetPeerId)) return false;
    // This process no longer has the addressed socket; the row cannot become
    // deliverable here and must not replay forever.
    return true;
  }
  // A registered socket that is not current (one closing, or one replaced)
  // keeps the row rather than disclose SDP/ICE to it.
  if (!isCurrentVerifiedSocket(clients, target)) return false;
  return sendBounded(target, signal.payload);
};

/** The timer functions the drain's pass deadline uses; injectable for tests. */
export interface DrainTimers {
  setTimeout: (run: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

const processTimers: DrainTimers = {
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface PendingSignalDrain {
  /** Start a pass, or ask the pass in flight for exactly one more. */
  (): Promise<void>;
  /** Abandon the pass in flight, if any, and clear its deadline. */
  stop(): void;
}

/**
 * This process's drain of its PendingSignal queue, one pass at a time.
 *
 * Every NOTIFY on this process's channel, every safety poll and every socket
 * that becomes current wakes it. Passes that overlapped would each read the
 * same rows and deliver them twice, and the slower pass's copy could land
 * after frames queued later. So a wake-up during a pass only asks for one
 * more pass after it, however many arrive. A pass delivers in queue order
 * (deliverPendingSignalsLocally), then deletes what it delivered. When that
 * delete fails, the delivered ids are remembered here and not delivered
 * again, and the next pass retries their delete; an id the queue no longer
 * holds is forgotten. A pass that fails to read loses nothing: the rows stay
 * for the next wake-up.
 *
 * A pass that has not ended by `deadlineMs` (PENDING_SIGNAL_PASS_DEADLINE_MS)
 * is abandoned: the epoch is bumped, the drain is free again, one line is
 * logged, and the next wake-up starts a fresh pass. The abandoned pass checks
 * the epoch after each await and before every send and every delete, so once
 * stale it does nothing more and two passes never deliver at once. What it
 * delivered before is recorded in `undeleted`, so the fresh pass does not
 * deliver it again.
 */
export const createPendingSignalDrain = (
  store: Pick<RoutingStore, "pendingSignal">,
  clients: Map<string, P2PartyWSClient>,
  self: string,
  timers: DrainTimers = processTimers,
  deadlineMs: number = PENDING_SIGNAL_PASS_DEADLINE_MS,
): PendingSignalDrain => {
  /** Only a pass of the current epoch may send, delete or record. */
  let epoch = 0;
  let running: Promise<void> | undefined;
  let again = false;
  let deadline: unknown;
  let abandoned = 0;
  let stopped = false;
  /** Delivered rows whose delete has not succeeded yet. */
  const undeleted = new Set<string>();

  const clearDeadline = (): void => {
    if (deadline === undefined) return;
    timers.clearTimeout(deadline);
    deadline = undefined;
  };

  /** Make the pass in flight stale and free the drain for a fresh one. */
  const abandon = (): void => {
    epoch++;
    running = undefined;
    again = false;
    clearDeadline();
  };

  const pass = async (mine: number): Promise<void> => {
    const signals = await store.pendingSignal.findMany({
      where: { targetServerId: self },
      orderBy: { sequence: "asc" },
    });
    if (mine !== epoch) return;
    const queued = new Set(signals.map(({ id }) => id));
    for (const id of undeleted) if (!queued.has(id)) undeleted.delete(id);
    const fresh = signals.filter(({ id }) => !undeleted.has(id));
    for (const id of deliverPendingSignalsLocally(
      fresh,
      clients,
      () => mine === epoch,
    ))
      undeleted.add(id);
    if (undeleted.size === 0 || mine !== epoch) return;
    const done = [...undeleted];
    await store.pendingSignal.deleteMany({ where: { id: { in: done } } });
    if (mine !== epoch) return;
    for (const id of done) undeleted.delete(id);
  };

  const start = (): Promise<void> => {
    const mine = ++epoch;
    const run = (async () => {
      try {
        do {
          again = false;
          deadline = timers.setTimeout(() => {
            deadline = undefined;
            if (mine !== epoch) return;
            abandon();
            abandoned++;
            // Counts only: which rows or recipients were waiting is not for
            // the journal.
            console.error(
              `p2party: abandoned a pending-signal drain pass after ${String(deadlineMs)} ms (${String(abandoned)} since start); the next wake-up starts a fresh one`,
            );
          }, deadlineMs);
          try {
            await pass(mine);
          } catch (error) {
            if (mine === epoch)
              console.error(
                "p2party: failed to drain pending signals",
                describeError(error),
              );
          }
          if (mine !== epoch) return;
          clearDeadline();
        } while (again);
      } finally {
        if (mine === epoch) running = undefined;
      }
    })();
    running = run;
    return run;
  };

  const wake = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    return start();
  };
  return Object.assign(wake, {
    stop: () => {
      stopped = true;
      abandon();
    },
  });
};

/** This process's drain, built in initPubSub, stopped in shutdownPubSub. */
let pendingSignalDrain: PendingSignalDrain | undefined;

/**
 * Wake this process's drain, if routing is initialised. Called when a socket
 * becomes current (handleMessage.ts), so rows kept for it while it activated
 * are delivered at once instead of at the next safety poll.
 */
export const wakePendingSignalDrain = (): void => {
  void pendingSignalDrain?.();
};

/** Delete every queued signal older than PENDING_SIGNAL_MAX_AGE_MS. */
export const sweepStalePendingSignals = async (
  store: Pick<RoutingStore, "pendingSignal"> = prisma,
  now = Date.now(),
): Promise<number> => {
  const cutoff = new Date(now - PENDING_SIGNAL_MAX_AGE_MS);
  let deleted = 0;
  // Oldest first through the createdAt index, one bounded batch at a time; a
  // short batch means nothing older is left.
  for (let batch = 0; batch < PENDING_SIGNAL_SWEEP_MAX_BATCHES; batch++) {
    const stale = await store.pendingSignal.findMany({
      where: { createdAt: { lt: cutoff } },
      select: { id: true },
      orderBy: { createdAt: "asc" },
      take: PENDING_SIGNAL_SWEEP_BATCH,
    });
    if (stale.length === 0) break;
    const { count } = await store.pendingSignal.deleteMany({
      where: { id: { in: stale.map(({ id }) => id) } },
    });
    deleted += count;
    if (stale.length < PENDING_SIGNAL_SWEEP_BATCH) break;
  }
  return deleted;
};

/**
 * One tick of the fleet's routing maintenance: the age sweep of queued rows
 * and the deletion of finished creation-window minutes, under the routing
 * task's advisory lock (src/db/maintenance.ts). Returns whether this worker
 * did it; false when another worker's tick held the lock.
 */
export const runRoutingMaintenance = (
  db: MaintenanceDatabase = prisma,
): Promise<boolean> =>
  underMaintenanceLock(db, MAINTENANCE_TASKS.routing, async (tx) => {
    await sweepStalePendingSignals(tx);
    await expireCreationWindows(tx);
  });

/** Schedule cleanup immediately, then once per period. A delayed pass never overlaps its successor. */
export const startRoutingMaintenance = (
  cleanup: () => Promise<void>,
  every: (
    task: () => Promise<void>,
    ms: number,
  ) => ReturnType<typeof setInterval> = setInterval,
): ReturnType<typeof setInterval> => {
  let running = false;
  const run = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await cleanup();
    } catch (error) {
      console.error(
        "p2party: routing cleanup failed; retrying next sweep",
        describeError(error),
      );
    } finally {
      running = false;
    }
  };
  void run();
  return every(run, PENDING_SIGNAL_SWEEP_MS);
};

/** Diagnostic name for this process's notification session. */
export const routingSessionName = (serverId: string): string =>
  `${ROUTING_SESSION_PREFIX}${serverId}`;

/**
 * Open the LISTEN connection. Must run once at startup, before sockets are
 * accepted. Throws if the connection cannot be established: a process that
 * silently runs without pubsub drops most of the room's signalling.
 */
export const initPubSub = async (): Promise<void> => {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString)
    throw new Error(
      "p2party: DATABASE_URL is required for cross-instance signalling",
    );

  // A dedicated connection: node-postgres delivers notifications only on the
  // exact connection that issued LISTEN, and Prisma's pool would hand this
  // query to an arbitrary one.
  //
  // Both timeouts are load-bearing. node-postgres defaults connectionTimeoutMillis
  // to 0, meaning wait forever, and a cloud firewall DROPs rather than REJECTs —
  // so an unreachable Postgres makes connect() hang indefinitely. index.ts awaits
  // this before binding the listener, so the whole process would hang with no
  // error at all, presenting as a health-check timeout that says nothing about
  // the cause. Failing in seconds with a readable message is the difference
  // between a five-minute fix and an afternoon.
  // Strip the ssl parameters before constructing: pg-connection-string parses
  // them inside the Client constructor and its result overrides an explicit
  // `ssl` option, which is why passing one alone did not take effect.
  const pgConnection = postgresConnection(connectionString);

  const drain = createPendingSignalDrain(prisma, wsClients, SERVER_ID);
  // Before this process can claim a peer: a sibling that reads such a claim
  // finds this process's socket file (siblings.ts).
  startSiblingMesh();
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = LISTEN_RETRY_MIN_MS;
  /** Whether a LISTEN connection was open before: later ones are restorations. */
  let reopened = false;
  const reconnect = () => {
    if (stopped || retry) return;
    // Half-to-full exponential jitter avoids aligning every worker after a
    // database restart; a healthy connection resets the backoff.
    const wait = Math.ceil(delay * (0.5 + Math.random() / 2));
    delay = Math.min(LISTEN_RETRY_MAX_MS, delay * 2);
    retry = setTimeout(() => {
      retry = undefined;
      void open().catch(reconnect);
    }, wait);
    retry.unref();
  };
  const open = async () => {
    if (stopped) return;
    const client = new pg.Client({
      connectionString: pgConnection.connectionString,
      keepAlive: true,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      query_timeout: CONNECT_TIMEOUT_MS,
      // The shared parser verifies every encrypted connection. Production pins
      // the CA installed by postgres-tls.yml; only explicit local sslmode=disable
      // skips TLS. The LISTEN channel and Prisma must use the same trust policy.
      ssl: pgConnection.ssl,
    });
    listenClient = client;
    let listening = false,
      lost = false;
    const disconnected = () => {
      lost = true;
      if (client !== listenClient) return;
      listenClient = undefined;
      if (!listening) return;
      // One line per loss, without its cause: delivery goes on through the
      // safety poll meanwhile.
      console.warn(
        `p2party: routing LISTEN connection lost; reconnecting, and the ${String(SAFETY_POLL_MS)} ms safety poll delivers meanwhile`,
      );
      reconnect();
    };
    client.on("error", disconnected);
    client.on("end", disconnected);
    client.on("notification", (message) => {
      if (!stopped && client === listenClient && message.channel === CHANNEL)
        void drain();
    });
    try {
      await client.connect();
      // Name the session before this process can claim a peer, so a sibling
      // that starts later sees it as live. Set after connecting so a parameter
      // in DATABASE_URL cannot override it.
      await client.query(
        "SELECT set_config('application_name', $1, false)," +
          " set_config('tcp_keepalives_idle', $2, false)," +
          " set_config('tcp_keepalives_interval', $3, false)," +
          " set_config('tcp_keepalives_count', $4, false)," +
          " set_config('tcp_user_timeout', $5, false)",
        [
          routingSessionName(SERVER_ID),
          SESSION_KEEPALIVE.tcp_keepalives_idle,
          SESSION_KEEPALIVE.tcp_keepalives_interval,
          SESSION_KEEPALIVE.tcp_keepalives_count,
          SESSION_KEEPALIVE.tcp_user_timeout,
        ],
      );
      await client.query(`LISTEN "${CHANNEL}"`);
      if (stopped || lost)
        throw new Error("Routing listener closed while opening");
      listening = true;
      delay = LISTEN_RETRY_MIN_MS;
      if (reopened) console.info("p2party: routing LISTEN connection restored");
      reopened = true;
      void drain();
    } catch (error) {
      disconnected();
      await client.end().catch(() => undefined);
      throw error;
    }
  };
  stopListener = () => {
    stopped = true;
    if (retry) clearTimeout(retry);
  };
  try {
    await open();
  } catch (cause) {
    stopListener();
    // Name the host: the message lands in journalctl, where the reader has no
    // access to the environment that produced it.
    const target = /@([^/?]+)/.exec(connectionString)?.[1] ?? "the database";
    throw new Error(
      `p2party: could not reach Postgres at ${target} for cross-instance ` +
        `signalling (${cause instanceof Error ? cause.message : String(cause)}). ` +
        "The server refuses to start without it, because a worker that cannot " +
        "route silently drops signals for peers held by other workers.",
      { cause },
    );
  }

  pendingSignalDrain = drain;
  routingQueue = prisma;
  safetyPoll = setInterval(() => {
    void drain();
    expireHeld();
  }, SAFETY_POLL_MS);
  void checkFleet();
  fleetCheck = setInterval(() => void checkFleet(), FLEET_CHECK_MS);
  fleetCheck.unref();

  pendingSignalSweep = startRoutingMaintenance(async () => {
    await runRoutingMaintenance(prisma);
  });
  claimReconciliation = startClaimReconciliation();
};

/** A target's routing claim, as the database holds it. */
export interface TargetClaim {
  serverId: string | null;
  socketGeneration: string | null;
}

/**
 * Deliver `payload` to `toPeerId` where its routing claim, read from the
 * database, says its current socket is: here only to the socket the claim
 * names (this process and that socket's generation), through the owner's
 * queue when another worker holds it, and to nobody when no one does.
 *
 * The local registry alone is not trusted: a socket replaced by a session on
 * another worker stays registered here until its eviction row is drained
 * (milliseconds, 5 s on a missed wake-up, 30 s through reconciliation), and
 * frames meant for the identity's new session would reach it meanwhile.
 * Returns whether the frame was sent or queued.
 */
export const deliverByClaim = async (
  toPeerId: string,
  claim: TargetClaim,
  payload: string,
  clients: Map<string, P2PartyWSClient> = wsClients,
  send: (
    toPeerId: string,
    serverId: string,
    payload: string,
  ) => Promise<boolean> = sendToPeerOnServer,
  self: string = SERVER_ID,
): Promise<boolean> => {
  if (!claim.serverId) return false;
  if (claim.serverId !== self) return send(toPeerId, claim.serverId, payload);
  const local = clients.get(toPeerId);
  return (
    local !== undefined &&
    isCurrentVerifiedSocket(clients, local) &&
    local.data.socketGeneration === claim.socketGeneration &&
    sendBounded(local, payload)
  );
};

/**
 * Deliver a relayed frame to the target findRoomTarget resolved: by its
 * claim, or, for a target a sibling announced (`unverifiedRoom`), through
 * that sibling, which checks the membership, or through the membership read
 * when the sibling's link is down.
 */
export const deliverRoomTarget = async (
  toPeerId: string,
  target: TargetClaim & { unverifiedRoom?: string },
  payload: string,
  clients: Map<string, P2PartyWSClient> = wsClients,
  send?: (
    toPeerId: string,
    serverId: string,
    payload: string,
  ) => Promise<boolean>,
): Promise<boolean> => {
  if (target.unverifiedRoom === undefined)
    return deliverByClaim(toPeerId, target, payload, clients, send);
  if (
    target.serverId &&
    mesh?.send(target.serverId, [
      "r",
      toPeerId,
      target.unverifiedRoom,
      target.socketGeneration ?? "",
      payload,
    ])
  )
    return true;
  return relayByMembership(toPeerId, target.unverifiedRoom, payload, clients);
};

/**
 * Deliver a serialized frame to a peer, wherever its socket lives.
 *
 * Returns true when the frame was delivered locally or handed to the owning
 * process, false when the peer is not connected anywhere. Callers that need to
 * distinguish "offline" from "delivered" should check it; the signalling
 * handlers treat both as non-fatal.
 */
export const sendToPeer = async (
  toPeerId: string,
  payload: string,
): Promise<boolean> => {
  // Deliberately never throws. Callers are signalling handlers whose own catch
  // blocks disconnect the peer, and a routing problem — the database being
  // briefly unreachable, or this process not yet initialised — must not tear
  // down sockets that are working fine. Undelivered signalling is retried by
  // the client; a closed socket is not.
  // Checked before any query. Until routing is initialised nothing can be
  // queued, so the lookup would be wasted work — and in unit tests, where
  // initPubSub never runs, it would otherwise open a real database connection
  // and break the isolation those tests are written to have.
  if (!routingQueue) return false;

  try {
    const peer = await prisma.peer.findUnique({
      where: { id: toPeerId },
      select: { serverId: true, socketGeneration: true },
    });
    // No row, or no owner: the peer is not connected to any instance.
    if (!peer) return false;
    return await deliverByClaim(toPeerId, peer, payload);
  } catch (error) {
    console.error(
      "p2party: failed to route signal to peer",
      peerLogTag(toPeerId),
      describeError(error),
    );
    return false;
  }
};

/** A server id as an identity commit writes it: SERVER_ID, a lowercase UUID. */
const SERVER_ID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Queue a frame for the process whose id is `serverId`, for a caller that has
 * already read the target's routing claim (the relay's membership query
 * returns it), so no second lookup is needed. Never throws, like sendToPeer.
 *
 * The row and its wake-up go out in one statement on the pool
 * (queueForServer); this process's LISTEN connection is never awaited, so a
 * hung one cannot delay a send. Only the channel name is sent; the owner's
 * safety poll also drains a committed row whose wake-up it missed.
 *
 * `store` defaults to the pool routing was initialised with; without one
 * nothing is queued, as in sendToPeer.
 */
export const sendToPeerOnServer = async (
  toPeerId: string,
  serverId: string,
  payload: string,
  store: RoutingQueue | undefined = routingQueue,
  kind: "frame" | "evict" = "frame",
): Promise<boolean> => {
  if (!store || !SERVER_ID_SHAPE.test(serverId)) return false;
  // A sibling on this host takes it over its link; anything else, or a
  // sibling whose link is down or full, through its PostgreSQL queue.
  if (
    mesh?.send(
      serverId,
      kind === "evict" ? ["e", toPeerId, payload] : ["d", toPeerId, payload],
    )
  )
    return true;
  try {
    return await queueForServer(store, serverId, toPeerId, kind, payload);
  } catch (error) {
    console.error(
      "p2party: failed to route signal to peer",
      peerLogTag(toPeerId),
      describeError(error),
    );
    return false;
  }
};

/**
 * Close the socket whose claim a newer session of its identity replaced and
 * did not give back: on this instance at once, on another one through its
 * queue (the same one-statement row-and-wake-up path as relayed frames).
 *
 * An eviction row carries no SDP or ICE, only the replaced socket's
 * generation. A lost NOTIFY is caught by the owner's next safety poll (5 s); a
 * row the owner never reads (it was swept after 120 s, or the owner's
 * database access failed) is caught by the owner's claim reconciliation
 * (CLAIM_RECONCILIATION_MS). If the owner is dead, its sockets are gone and
 * the next startup clears its rows.
 */
export const evictReplacedClaim = async (
  peerId: string,
  replaced: RoutingClaim | null,
  clients: Map<string, P2PartyWSClient> = wsClients,
  self: string = SERVER_ID,
  store: RoutingQueue | undefined = routingQueue,
): Promise<void> => {
  if (!replaced?.socketGeneration) return;
  if (replaced.serverId === self)
    evictSocket(clients, peerId, replaced.socketGeneration);
  else
    await sendToPeerOnServer(
      peerId,
      replaced.serverId,
      replaced.socketGeneration,
      store,
      "evict",
    );
};

/**
 * Close every current socket here whose row another instance now claims.
 *
 * That instance committed a newer session for the identity, so this socket
 * was replaced, and its eviction row did not arrive. Each socket's generation
 * is recorded before the query and compared after it, so a socket that became
 * current here meanwhile (with its own, newer claim) is left alone, as is a
 * socket still activating. A cleared claim closes with a retryable restart code.
 * Returns how many sockets were closed.
 */
export const closeSocketsClaimedElsewhere = async (
  store: Pick<RoutingStore, "peer"> = prisma,
  clients: Map<string, P2PartyWSClient> = wsClients,
  self: string = SERVER_ID,
): Promise<number> => {
  const current = new Map<string, string>();
  for (const [peerId, ws] of clients)
    if (
      isCurrentVerifiedSocket(clients, ws) &&
      !hasPendingActivation(clients, peerId)
    )
      current.set(peerId, ws.data.socketGeneration);
  const ids = [...current.keys()];
  let closed = 0;
  for (let start = 0; start < ids.length; start += CLAIM_RECONCILIATION_BATCH) {
    const batch = ids.slice(start, start + CLAIM_RECONCILIATION_BATCH);
    const rows = await store.peer.findMany({
      where: { id: { in: batch } },
      select: { id: true, serverId: true, socketGeneration: true },
    });
    const claims = new Map(rows.map((row) => [row.id, row]));
    for (const id of batch) {
      const generation = current.get(id)!;
      const ws = clients.get(id);
      if (
        !ws ||
        ws.data.socketGeneration !== generation ||
        !ws.data.isVerified ||
        hasPendingActivation(clients, id)
      )
        continue;
      const claim = claims.get(id);
      if (!claim?.serverId) {
        ws.data.isVerified = false;
        ws.close(1012, "Signaling claim expired");
        closed++;
      } else if (
        (claim.serverId !== self || claim.socketGeneration !== generation) &&
        evictSocket(clients, id, generation)
      )
        closed++;
    }
  }
  return closed;
};

/** Run closeSocketsClaimedElsewhere every CLAIM_RECONCILIATION_MS. */
export const startClaimReconciliation = (
  store: Pick<RoutingStore, "peer"> = prisma,
  every: (task: () => void, ms: number) => ReturnType<typeof setInterval> = (
    task,
    ms,
  ) => setInterval(task, ms),
): ReturnType<typeof setInterval> =>
  every(() => {
    closeSocketsClaimedElsewhere(store).then(
      (closed) => {
        // The count only, as for the startup clearing.
        if (closed > 0)
          console.warn(
            `p2party: closed ${String(closed)} socket(s) replaced on another instance`,
          );
      },
      (error: unknown) => {
        console.error(
          "p2party: failed to reconcile routing claims",
          describeError(error),
        );
      },
    );
  }, CLAIM_RECONCILIATION_MS);

/**
 * Release the routing claim of one socket this process no longer holds.
 *
 * Compare-and-delete in one statement on the claim's owner token: this
 * process's id and the socket's generation. A claim another socket wrote
 * since, on this instance or another, does not match, so however late this
 * release lands it cannot clear a successor's claim.
 *
 * Returns whether this release cleared the claim: true means no other socket
 * of the identity held it, on any instance, so this was the identity's last
 * socket. A release that matched nothing, or that failed, returns false.
 */
export const releasePeer = async (
  peerId: string,
  socketGeneration: string,
  store: Pick<RoutingStore, "peer"> = prisma,
  self: string = SERVER_ID,
): Promise<boolean> => {
  if (socketGeneration.length === 0) return false;
  try {
    const { count } = await store.peer.updateMany({
      where: { id: peerId, serverId: self, socketGeneration },
      data: {
        serverId: null,
        socketGeneration: null,
        lastSocketGeneration: socketGeneration,
      },
    });
    return count > 0;
  } catch (error) {
    console.error(
      "p2party: failed to release peer",
      peerLogTag(peerId),
      describeError(error),
    );
    return false;
  }
};

/** Claim releases of closed sockets, a batch at a time (batch.ts). */
const releaseClaims = createBatcher<
  { peerId: string; socketGeneration: string },
  boolean
>(async (items) => {
  const { rows } = await pgPool.query<{ id: string }>({
    name: "p2party-release-claims",
    text: `UPDATE "Peer" p SET "serverId" = NULL, "socketGeneration" = NULL,
        "lastSocketGeneration" = r.generation, "updatedAt" = now() AT TIME ZONE 'UTC'
      FROM unnest($1::uuid[], $2::varchar[]) AS r(id, generation)
      WHERE p.id = r.id AND p."serverId" = $3 AND p."socketGeneration" = r.generation
      RETURNING p.id`,
    values: [
      items.map(({ peerId }) => peerId),
      items.map(({ socketGeneration }) => socketGeneration),
      SERVER_ID,
    ],
  });
  const cleared = new Set(rows.map(({ id }) => id));
  return items.map(({ peerId }) => cleared.has(peerId));
}, 500);

/**
 * releasePeer for the close handler: the same compare-and-clear on the
 * claim's owner token (this process and the socket's generation), the
 * releases of sockets closing together sent as one statement. Never throws.
 */
export const releaseClosedClaim = async (
  peerId: string,
  socketGeneration: string,
): Promise<boolean> => {
  if (socketGeneration.length === 0) return false;
  try {
    return await releaseClaims({ peerId, socketGeneration });
  } catch (error) {
    console.error(
      "p2party: failed to release peer",
      peerLogTag(peerId),
      describeError(error),
    );
    return false;
  }
};

/** Drop this process's claims and routing rows so peers can reconnect elsewhere. */
export const shutdownPubSub = async (): Promise<void> => {
  stopListener?.();
  stopListener = undefined;
  mesh?.stop();
  mesh = undefined;
  doorRegistry.detach();
  siblingPresence.clear();
  held.clear();
  if (fleetCheck) clearInterval(fleetCheck);
  fleetCheck = undefined;
  fleet = undefined;
  if (safetyPoll) clearInterval(safetyPoll);
  safetyPoll = undefined;
  pendingSignalDrain?.stop();
  pendingSignalDrain = undefined;
  routingQueue = undefined;
  if (pendingSignalSweep) clearInterval(pendingSignalSweep);
  pendingSignalSweep = undefined;
  if (claimReconciliation) clearInterval(claimReconciliation);
  claimReconciliation = undefined;
  try {
    // Closing sockets during a graceful drain leaves departure ownership here.
    // The same atomic operation also recovers an interrupted shutdown.
    while (await retireWorker(prisma, SERVER_ID)) {}
  } catch (error) {
    console.error(
      "p2party: error during pubsub shutdown",
      describeError(error),
    );
  } finally {
    await listenClient?.end().catch(() => undefined);
    listenClient = undefined;
  }
};
