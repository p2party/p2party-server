import {
  signalingIdentityConfig,
  openSignalingIdentityPolicy,
} from "./utils/signalingIdentity";
import { ledgerConfig } from "./ledger/config";
import { LedgerStore } from "./ledger/store";
import { ledgerBodyLimit, ledgerRpc } from "./ledger/rpc";
import { requireSignalingHost } from "./utils/loginProof";
import { P2PartyWS, SHUTDOWN_DEADLINE_MS } from "./wsServer";
import { prisma } from "./prismaClient";
import { startWorkerLease } from "./db/workerLease";
import { startupDatabaseCheck } from "./db/schemaCheck";
import { peerLogTag } from "./utils/logTag";
import { describeError } from "./utils/logError";
import { reportUnauthenticatedClose } from "./utils/logCounters";
import { initPubSub, shutdownPubSub } from "./pubsub";
import { startRoomRetention } from "./utils/roomRetention";

import type {
  P2PartyWSMsg,
  P2PartyWSClient,
  P2PartyWSEvents,
} from "./wsServer";

export const pingMilliseconds = 20000;

const configuredPort = process.env.PORT;
const port = configuredPort === undefined ? 3001 : Number(configuredPort);
if (
  (configuredPort !== undefined && !/^\d+$/.test(configuredPort)) ||
  !Number.isSafeInteger(port) ||
  port < 1 ||
  port > 65535
)
  throw new Error("PORT must be an integer between 1 and 65535");
const signalingHost = requireSignalingHost(process.env.SIGNALING_HOST);
const configuredLedger = ledgerConfig(process.env);
const identityConfig = signalingIdentityConfig(process.env);

// The service manager loads the staged EnvironmentFile and runs this exact
// binary as the worker. Module initialization also validates the database
// URL, certificate readability and admission limits without opening a socket.
if (process.argv[2] === "--check-config") {
  console.log("p2party: configuration valid");
  process.exit(0);
}

if (process.argv[2] === "--check-ledger-state") {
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
  process.exit(0);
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
);

// Release this instance's peer claims and routing rows on the way out, so a
// reconnecting peer is not routed to a process that no longer exists.
let shuttingDown = false;
const shutdown = (signal: NodeJS.Signals) => {
  if (shuttingDown) return;
  shuttingDown = true;
  const exitCode = signal === "SIGTERM" ? 0 : 130;
  const renewalsStopped = workerLease.stop();
  clearInterval(roomRetention);
  // A disconnected PostgreSQL or a client that never closes cannot keep a
  // retiring process alive. Surviving workers recover a remaining lease.
  const deadline = setTimeout(
    () => process.exit(exitCode),
    SHUTDOWN_DEADLINE_MS,
  );
  void Promise.all([
    wsServer?.drain(),
    Promise.resolve(renewalsStopped).then(shutdownPubSub),
    ledger?.close(),
    identityPolicy.close(),
  ])
    .catch((error: unknown) =>
      console.error("p2party: shutdown failed", describeError(error)),
    )
    .finally(() => {
      clearTimeout(deadline);
      process.exit(exitCode);
    });
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
// setInterval(() => bws.publish("Published to all"), 3000);

// // Heartbeat mechanism
// const interval = setInterval(async () => {
//   for (const ws of server.websocketClients) {
//     const client = await prisma.peer.findUnique({
//       where: { id: ws.peerId },
//     });
//
//     if (!client) {
//       ws.send(
//         JSON.stringify({
//           type: "error",
//           fromAction: "ping",
//           error: {
//             message: `Could not find client with peer id ${ws.peerId}`,
//           },
//         } as WebSocketMessageError),
//       );
//       ws.close();
//       continue;
//     }
//
//     if (
//       !ws.isAlive ||
//       Date.now() - Number(client.lastPing) > pingMilliseconds
//     ) {
//       ws.send(
//         JSON.stringify({
//           type: "error",
//           fromAction: "ping",
//           error: {
//             message: `WebSocket of client with id ${ws.peerId} will terminate`,
//           },
//         } as WebSocketMessageError),
//       );
//       ws.close();
//       continue;
//     }
//
//     ws.isAlive = false;
//     ws.send("ping"); // Custom ping message
//   }
// }, 10000);
//
// // Handle server close
// server.on("close", () => {
//   clearInterval(interval);
//   prisma.$disconnect();
// });
//
// return server;
