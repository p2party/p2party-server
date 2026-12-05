import type { PublicRelay } from "./relay/http";
import type { ServerDirectory } from "./directory";
import type { RelayGrants } from "./relay/grants";
import type { HostedGateway } from "./rendezvous/gateway";
import type { SignalingIdentityPolicy } from "./utils/signalingIdentity";
import type { LedgerRole } from "./ledger/role";
import { requireSignalingHost } from "./utils/loginProof";
import { P2PartyWS } from "./wsServer";
import { prisma } from "./prismaClient";
import { dedicatedLeaseConnection, startWorkerLease } from "./db/workerLease";
import { postgresConnection } from "./db/ssl";
import { startupDatabaseCheck } from "./db/schemaCheck";
import { peerLogTag } from "./utils/logTag";
import { reportUnauthenticatedClose } from "./utils/logCounters";
import {
  awaitFleetNotice,
  doorSiblingLink,
  FLEET_NOTICE_MS,
  initPubSub,
  shutdownPubSub,
} from "./pubsub";
import { startDoors } from "./door/service";
import { startRoomRetention } from "./utils/roomRetention";

import type {
  P2PartyWSMsg,
  P2PartyWSClient,
  P2PartyWSEvents,
} from "./wsServer";

const signalingHost = requireSignalingHost(process.env.SIGNALING_HOST);
const events: P2PartyWSEvents = {
  // Peers appear in the journal only as per-boot tags, never by stable id.
  open: (ws: P2PartyWSClient) => {
    console.log("Client has connected", peerLogTag(ws.data.peerId));
  },

  message: (_ws: P2PartyWSClient, _msg: P2PartyWSMsg) => {
    // console.log(`Received message: ${msg} from ${ws.data.peerId}`);
  },

  // A socket that never became current is counted, not logged: anyone can
  // open and drop such sockets far faster than an operator can read them.
  close: (ws: P2PartyWSClient) => {
    if (!ws.data.becameCurrent) reportUnauthenticatedClose("socket(s)");
    else console.log("Client has disconnected:", peerLogTag(ws.data.peerId));
  },
};

export async function checkSchema() {
  // The database must be at exactly the schema this binary was built for before
  // anything else touches it: on an empty, older, newer or half-migrated
  // database, or one that does not answer within the startup bound, the process
  // exits with one line saying what it found and what to run, and never opens
  // the listener. systemd's Restart=always then only repeats that refusal. The
  // check runs on its own bounded connection, not on the Prisma pool.
  const startup = await startupDatabaseCheck(process.env.DATABASE_URL ?? "");
  if (startup.refusal) {
    console.error(startup.refusal);
    process.exit(1);
  }
  if (startup.rekeyed)
    console.warn(
      `p2party: startup re-keyed ${String(startup.rekeyed)} identity row(s) to their derived id`,
    );
}

export async function startSignaling(
  port: number,
  identityPolicy: SignalingIdentityPolicy,
  relay?: RelayGrants,
  hosted?: HostedGateway,
  directory?: ServerDirectory,
  publicGrants?: PublicRelay,
  ledger?: LedgerRole,
) {
  // Cross-instance routing must be live before the first socket is accepted:
  // a peer that connects before this process can be reached by the others is a
  // peer whose signals they silently drop. initPubSub throws rather than starting
  // degraded, because the degraded mode is invisible at runtime.
  let wsServer: P2PartyWS | undefined;
  // Renewed on its own connection, never behind the request pool: a saturated
  // pool must not fence a worker that is merely busy (workerLease.ts).
  const workerLease = await startWorkerLease(
    prisma,
    () => wsServer?.fence(),
    dedicatedLeaseConnection(
      postgresConnection(process.env.DATABASE_URL ?? ""),
    ),
    FLEET_NOTICE_MS,
  );
  await initPubSub();
  // Door mode: its channel and heartbeat (door/service.ts).
  const stopDoors = await startDoors(doorSiblingLink);
  // Not before every other worker has read this one's lease (pubsub.ts,
  // localRegistryTrusted).
  await awaitFleetNotice();
  const roomRetention = startRoomRetention();

  wsServer = new P2PartyWS(
    port,
    events,
    signalingHost,
    ledger?.fetch,
    workerLease.allowsTraffic,
    ledger?.bodyBytes,
    identityPolicy,
    relay,
    hosted,
    directory,
    publicGrants,
  );

  // A surviving worker recovers leases left by an interrupted shutdown.
  return async () => {
    const renewalsStopped = workerLease.stop();
    clearInterval(roomRetention);
    await Promise.all([
      wsServer?.drain(),
      Promise.resolve(renewalsStopped).then(shutdownPubSub),
    ]);
    await stopDoors();
  };
}
