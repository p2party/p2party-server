import { ledgerConfig } from "./config";
import { ledgerFollower } from "./follower";
import { ledgerBodyLimit, ledgerRpc } from "./rpc";
import { LedgerStore } from "./store";
import { admissionAddress, admissionSources } from "../utils/admission";

export async function serveReplica(env: NodeJS.ProcessEnv) {
  const config = ledgerConfig(env);
  const database = env.LEDGER_REPLICA_DATABASE_URL;
  const endpoint = env.LEDGER_ORDERING_RPC;
  const port = Number(env.LEDGER_REPLICA_PORT);
  if (
    !config ||
    !database ||
    !endpoint ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw new Error(
      "Configure the replica database, ordering RPC, listen port and pinned ledger",
    );
  const store = new LedgerStore(config, database);
  try {
    await store.initialize("replica");
    const follower = ledgerFollower(store, endpoint);
    const handle = ledgerRpc(store, {
      submit: follower.submit,
      replicaHealth: follower.health,
    });
    const listener = Bun.serve({
      hostname: "127.0.0.1",
      port,
      maxRequestBodySize: ledgerBodyLimit(config),
      async fetch(req, server) {
        const path = new URL(req.url).pathname;
        if (path !== "/rpc" && path !== "/rpc/health")
          return new Response(null, { status: 404 });
        const address = admissionAddress(
          server.requestIP(req)?.address,
          req.headers.get("x-real-ip"),
          env.TRUST_LOCAL_PROXY === "true",
        );
        const source = address ? admissionSources(address) : undefined;
        return handle(req, source?.key, source?.aggregate, source?.coarse);
      },
    });
    let stopping = false;
    let timer: ReturnType<typeof setTimeout>;
    let previousFailure = false;
    async function poll() {
      let delay = 1000;
      try {
        // Pace catch-up batches of 32 receipts while the replica is behind.
        if (!(await follower.sync())) delay = 100;
        if (previousFailure)
          console.info("Testnet replica resumed verified replay");
        previousFailure = false;
      } catch {
        if (!previousFailure)
          console.error("Testnet replica cannot verify the ordering peer");
        previousFailure = true;
      }
      if (!stopping) timer = setTimeout(() => void poll(), delay);
    }
    void poll();
    await new Promise<void>((resolve) => {
      const stop = () => {
        process.off("SIGTERM", stop);
        process.off("SIGINT", stop);
        resolve();
      };
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
    });
    stopping = true;
    clearTimeout(timer!);
    await listener.stop(true);
    await follower.sync().catch(() => undefined);
  } finally {
    await store.close();
  }
}
if (import.meta.main) await serveReplica(process.env);
