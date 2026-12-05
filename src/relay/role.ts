import { Pool } from "pg";
import { isAbsolute } from "node:path";
import { httpsOrigin } from "../directory";
import { postgresConnection } from "../db/ssl";
import { RelayGrants, relayConfig } from "./grants";
import { coturnConfig, superviseCoturn } from "./supervisor";

export function turnSettings(
  env: NodeJS.ProcessEnv,
  roles: ReadonlySet<string>,
) {
  const relay = roles.has("relay") ? relayConfig(env) : undefined;
  const lookup = roles.has("lookup");
  const seatOrigin = env.P2PARTY_RELAY_LOCAL_SEAT_ORIGIN;
  if (
    seatOrigin !== undefined &&
    (!relay || !httpsOrigin(seatOrigin) || !httpsOrigin(env.P2PARTY_ORIGIN))
  )
    throw Error(
      "A local seat issuer needs a configured relay and canonical HTTPS origins",
    );
  if (!relay && !lookup) return;
  const state = env.P2PARTY_STATE_DIR;
  if (!state || !isAbsolute(state))
    throw Error(
      "Set P2PARTY_STATE_DIR to the operator's absolute state directory",
    );
  coturnConfig(env, relay, lookup, state);
  return {
    lookup,
    relay,
    seatOrigin,
    database: relay ? postgresConnection(env.DATABASE_URL ?? "") : undefined,
  };
}

/**
 * Tests only: with P2PARTY_TEST_HOOKS=1 and
 * P2PARTY_TEST_RELAY_WITHOUT_COTURN=1 the grant issuer runs without its
 * coturn child and issues no permits, so that a test on a machine without
 * the p2party coturn build can redeem real grants and read the rows they
 * leave (tests/door/doorPrivacy.throwaway.test.ts). No deployment sets
 * either variable (tests/deploy.contract.test.ts).
 */
const coturnlessForTests = (env: NodeJS.ProcessEnv) =>
  env.P2PARTY_TEST_HOOKS === "1" &&
  env.P2PARTY_TEST_RELAY_WITHOUT_COTURN === "1";

export async function openTurnRole(
  env: NodeJS.ProcessEnv,
  settings: NonNullable<ReturnType<typeof turnSettings>>,
) {
  const child = coturnlessForTests(env)
    ? {
        permits: { issue: async () => {}, retire: async () => {} },
        ready: () => true,
        close: async () => {},
      }
    : await superviseCoturn(env, settings.relay, settings.lookup);
  if (!settings.relay || !settings.database || !child.permits)
    return { grants: undefined, close: child.close };
  const pool = new Pool({
    ...settings.database,
    max: 4,
    connectionTimeoutMillis: 2500,
    statement_timeout: 3500,
    lock_timeout: 2500,
    idle_in_transaction_session_timeout: 5000,
  });
  pool.on("error", () =>
    console.error("p2party: relay database connection interrupted"),
  );
  let initialized = false,
    closed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopCleanup: (() => Promise<void>) | undefined;
  const grants = new RelayGrants(
    pool,
    settings.relay,
    () => !closed && initialized && child.ready(),
    child.permits,
  );
  const initialize = async (): Promise<void> => {
    try {
      await grants.initialize();
      if (closed) return;
      stopCleanup = grants.startCleanup();
      initialized = true;
    } catch {
      if (!closed) retry = setTimeout(() => void initialize(), 5000);
    }
  };
  void initialize();
  return {
    grants,
    async close() {
      closed = true;
      clearTimeout(retry);
      await stopCleanup?.();
      await Promise.all([child.close(), pool.end()]);
    },
  };
}
