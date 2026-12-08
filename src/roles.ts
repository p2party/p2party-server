import {
  canonicalAddress,
  httpsOrigin,
  iceList,
  relayAddresses,
  type DirectoryConfig,
  type DirectoryRoles,
} from "./directory";
import { relayGrantPath, relayLimits } from "./relay/grants";
import type { turnSettings } from "./relay/role";
import type { hostedGatewayConfig } from "./rendezvous/gateway";
import { seatsForUplink } from "./rendezvous/bookings";
import { SIGNALING_PATH } from "./utils/signalingProtocol";

const newInstallRoles = ["signal", "introduce", "lookup", "relay"];
export function serverRoles(env: NodeJS.ProcessEnv) {
  // A published operator uses the common defaults. Unconfigured existing
  // sockets keep their previous listeners until the operator supplies an origin.
  const legacy = env.P2PARTY_ROLES === undefined;
  const selected = legacy
    ? env.P2PARTY_ORIGIN
      ? newInstallRoles
      : ["signal"]
    : env
        .P2PARTY_ROLES!.split(",")
        .map((role) => role.trim())
        .filter(Boolean);
  const roles = new Set(selected);
  if (legacy && env.LEDGER_ENABLED !== undefined) {
    if (!["true", "false"].includes(env.LEDGER_ENABLED))
      throw Error("LEDGER_ENABLED must be true or false");
    if (env.LEDGER_ENABLED === "true") roles.add("ledger");
  }
  for (const role of roles) {
    if (role === "witness")
      throw Error("The assembly witness protocol is not implemented");
    if (![...newInstallRoles, "ledger", "swarm"].includes(role))
      throw Error("Unknown P2PARTY_ROLES entry");
  }
  return roles;
}

/**
 * P2PARTY_RELAY_ADDRESSES: the public IP addresses the advertised relay
 * relays from, IPv4 and IPv6, comma-separated, written in the descriptor in
 * canonical form (directory.ts, canonicalAddress).
 */
function relayAddressesConfig(env: NodeJS.ProcessEnv): string[] {
  const addresses = (env.P2PARTY_RELAY_ADDRESSES ?? "")
    .split(",")
    .map((entry) => canonicalAddress(entry.trim()));
  if (!relayAddresses(addresses))
    throw Error(
      "Set P2PARTY_RELAY_ADDRESSES to the advertised relay's public IP addresses: one to four, distinct",
    );
  return addresses;
}

export function directoryConfig(
  env: NodeJS.ProcessEnv,
  enabled: ReadonlySet<string>,
  hosted: ReturnType<typeof hostedGatewayConfig> | undefined,
  turn: ReturnType<typeof turnSettings>,
): DirectoryConfig | undefined {
  const origin = env.P2PARTY_ORIGIN;
  if (origin === undefined) {
    if (
      env.P2PARTY_PROXY_RELAY_URLS ||
      env.P2PARTY_LOOKUP_URLS ||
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
    roles.signal = { url: "wss://" + env.SIGNALING_HOST + SIGNALING_PATH };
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
  // The primary introduction frontend can sign its operator's separately
  // hosted lookup using the same public URLs as the lookup owner.
  if (turn?.lookup || env.P2PARTY_LOOKUP_URLS !== undefined) {
    if (!turn?.lookup && hosted?.origins[0] !== origin)
      throw Error(
        "A separately hosted lookup needs the primary introduction origin",
      );
    const urls = (
      env.P2PARTY_LOOKUP_URLS ??
      "stun:" + url.hostname + ":" + (env.P2PARTY_TURN_PORT ?? "3478")
    )
      .split(",")
      .map((entry) => entry.trim());
    if (!iceList(urls, false)) throw Error("Expected public STUN lookup URLs");
    roles.lookup = { urls };
  }
  // The operator may route this origin's grant path to its separate relay worker.
  // The signing frontend needs only the public ICE URLs. It cannot issue grants.
  const proxyRelay = env.P2PARTY_PROXY_RELAY_URLS?.split(",").map((url) =>
    url.trim(),
  );
  if (proxyRelay && (turn?.relay || !iceList(proxyRelay, true)))
    throw Error(
      "P2PARTY_PROXY_RELAY_URLS needs valid TURN URLs and a separately hosted relay role",
    );
  const relayUrls = turn?.relay?.urls ?? proxyRelay;
  if (relayUrls)
    roles.relay = {
      url: origin + relayGrantPath,
      grants:
        hosted?.origins[0] === origin ? ["account", "local-seat"] : ["account"],
      urls: relayUrls,
      addresses: relayAddressesConfig(env),
      bytesPerSecond: relayLimits(env).bytesPerSecond,
      grantSeconds: relayLimits(env).seconds,
    };
  if (enabled.has("ledger"))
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
