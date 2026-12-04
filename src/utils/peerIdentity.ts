import { isSigningIdentity } from "./signalingIdentity";
import { createHash } from "node:crypto";
import { prisma as sharedPrisma } from "../prismaClient";
import { chargeCreation } from "../db/creationWindow";
import {
  countIdentitiesForCreation,
  IdentityCountNearCeiling,
} from "../db/identityCount";
import { requireLiveWorker } from "../db/workerLease";
import { PENDING_SIGNAL_MAX_AGE_MS } from "../pubsub";
import { createIntervalReport } from "./logCounters";
import { SERVER_ID } from "../serverId";
import { admissionLimits } from "./admission";
import { OverloadRefusal } from "./socketAuth";
import type { ProcessPrismaClient } from "../prismaClient";
import type { P2PartyWSClient } from "../wsServer";

const RETENTION_MS = admissionLimits.membershipTtlDays * 24 * 60 * 60 * 1000;
const IDENTITY_PRUNE_BATCH = 1000;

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
  if (!isSigningIdentity(publicKey))
    throw new Error("Invalid identity public key");
  const bytes = createHash("sha512")
    .update("p2party/signaling/peer-id/v2\0")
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

/**
 * The claim an identity commit read changed before its write: another
 * session of the identity committed in between. Retried like a
 * serialization failure; the next attempt reads the new claim and replaces it.
 */
export class ClaimChanged extends Error {
  constructor() {
    super("Routing claim changed during the identity commit");
  }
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
    error instanceof ClaimChanged ||
    ["40001", "40P01", "P2034", "P2002"].includes(String(failure?.code)) ||
    conflicted(failure?.cause) ||
    conflicted(failure?.meta?.driverAdapterError?.cause)
  );
};

/**
 * Whether a failed identity commit never got a database connection in time:
 * the pool's acquire timeout, or Prisma's transaction start timeout (P2028).
 * That is load, not a fault of the socket, so it closes with 1013 and the
 * client backs off, instead of a bare close it retries at once.
 */
export const isPoolTimeout = (error: unknown): boolean => {
  const failure = error as { code?: unknown; message?: unknown } | null;
  return (
    String(failure?.code) === "P2028" ||
    /timeout exceeded when trying to connect|Unable to start a transaction in the given time/i.test(
      String(failure?.message ?? ""),
    )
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
 * - offline for at least the configured retention period by the database's
 *   clock ("updatedAt" is bumped on authentication, claim and release, and
 *   holds UTC, as Prisma writes it), so every identity of a worker that just
 *   restarted has time to come back;
 * - in no room, and with no frame queued for it younger than the rows'
 *   expiry, PENDING_SIGNAL_MAX_AGE_MS (120 s): an older one is waiting only
 *   for the age sweep (src/pubsub.ts) and protects nothing. An idle
 *   member's memberships are themselves removed after MEMBERSHIP_RETENTION_MS
 *   offline (roomRetention.ts), using the configured membership retention.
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
        AND p."updatedAt" < (now() AT TIME ZONE 'UTC') - ${RETENTION_MS}::double precision * interval '1 millisecond'
        AND p."createdAt" < (now() AT TIME ZONE 'UTC') - ${RETENTION_MS}::double precision * interval '1 millisecond'
        AND p."lastPing" < floor(extract(epoch FROM now()) * 1000)::bigint - ${RETENTION_MS}::bigint
        AND NOT EXISTS (SELECT 1 FROM "_PeerRooms" m WHERE m."A" = p.id)
        AND NOT EXISTS (
          SELECT 1 FROM "PendingSignal" s
          WHERE s."targetPeerId" = p.id
            AND s."createdAt" >= (now() AT TIME ZONE 'UTC') - ${PENDING_SIGNAL_MAX_AGE_MS} * interval '1 millisecond'
        )
      ORDER BY p."lastPing", p.id
      LIMIT ${count}
    ), removed AS (
      -- Checked again on the row the delete locks: an identity that logged in
      -- or joined a room since the read above is not removed.
      DELETE FROM "Peer" p USING victims v WHERE p.id = v.id
        AND p."serverId" IS NULL
        AND p."updatedAt" < (now() AT TIME ZONE 'UTC') - ${RETENTION_MS}::double precision * interval '1 millisecond'
        AND p."lastPing" < floor(extract(epoch FROM now()) * 1000)::bigint - ${RETENTION_MS}::bigint
        AND NOT EXISTS (SELECT 1 FROM "_PeerRooms" m WHERE m."A" = p.id)
      RETURNING 1
    )
    SELECT count(*) AS removed FROM removed`;
  return Number(rows[0]?.removed ?? 0);
};

/**
 * Persist the identity and write this socket's routing claim, in one
 * read-committed transaction, only after signature verification.
 *
 * The claim it replaces is read, then overwritten only where the row still
 * carries that claim; a session of the identity that committed in between
 * fails that write (ClaimChanged) and the commit is tried again, so the claim
 * reported as replaced is the one actually overwritten. Two first logins of
 * one key race on the insert: one fails on the unique key and is tried again
 * as a returning identity. The identity ceiling is enforced by
 * countIdentitiesForCreation (src/db/identityCount.ts), without a scan of the
 * table and without serialization failures.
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
    makeRoom = replaceInactiveIdentities,
    countIdentities: (
      tx: Parameters<typeof replaceInactiveIdentities>[0] &
        Pick<ProcessPrismaClient, "peer">,
      max: number,
    ) => Promise<number> = (tx) => tx.peer.count(),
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
    let charged = false;
    let replaced = 0;
    const attempt = () =>
      prisma.$transaction(
        async (transaction): Promise<IdentityCommit | null> => {
          if (checkWorker) await checkWorker(transaction, serverId);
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
            // Enforce the hard cap in the creation transaction.
            let identities = await countIdentities(transaction, maxIdentities);
            // At capacity, reclaim only expired identities with no memberships
            // or live queued signals. Returning identities bypass this branch.
            if (identities >= maxIdentities) {
              const removed = await makeRoom(
                transaction,
                Math.min(IDENTITY_PRUNE_BATCH, identities - maxIdentities + 1),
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
          if (existing) {
            const { count } = await transaction.peer.updateMany({
              where: {
                publicKey,
                serverId: existing.serverId,
                socketGeneration: existing.socketGeneration,
              },
              data: { lastPing: at, serverId, socketGeneration },
            });
            if (count === 0) throw new ClaimChanged();
          } else {
            // A new row is created with the id derived from its key; an
            // existing row's id is never written (see above).
            const row = {
              id: peerId,
              publicKey,
              lastPing: at,
              serverId,
              socketGeneration,
            };
            await transaction.peer.create({ data: row });
          }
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
        { isolationLevel: "ReadCommitted" },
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
          // The count found the ceiling within reach under the shared lock:
          // again at once, under the exclusive one.
          if (error instanceof IdentityCountNearCeiling) continue;
          if (isPoolTimeout(error))
            throw new OverloadRefusal("Signaling server busy; retry");
          if (!isWriteConflict(error)) throw error;
          const remaining = deadline - performance.now();
          if (remaining <= 0) throw error;
          await Bun.sleep(
            Math.min(remaining, backoffMs * (0.5 + Math.random() / 2)),
          );
          backoffMs = Math.min(100, backoffMs * 2);
        }
      }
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
  countIdentitiesForCreation,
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
