import { ledgerConfig } from "./config";
import { ledgerBodyLimit, ledgerRpc } from "./rpc";
import { LedgerStore } from "./store";

export function ledgerRole(env: NodeJS.ProcessEnv) {
  const config = ledgerConfig({ ...env, LEDGER_ENABLED: "true" })!;
  const store = new LedgerStore(config, env.DATABASE_URL ?? "");
  return { store, fetch: ledgerRpc(store), bodyBytes: ledgerBodyLimit(config) };
}
export type LedgerRole = ReturnType<typeof ledgerRole>;
