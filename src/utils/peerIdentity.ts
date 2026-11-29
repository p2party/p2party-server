import { createHash } from "node:crypto";
import { prisma as sharedPrisma } from "../prismaClient";
import { chargeCreation } from "../db/creationWindow";
import { requireLiveWorker } from "../db/workerLease";
import { PENDING_SIGNAL_MAX_AGE_MS } from "../pubsub";
import { createIntervalReport } from "./logCounters";
import { SERVER_ID } from "../serverId";
import { admissionLimits } from "./admission";
import { OverloadRefusal } from "./socketAuth";
import type { ProcessPrismaClient } from "../prismaClient";
import type { P2PartyWSClient } from "../wsServer";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A memberless identity younger than this is never pruned for capacity. */
const IDENTITY_PRUNE_MIN_AGE_MS = DAY_MS;
/**
 * Each prune query is bounded. Memberless pruning begins one batch before
 * the ceiling; pruning occupied identities begins only at the ceiling.
 */
const IDENTITY_PRUNE_BATCH = 1000;
const MINIMUM_OFFLINE_MS = 10 * 60 * 1000;

/**
 * A new identity refused by a creation budget or the identity ceiling. The
 * socket closes with 1013 (socketAuth.ts): the client backs off and retries.
 */
export class IdentityAdmissionRefused extends OverloadRefusal {}
const IDENTITY_ADMISSION_REFUSED = "Identity admission capacity reached";

/**
 * The peer id of an identity public key, derived from the key alone: every
 * socket is bound to it before its proof, so the pre-authentication answer
 * is the same whether or not the key has an identity row.
 */
