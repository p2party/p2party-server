import { httpRoles } from "./httpRoles";
import { configuredTrustedProxies } from "./utils/admission";
import { doorIssuerConfig } from "./door/relayIssuer";
import { publicRelay, type PublicRelay } from "./relay/http";
import {
  signalingIdentityConfig,
  openSignalingIdentityPolicy,
} from "./utils/signalingIdentity";
import { operatorKey, startDirectory, type ServerDirectory } from "./directory";
import { directoryConfig, serverRoles } from "./roles";
import { openTurnRole, turnSettings } from "./relay/role";
import { hostedGatewayConfig, openHostedGateway } from "./rendezvous/gateway";
import { postgresConnection } from "./db/ssl";
import { describeError } from "./utils/logError";
import { doorTagSecret } from "./door/tags";
import {
  followFirstWorker,
  isSocketOnlyWorker,
  prepareFirstWorker,
  rolesOfWorker,
  signalingWorkerIndex,
  signalingWorkersFor,
  startSiblingWorkers,
  workerListenPort,
} from "./signalingWorkers";

// An existing signaling installation can upgrade without binding new listeners.
const env = process.env;
const configuredRoles = serverRoles(env);
const workers = signalingWorkersFor(env, configuredRoles);
const firstWorker = signalingWorkerIndex(env) === 0;
// A socket-only worker leaves the introduction role and the ledger to the
// first worker (signalingWorkers.ts).
const roles = rolesOfWorker(configuredRoles, env);
const ledger = roles.has("ledger")
  ? (await import("./ledger/role")).ledgerRole(env)
  : undefined;
const rawPort = env.PORT ?? "3001";
if (!/^\d+$/.test(rawPort) || +rawPort < 1 || +rawPort > 65535)
  throw Error("PORT must be an integer between 1 and 65535");
const listenPort = workerListenPort(+rawPort, env);

// The signaling role serves the words-and-PIN doors: their day tags derive
// from DOOR_TAG_SECRET, which has no fallback (door/tags.ts).
if (roles.has("signal")) doorTagSecret(env);
const signaling = roles.has("signal")
  ? await import("./signalingWorker")
  : undefined;

const turnConfig = turnSettings(env, roles);
const hostedConfig = roles.has("introduce")
  ? hostedGatewayConfig(env)
  : undefined;
const swarmConfig = roles.has("swarm")
  ? await (await import("./swarm/role")).swarmConfig(env.P2PARTY_SWARM_CONFIG)
  : undefined;
const identityConfig =
  signaling || turnConfig?.relay ? signalingIdentityConfig(env) : undefined;
// The operator directory is the first worker's to publish; the proxy sends
// a socket-only worker nothing but WebSockets.
const publication = isSocketOnlyWorker(env)
  ? undefined
  : directoryConfig(env, roles, hostedConfig, turnConfig);
if (hostedConfig)
  postgresConnection(env.RENDEZVOUS_DATABASE_URL ?? env.DATABASE_URL ?? "");

if (process.argv[2] === "--import-hosted-store") {
  if (!hostedConfig) throw Error("Hosted introductions are disabled");
  const { importStoreCommand } =
    await import("./rendezvous/store/importCommand");
  await importStoreCommand(env, process.argv.slice(3));
  process.exit(0);
}
configuredTrustedProxies();
if (signaling) doorIssuerConfig(env, roles.has("relay"));
if (process.argv[2] === "--check-config") {
  console.log("p2party: configuration valid");
  if (hostedConfig)
    console.log("p2party: PostgreSQL introduction store, SHA-512 booking v2");
  process.exit(0);
}
if (process.argv[2] === "--check-ledger-state") {
  if (!ledger) throw Error("Native ledger is disabled");
  try {
    await ledger.store.preflight();
  } finally {
    await ledger.store.close();
  }
  console.log("p2party: ledger database preflight passed");
  process.exit(0);
}

