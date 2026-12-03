import {
  httpsOrigin,
  type DirectoryConfig,
  type DirectoryRoles,
} from "./directory";
import { RELAY_LIMITS } from "./relay/grants";
import type { turnSettings } from "./relay/role";
import type { hostedGatewayConfig } from "./rendezvous/gateway";
import { seatsForUplink } from "./rendezvous/bookings";

export function directoryConfig(
  env: NodeJS.ProcessEnv,
  enabled: ReadonlySet<string>,
  hosted: ReturnType<typeof hostedGatewayConfig> | undefined,
  turn: ReturnType<typeof turnSettings>,
): DirectoryConfig | undefined {
  const origin = env.P2PARTY_ORIGIN;
  if (origin === undefined) {
    if (
      env.P2PARTY_PEERS ||
      env.P2PARTY_OPERATOR_KEY_FILE ||
      env.P2PARTY_OPERATOR_NAME ||
      env.P2PARTY_OPERATOR_CONTACT
    )
      throw Error("Set P2PARTY_ORIGIN to publish an operator descriptor");
    return;
  }
  if (!httpsOrigin(origin))
    throw Error("P2PARTY_ORIGIN must be a canonical HTTPS origin");
  const url = new URL(origin);
  const roles: DirectoryRoles = {};
  if (enabled.has("signal"))
    roles.signal = { url: "wss://" + env.SIGNALING_HOST };
  if (hosted) {
    if (!env.RENDEZVOUS_ORIGINS)
      throw Error(
        "Supply this operator's two RENDEZVOUS_ORIGINS before advertising introductions",
      );
    roles.introduce = {
      url: hosted.origins[0],
      seats: seatsForUplink(env.RENDEZVOUS_UPLINK_BPS),
    };
  }
  if (turn?.lookup)
    roles.lookup = {
      urls: (
        env.P2PARTY_LOOKUP_URLS ??
        "stun:" + url.hostname + ":" + (env.P2PARTY_TURN_PORT ?? "3478")
      )
        .split(",")
        .map((s) => s.trim()),
    };
  // Current grant routes authenticate either a signaling account or a local
  // introduction seat. Publish the relay only where a client can get a grant.
  if (turn?.relay && (enabled.has("signal") || hosted))
    roles.relay = {
      urls: turn.relay.urls,
      bytesPerSecond: RELAY_LIMITS.bytesPerSecond,
      grantSeconds: RELAY_LIMITS.seconds,
    };
  if (enabled.has("signal") && env.LEDGER_ENABLED === "true")
    roles.ledger = { url: origin + "/rpc", chainId: env.LEDGER_CHAIN_ID! };
  return {
    origin,
    name: env.P2PARTY_OPERATOR_NAME ?? url.hostname,
    contact: env.P2PARTY_OPERATOR_CONTACT ?? origin,
    roles,
    seeds:
      env.P2PARTY_PEERS?.split(",")
        .map((s) => s.trim())
        .filter(Boolean) ?? [],
  };
}