export const provisionalPeerId = (publicKey: string): string => {
  if (!/^[0-9a-f]{64}$/.test(publicKey))
    throw new Error("Invalid identity public key");
  const bytes = createHash("sha256")
    .update("p2party/signaling/peer-id/v1\0")
    .update(publicKey, "hex")
    .digest();
  // UUIDv4 wire shape, with 122 domain-separated hash bits. Not an authenticator.
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/**
 * Charge the socket's source levels in this worker. A socket without a lease
 * (only in tests) has none; the fleet counter in PostgreSQL applies to every
 * creation all the same.
 */
const admitIdentityCreation = (ws: P2PartyWSClient): boolean =>
  ws.data.admission?.newIdentity() ?? true;

/** Give back the charge admitIdentityCreation took for this socket. */
const refundIdentityCreation = (ws: P2PartyWSClient): void => {
  ws.data.admission?.refundIdentity();
};

/**
 * A routing claim: the instance and the socket holding a peer's row. Both
 * together are the claim's owner token; a socket may release or restore only
 * the claim that carries its own.
 */
export interface RoutingClaim {
  serverId: string;
  socketGeneration: string | null;
}

/** What a committed authentication wrote. */
export interface IdentityCommit {
  /** This socket's insert created the identity row; its charge stands. */
  created: boolean;
  /** The claim this commit overwrote, held by another socket, if any. */
  replaced: RoutingClaim | null;
}

/** The driver adapter's description of a PostgreSQL failure. */
interface AdapterCause {
  kind?: unknown;
  originalCode?: unknown;
}

/**
 * Whether a failed identity commit lost a serialization race and may be
 * tried again. Prisma reports one in three shapes: a model query as P2034
 * (or P2002 for a racing insert of the same key), a raw query (the lease
 * check and the creation counter, src/db) as P2010 with the adapter's error
 * in `meta.driverAdapterError`, and a failure at COMMIT as the adapter's
 * error itself, with the SQLSTATE on its cause.
 */
export const isWriteConflict = (error: unknown): boolean => {
  const failure = error as {
    code?: unknown;
    cause?: AdapterCause;
    meta?: { driverAdapterError?: { cause?: AdapterCause } };
  } | null;
  const conflicted = (cause: AdapterCause | undefined) =>
    cause?.kind === "TransactionWriteConflict" ||
    cause?.originalCode === "40001" ||
    cause?.originalCode === "40P01";
  return (
    ["40001", "40P01", "P2034", "P2002"].includes(String(failure?.code)) ||
    conflicted(failure?.cause) ||
    conflicted(failure?.meta?.driverAdapterError?.cause)
  );
};

/** Replacements at the ceiling are counted, never logged one line each. */
const reportReplacedIdentities = createIntervalReport(
  "identities replaced at the ceiling",
);

/**
 * Make room at the identity ceiling for a new identity: remove at most
 * `count` of the least recently active identities (oldest last
 * authentication first) that meet every condition of the offline prune:
 *
 * - offline: no routing claim. An identity whose claim still names an
 *   expired worker is not yet a candidate: its "updatedAt" dates from its
 *   claim, not from its going offline, and the sweep clears such a claim
 *   within a lease and a heartbeat (src/db/workerLease.ts), restarting the
 *   clock; a claim on a live worker is never touched;
 * - offline for at least MINIMUM_OFFLINE_MS (10 minutes) by the database's
 *   clock ("updatedAt" is bumped on authentication, claim and release, and
 *   holds UTC, as Prisma writes it), so every identity of a worker that just
 *   restarted has time to come back;
 * - in no room, and with no frame queued for it younger than the rows'
 *   expiry, PENDING_SIGNAL_MAX_AGE_MS (120 s): an older one is waiting only
 *   for the age sweep (src/pubsub.ts) and protects nothing. An idle
 *   member's memberships are themselves removed after MEMBERSHIP_RETENTION_MS
 *   offline (roomRetention.ts), so membership holds a slot for an hour, not
 *   for ever.
 *
 * Its challenges go with it (a cascade), in the caller's transaction. When
 * no identity qualifies nothing is removed, and the caller refuses the
 * newcomer as overloaded (1013), as before. A removed identity registers
 * again at its next login, as a new identity. Returns how many were removed.
 */
export const replaceInactiveIdentities = async (
  tx: Pick<ProcessPrismaClient, "$queryRaw">,
  count: number,
): Promise<number> => {
  const rows = await tx.$queryRaw<{ removed: bigint }[]>`
    WITH victims AS (
      SELECT p.id FROM "Peer" p
      WHERE p."serverId" IS NULL
        AND p."updatedAt" < (now() AT TIME ZONE 'UTC') - ${MINIMUM_OFFLINE_MS} * interval '1 millisecond'
        AND NOT EXISTS (SELECT 1 FROM "_PeerRooms" m WHERE m."A" = p.id)
        AND NOT EXISTS (
          SELECT 1 FROM "PendingSignal" s
          WHERE s."targetPeerId" = p.id
            AND s."createdAt" >= (now() AT TIME ZONE 'UTC') - ${PENDING_SIGNAL_MAX_AGE_MS} * interval '1 millisecond'
        )
      ORDER BY p."lastPing", p.id
      LIMIT ${count}
    ), removed AS (
      DELETE FROM "Peer" p USING victims v WHERE p.id = v.id RETURNING 1
    )
    SELECT count(*) AS removed FROM removed`;
  return Number(rows[0]?.removed ?? 0);
};

/**
 * Persist the identity and write this socket's routing claim, in one
 * serializable transaction, only after signature verification.
 *
 * Nothing about a stored row's id is read or written for an existing
 * identity: the migration 20261127000000_rekey_peers_to_derived_ids gave every
 * row the id derived from its key, so the row a socket finds is the row its
 * peer id names.
 *
 * A new identity is charged once, inside the transaction, before the insert.
 * The charge is refunded when the transaction fails or a retried attempt finds
 * that a racing socket's insert won: one identity, one charge. Since the claim
 * is part of the same transaction, a failed claim leaves no row and no charge.
 */
export const createPersistVerifiedIdentity =
  (
    prisma: Pick<ProcessPrismaClient, "$transaction">,
    admitCreation: (ws: P2PartyWSClient) => boolean = admitIdentityCreation,
    maxIdentities = admissionLimits.persistentIdentities,
    now: () => number = Date.now,
    serverId: string = SERVER_ID,
    refundCreation: (ws: P2PartyWSClient) => void = refundIdentityCreation,
    checkWorker?: typeof requireLiveWorker,
    chargeFleet?: typeof chargeCreation,
    makeRoom?: typeof replaceInactiveIdentities,
  ) =>
  async (ws: P2PartyWSClient): Promise<IdentityCommit | false> => {
    if (!ws.data.isVerified || ws.readyState !== 1) return false;
    const { peerId, publicKey, socketGeneration } = ws.data;
    if (provisionalPeerId(publicKey) !== peerId)
      throw new Error("Socket peer id is not derived from its key");
    if (socketGeneration.length === 0)
      throw new Error("Socket has no generation to claim with");
    const at = now();
    const deadline =
      ws.data.authenticationDeadline ??
      performance.now() + admissionLimits.authenticationTimeoutMs;
    // Routing-claim release refreshes updatedAt. Even a memberless identity
    // gets a reconnect window before it can be removed for capacity.
    const offline = {
      serverId: null,
      updatedAt: { lt: new Date(at - MINIMUM_OFFLINE_MS) },
    };
    const prunable = {
      ...offline,
      createdAt: { lt: new Date(at - IDENTITY_PRUNE_MIN_AGE_MS) },
      rooms: { none: {} },
    };
    let charged = false;
    let pruned = 0;
    let replaced = 0;
    const attempt = () =>
      prisma.$transaction(
        async (transaction): Promise<IdentityCommit | null> => {
          if (checkWorker) await checkWorker(transaction, serverId);
          pruned = 0; // Report only rows removed by the committed attempt.
          replaced = 0;
          // The claim this commit replaces, read in the transaction that
          // replaces it.
          const existing = await transaction.peer.findUnique({
            where: { publicKey },
            select: { serverId: true, socketGeneration: true },
          });
          if (!existing) {
            if (!charged) {
              if (!admitCreation(ws))
                throw new IdentityAdmissionRefused(IDENTITY_ADMISSION_REFUSED);
              charged = true;
            }
            // Enforce the hard cap in the serializable creation transaction.
            // TODO(perf-server): measure replacing the serializable identity count.
            let identities = await transaction.peer.count();
            if (identities >= maxIdentities - IDENTITY_PRUNE_BATCH) {
              // Least recently seen first: rows past the retention window go
              // before any recent one ("updatedAt" is bumped on
              // authentication, claim and release).
              const stale = await transaction.peer.findMany({
                where: prunable,
                select: { id: true },
                orderBy: { updatedAt: "asc" },
                take: IDENTITY_PRUNE_BATCH,
              });
              if (stale.length) {
                const { count } = await transaction.peer.deleteMany({
                  where: {
                    ...prunable,
                    id: { in: stale.map(({ id }) => id) },
                  },
                });
                pruned += count;
                identities -= count;
              }
            }
            // Still at the ceiling: the newcomer replaces the least recently
            // active identity that is offline past the reconnect grace, in
            // no room and with nothing queued (replaceInactiveIdentities),
            // never a connected one.
            if (identities >= maxIdentities && makeRoom) {
              const removed = await makeRoom(
                transaction,
                identities - maxIdentities + 1,
              );
              replaced += removed;
              identities -= removed;
            }
            // Nothing left to replace: the newcomer is refused (1013). A lowered ceiling may require several
            // bounded passes. Commit the removals even when this request
            // still cannot claim a slot.
            if (identities >= maxIdentities) return null;
            if (chargeFleet) await chargeFleet(transaction, "identity");
          }
          if (!ws.data.isVerified || ws.readyState !== 1)
            throw new Error("Authentication socket closed");
          await transaction.peer.upsert({
            where: { publicKey },
            update: { lastPing: at, serverId, socketGeneration },
            create: {
              id: peerId,
              publicKey,
              lastPing: at,
              serverId,
              socketGeneration,
            },
          });
          return {
            created: !existing,
            replaced: existing?.serverId
              ? {
                  serverId: existing.serverId,
                  socketGeneration: existing.socketGeneration,
                }
              : null,
          };
        },
        { isolationLevel: "Serializable" },
      );

    try {
      let commit: IdentityCommit | null;
      let backoffMs = 5;
      for (;;) {
        if (
          !ws.data.isVerified ||
          ws.readyState !== 1 ||
          performance.now() >= deadline
        )
          throw new OverloadRefusal("Authentication timed out");
        try {
          commit = await attempt();
          break;
        } catch (error) {
          if (!isWriteConflict(error)) throw error;
          const remaining = deadline - performance.now();
          if (remaining <= 0) throw error;
          await Bun.sleep(
            Math.min(remaining, backoffMs * (0.5 + Math.random() / 2)),
          );
          backoffMs = Math.min(100, backoffMs * 2);
        }
      }
      if (pruned > 0)
        console.warn("p2party: identities pruned for admission", {
          count: pruned,
        });
      if (replaced > 0)
        reportReplacedIdentities(`${String(replaced)} identity row(s)`);
      if (!commit)
        throw new IdentityAdmissionRefused(IDENTITY_ADMISSION_REFUSED);
      if (charged && !commit.created) refundCreation(ws);
      return commit;
    } catch (error) {
      if (charged) refundCreation(ws);
      throw error;
    }
  };

export const persistVerifiedIdentity = createPersistVerifiedIdentity(
  sharedPrisma,
  undefined,
  undefined,
  undefined,
  SERVER_ID,
  undefined,
  requireLiveWorker,
  chargeCreation,
  replaceInactiveIdentities,
);

/**
 * Take back what a committed authentication wrote, for a socket that then
 * failed to become current (it closed during the commit, or a newer session
 * of its identity became current first).
 *
 * A row this socket created is deleted, and its charge refunded, while it
 * still carries this socket's claim. Otherwise the claim this socket replaced
 * is put back, while the row still carries this socket's claim. Both compare
 * the owner token in the statement, so neither can touch a successor's claim.
 *
 * Returns whether the replaced claim (or its absence) is back in place. When
 * it is not, a successor overwrote this socket's claim, and the replaced
 * socket stays replaced.
 */
export const createUndoIdentityCommit =
  (
    prisma: Pick<ProcessPrismaClient, "peer">,
    serverId: string = SERVER_ID,
    refundCreation: (ws: P2PartyWSClient) => void = refundIdentityCreation,
  ) =>
  async (ws: P2PartyWSClient, commit: IdentityCommit): Promise<boolean> => {
    const mine = {
      id: ws.data.peerId,
      serverId,
      socketGeneration: ws.data.socketGeneration,
    };
    if (commit.created) {
      const { count } = await prisma.peer.deleteMany({
        where: { ...mine, rooms: { none: {} } },
      });
      if (count > 0) refundCreation(ws);
      return count > 0;
    }
    const { count } = await prisma.peer.updateMany({
      where: mine,
      data: commit.replaced ?? { serverId: null, socketGeneration: null },
    });
    return count > 0;
  };

export const undoIdentityCommit = createUndoIdentityCommit(sharedPrisma);