await signaling?.checkSchema();
let turn: Awaited<ReturnType<typeof openTurnRole>> | undefined;
let hosted: Awaited<ReturnType<typeof openHostedGateway>> | undefined;
let stores:
  | Awaited<
      ReturnType<typeof import("./rendezvous/store/hosted").openHostedStores>
    >
  | undefined;
let directory: ServerDirectory | undefined;
let identity:
  Awaited<ReturnType<typeof openSignalingIdentityPolicy>> | undefined;
let swarm: import("./swarm/role").SwarmRole | undefined;
let publicGrants: PublicRelay | undefined;
let stopListener: (() => Promise<void>) | undefined;
let stopping: Promise<unknown> | undefined;
const stop = () =>
  (stopping ??= Promise.all([
    stopListener?.(),
    hosted?.close(),
    stores?.close(),
    directory?.close(),
    turn?.close(),
  ]).finally(() => {
    swarm?.close();
    return Promise.all([identity?.close(), ledger?.store.close()]);
  }));
try {
  if (swarmConfig)
    swarm = await (await import("./swarm/role")).openSwarm(swarmConfig);
  await ledger?.store.initialize();
  if (turnConfig) turn = await openTurnRole(env, turnConfig);
  if (hostedConfig) {
    if (hostedConfig.canOwnStores) {
      const { openHostedStores } = await import("./rendezvous/store/hosted");
      stores = await openHostedStores(
        env,
        hostedConfig.origins,
        hostedConfig.upstreams,
      );
    }
    hosted = await openHostedGateway(
      env,
      hostedConfig,
      roles.has("relay") ? (turn?.grants ?? null) : undefined,
      roles.has("ledger"),
    );
  }
  if (identityConfig)
    identity = await openSignalingIdentityPolicy(identityConfig);
  if (publication && turnConfig?.relay && identity)
    publicGrants = publicRelay(
      publication.origin,
      turn?.grants ?? null,
      hostedConfig?.origins[0] === publication.origin,
      identity,
      turnConfig.seatOrigin,
    );
  if (publication)
    directory = startDirectory(publication, await operatorKey(env));
  if (signaling) {
    const first =
      workers > 1 && firstWorker ? prepareFirstWorker(env) : undefined;
    stopListener = await signaling.startSignaling(
      listenPort,
      identity!,
      turn?.grants,
      hosted,
      directory,
      publicGrants,
      ledger,
      swarm,
    );
    if (workers > 1 && firstWorker) {
      // This worker serves: start the others (signalingWorkers.ts).
      const siblings = startSiblingWorkers(workers, env);
      const own = stopListener;
      stopListener = async () => {
        await Promise.all([siblings.stop(), own()]);
        first?.removeDirectory();
      };
    } else if (workers > 1)
      followFirstWorker(() => process.kill(process.pid, "SIGTERM"));
  } else if (hosted || directory || ledger || swarm) {
    const http = httpRoles(
      ledger?.fetch,
      ledger?.bodyBytes,
      hosted,
      directory,
      publicGrants,
      swarm,
    );
    const listener = Bun.serve({
      hostname: env.SIGNALING_BIND_HOST,
      ...(swarm && { idleTimeout: 120 }),
      port: +rawPort,
      maxRequestBodySize: http.maxBodyBytes || 0,
      fetch(req, server) {
        return (
          http.dispatch(
            req,
            new URL(req.url),
            () => server.requestIP(req)?.address,
          ) ?? new Response(null, { status: 404 })
        );
      },
    });
    stopListener = async () => {
      await listener.stop(true);
    };
  }
} catch (error) {
  await stop();
  throw error;
}

const shutdown = (signal: NodeJS.Signals) => {
  if (stopping) return;
  const exitCode = signal === "SIGTERM" ? 0 : 130;
  const deadline = setTimeout(() => process.exit(exitCode), 5000);
  void stop()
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
