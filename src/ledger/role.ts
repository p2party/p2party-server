import { ledgerConfig } from "./config";
import { ledgerBodyLimit, ledgerRpc } from "./rpc";
import { LedgerStore } from "./store";

export function ledgerRole(env: NodeJS.ProcessEnv) {
  const config = ledgerConfig({ ...env, LEDGER_ENABLED: "true" })!;
  const store = new LedgerStore(config, env.DATABASE_URL ?? "");
  // Creating the RPC handler starts periodic database reads. Keep both
  // preflight commands free of background queries.
  let handler: ReturnType<typeof ledgerRpc> | undefined;
  return {
    store,
    get fetch() {
      return (handler ??= ledgerRpc(store));
    },
    bodyBytes: ledgerBodyLimit(config),
  };
}
export type LedgerRole = ReturnType<typeof ledgerRole>;
