import type { ServerDirectory } from "./directory";
import type { RelayGrants } from "./relay/grants";
import type { HostedGateway } from "./rendezvous/gateway";
import {
  signalingIdentityConfig,
  openSignalingIdentityPolicy,
} from "./utils/signalingIdentity";
import { ledgerConfig } from "./ledger/config";
import { LedgerStore } from "./ledger/store";
import { ledgerBodyLimit, ledgerRpc } from "./ledger/rpc";
import { requireSignalingHost } from "./utils/loginProof";
import { P2PartyWS } from "./wsServer";
import { prisma } from "./prismaClient";
import { startWorkerLease } from "./db/workerLease";
import { startupDatabaseCheck } from "./db/schemaCheck";
import { peerLogTag } from "./utils/logTag";
import { reportUnauthenticatedClose } from "./utils/logCounters";
import { initPubSub, shutdownPubSub } from "./pubsub";
import { startRoomRetention } from "./utils/roomRetention";

import type {
  P2PartyWSMsg,
  P2PartyWSClient,
  P2PartyWSEvents,
} from "./wsServer";

const signalingHost = requireSignalingHost(process.env.SIGNALING_HOST);
const configuredLedger = ledgerConfig(process.env);
const identityConfig = signalingIdentityConfig(process.env);

export async function checkLedgerState() {
  if (!configuredLedger) throw new Error("Native ledger is disabled");
  const candidate = new LedgerStore(
    configuredLedger,
    process.env.DATABASE_URL!,
  );
  try {
    await candidate.preflight();
  } finally {
    await candidate.close();
  }
  console.log("p2party: ledger database preflight passed");
}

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
  relay?: RelayGrants,
  hosted?: HostedGateway,
  directory?: ServerDirectory,
) {
  // Cross-instance routing must be live before the first socket is accepted:
  // a peer that connects before this process can be reached by the others is a
  // peer whose signals they silently drop. initPubSub throws rather than starting
  // degraded, because the degraded mode is invisible at runtime.
  const ledger = configuredLedger
    ? new LedgerStore(configuredLedger, process.env.DATABASE_URL!)
    : undefined;
  if (ledger) await ledger.initialize();
  const identityPolicy = await openSignalingIdentityPolicy(identityConfig);
  let wsServer: P2PartyWS | undefined;
  const workerLease = await startWorkerLease(prisma, () => wsServer?.fence());
  await initPubSub();
  const roomRetention = startRoomRetention();

  wsServer = new P2PartyWS(
    port,
    events,
    signalingHost,
    ledger && ledgerRpc(ledger),
    workerLease.allowsTraffic,
    ledger && ledgerBodyLimit(ledger.config),
    identityPolicy,
    relay,
    hosted,
    directory,
  );

  // A surviving worker recovers leases left by an interrupted shutdown.
  return async () => {
    const renewalsStopped = workerLease.stop();
    clearInterval(roomRetention);
    await Promise.all([
      wsServer?.drain(),
      Promise.resolve(renewalsStopped).then(shutdownPubSub),
      ledger?.close(),
      identityPolicy.close(),
    ]);
  };
}
