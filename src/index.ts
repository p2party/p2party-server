import {
  descriptorPath,
  operatorKey,
  startDirectory,
  type ServerDirectory,
} from "./directory";
import { directoryConfig } from "./roles";
import { openTurnRole, turnSettings } from "./relay/role";
import {
  hostedBodyBytes,
  hostedGatewayConfig,
  openHostedGateway,
} from "./rendezvous/gateway";
import { postgresConnection } from "./db/ssl";
import { describeError } from "./utils/logError";

// An existing signaling installation can upgrade without binding new listeners.
const env = process.env;
const roles = new Set(
  (env.P2PARTY_ROLES ?? "signal").split(",").map((role) => role.trim()),
);
for (const role of roles) {
  if (!["signal", "introduce", "lookup", "relay"].includes(role))
    throw Error("Unknown P2PARTY_ROLES entry");
}
const rawPort = env.PORT ?? "3001";
if (!/^\d+$/.test(rawPort) || +rawPort < 1 || +rawPort > 65535)
  throw Error("PORT must be an integer between 1 and 65535");

const signaling = roles.has("signal")
  ? await import("./signalingWorker")
  : undefined;
const turnConfig = turnSettings(env, roles);
const hostedConfig = roles.has("introduce")
  ? hostedGatewayConfig(env)
  : undefined;
const publication = directoryConfig(env, roles, hostedConfig, turnConfig);
if (hostedConfig) postgresConnection(env.DATABASE_URL ?? "");

if (process.argv[2] === "--check-config") {
  console.log("p2party: configuration valid");
  process.exit(0);
}
if (process.argv[2] === "--check-ledger-state") {
  if (!signaling) throw Error("Native ledger is disabled");
  await signaling.checkLedgerState();
  process.exit(0);
}

await signaling?.checkSchema();
let turn: Awaited<ReturnType<typeof openTurnRole>> | undefined;
let hosted: Awaited<ReturnType<typeof openHostedGateway>> | undefined;
let directory: ServerDirectory | undefined;
let stopListener: (() => Promise<void>) | undefined;
let stopping: Promise<unknown> | undefined;
const stop = () =>
  (stopping ??= Promise.all([
    stopListener?.(),
    hosted?.close(),
    directory?.close(),
    turn?.close(),
  ]));
try {
  if (turnConfig) turn = await openTurnRole(env, turnConfig);
  if (hostedConfig)
    hosted = await openHostedGateway(
      env,
      hostedConfig,
      roles.has("relay") ? (turn?.grants ?? null) : undefined,
    );
  if (publication)
    directory = startDirectory(publication, await operatorKey(env));
  if (signaling) {
    stopListener = await signaling.startSignaling(
      +rawPort,
      turn?.grants,
      hosted,
      directory,
    );
  } else if (hosted || directory) {
    const listener = Bun.serve({
      hostname: env.SIGNALING_BIND_HOST,
      port: +rawPort,
      maxRequestBodySize: hostedBodyBytes,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === descriptorPath && directory)
          return directory.fetch(req);
        if (hosted?.accepts(url)) return hosted.fetch(req);
        return new Response(null, { status: 404 });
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
