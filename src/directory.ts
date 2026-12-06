import { relayGrantPath } from "./relay/grants";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute, join } from "node:path";
import { SIGNALING_PROTOCOL_VERSION } from "./utils/signalingProtocol";
import { SERVER_VERSION } from "./version";
import {
  descriptorPath,
  fetchPeerDescriptor,
  maxDescriptorBytes,
} from "./directoryPeer";
export { descriptorPath };

const hour = 3600000;
export const maxDirectoryPeers = 32;
type Endpoint = { url: string };
export type DirectoryRoles = {
  signal?: Endpoint;
  introduce?: Endpoint & { seats: number };
  lookup?: { urls: string[] };
  relay?: {
    url: string;
    urls: string[];
    /**
     * The relay's public IP addresses, in canonical form (relayAddresses):
     * a client can tell from them a candidate of this relay that a peer
     * announces as its own.
     */
    addresses: string[];
    bytesPerSecond: number;
    grantSeconds: number;
    grants: ("account" | "local-seat")[];
  };
  witness?: Endpoint;
  ledger?: Endpoint & { chainId: string };
};
type DescriptorBody = {
  v: 1;
  origin: string;
  operator: { name: string; contact: string; key: string };
  software: { version: string; protocol: number };
  roles: DirectoryRoles;
  peers: string[];
  issuedAt: number;
};
export type ServerDescriptor = DescriptorBody & { signature: string };

export function httpsOrigin(s: unknown): s is string {
  if (typeof s !== "string" || s.length > 512 || !URL.canParse(s)) return false;
  const u = new URL(s);
  return u.protocol === "https:" && u.origin === s;
}
function exact(
  value: unknown,
  fields: string,
): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).sort().join() === fields
  );
}
function text(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    value.trim() === value &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}
function endpoint(value: unknown, scheme: string) {
  if (!text(value, 512) || !URL.canParse(value)) return false;
  const u = new URL(value);
  return (
    u.protocol === scheme && !u.username && !u.password && !u.search && !u.hash
  );
}
export function iceList(value: unknown, relay: boolean) {
  if (!Array.isArray(value) || !value.length || value.length > 16) return false;
  return value.every((url) => {
    if (!text(url, 512)) return false;
    const match =
      /^(stun|stuns|turn|turns):([a-z0-9.-]+|\[[0-9a-f:]+\])(?::([1-9][0-9]{0,4}))?(?:\?transport=(tcp|udp))?$/i.exec(
        url,
      );
    return (
      !!match &&
      (relay
        ? /^turns?$/.test(match[1])
        : /^stuns?$/.test(match[1]) && !match[4]) &&
      (!match[3] || Number(match[3]) <= 65535) &&
      !(match[1] === "turns" && match[4] === "udp")
    );
  });
}
/**
 * The one text of an IP address: IPv4 in dotted decimal; IPv6 in lower case,
 * without leading zeros, its longest run of two or more zero groups
 * compressed (RFC 5952 4), as a URL host writes it. Undefined for anything
 * else, a zone index, and an IPv4-mapped IPv6 address, whose IPv4 form is
 * the address.
 */
export function canonicalAddress(value: string): string | undefined {
  const family = isIP(value);
  if (!family || value.includes("%")) return undefined;
  if (family === 4) return new URL(`http://${value}`).hostname;
  const address = new URL(`http://[${value}]`).hostname.slice(1, -1);
  return /^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(address)
    ? undefined
    : address;
}
/**
 * One to four distinct IP addresses, each in its canonical form. The SDK
 * checks descriptors with its own copy of these rules (src/directory.ts
 * there), until it alone validates them (plan 10, X1).
 */
export function relayAddresses(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 4 &&
    new Set(value).size === value.length &&
    value.every(
      (address) =>
        typeof address === "string" && canonicalAddress(address) === address,
    )
  );
}
function positive(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function validRoles(roles: unknown, origin: string) {
  if (!roles || typeof roles !== "object" || Array.isArray(roles)) return false;
  return Object.entries(roles).every(([role, item]) => {
    switch (role) {
      case "signal":
        return exact(item, "url") && endpoint(item.url, "wss:");
      case "witness":
        return exact(item, "url") && endpoint(item.url, "https:");
      case "introduce":
        return (
          exact(item, "seats,url") &&
          endpoint(item.url, "https:") &&
          positive(item.seats)
        );
      case "ledger":
        return (
          exact(item, "chainId,url") &&
          endpoint(item.url, "https:") &&
          typeof item.chainId === "string" &&
          /^0x[0-9a-f]{64}$/.test(item.chainId)
        );
      case "lookup":
        return exact(item, "urls") && iceList(item.urls, false);
      case "relay":
        return (
          exact(
            item,
            "addresses,bytesPerSecond,grantSeconds,grants,url,urls",
          ) &&
          relayAddresses(item.addresses) &&
          item.url === origin + relayGrantPath &&
          Array.isArray(item.grants) &&
          item.grants[0] === "account" &&
          (item.grants.length === 1 ||
            (item.grants.length === 2 &&
              item.grants[1] === "local-seat" &&
              Object.hasOwn(roles, "introduce"))) &&
          iceList(item.urls, true) &&
          positive(item.bytesPerSecond) &&
          positive(item.grantSeconds)
        );
      default:
        return false;
    }
  });
}

// The descriptor schema contains only strings, safe integers, arrays and objects.
// Sorting keys by UTF-16 code units agrees with canonical JSON for this subset.
export function canonicalDirectoryJSON(value: unknown): string {
  if (Array.isArray(value))
    return "[" + value.map(canonicalDirectoryJSON).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(record)
        .sort()
        .map(
          (key) =>
            JSON.stringify(key) + ":" + canonicalDirectoryJSON(record[key]),
        )
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}
function decode(s: unknown, size: number) {
  if (typeof s !== "string" || s.length !== Math.ceil((size * 4) / 3)) return;
  const b = Buffer.from(s, "base64url");
  if (b.length === size && b.toString("base64url") === s) return b;
}
export function verifyDescriptor(
  value: unknown,
  origin: string,
  now = Date.now(),
): value is ServerDescriptor {
  if (
    !exact(value, "issuedAt,operator,origin,peers,roles,signature,software,v")
  )
    return false;
  const d = value as ServerDescriptor;
  if (
    d.v !== 1 ||
    !httpsOrigin(origin) ||
    d.origin !== origin ||
    !exact(d.software, "protocol,version") ||
    d.software.protocol !== SIGNALING_PROTOCOL_VERSION ||
    !text(d.software.version, 64) ||
    !exact(d.operator, "contact,key,name") ||
    !text(d.operator.name, 128) ||
    !text(d.operator.contact, 256) ||
    typeof d.operator.key !== "string" ||
    !Array.isArray(d.peers) ||
    d.peers.length > maxDirectoryPeers ||
    !d.peers.every(httpsOrigin) ||
    new Set(d.peers).size !== d.peers.length ||
    d.peers.includes(origin) ||
    !Number.isSafeInteger(d.issuedAt) ||
    d.issuedAt < now - 2 * hour ||
    d.issuedAt > now + 5 * 60_000 ||
    !validRoles(d.roles, origin)
  )
    return false;
  const key = d.operator.key;
  if (!key.startsWith("ed25519.") || !decode(key.slice(8), 32)) return false;
  const { signature, ...body } = d;
  const bytes = decode(signature, 64);
  if (!bytes) return false;
  try {
    const publicKey = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: key.slice(8) },
      format: "jwk",
    });
    return verify(
      null,
      Buffer.from(canonicalDirectoryJSON(body)),
      publicKey,
      bytes,
    );
  } catch {
    return false;
  }
}
export async function operatorKey(env: NodeJS.ProcessEnv) {
  let pem: string;
  const configured = env.P2PARTY_OPERATOR_KEY_FILE;
  if (configured) {
    if (!isAbsolute(configured))
      throw Error("P2PARTY_OPERATOR_KEY_FILE must be absolute");
    pem = await readFile(configured, "utf8");
  } else {
    const state = env.P2PARTY_STATE_DIR;
    if (!state || !isAbsolute(state))
      throw Error(
        "Set an absolute P2PARTY_STATE_DIR to retain the operator identity",
      );
    await mkdir(state, { mode: 0o700, recursive: true });
    const path = join(state, "operator-ed25519.pem");
    try {
      pem = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const generated = generateKeyPairSync("ed25519").privateKey.export({
        format: "pem",
        type: "pkcs8",
      });
      const tmp = join(state, ".operator-" + randomUUID());
      await writeFile(tmp, generated, { mode: 0o600, flag: "wx" });
      try {
        await link(tmp, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      } finally {
        await unlink(tmp);
      }
      pem = await readFile(path, "utf8");
    }
  }
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519")
    throw Error("Expected an Ed25519 operator signing key");
  return key;
}

export type DirectoryConfig = {
  origin: string;
  name: string;
  contact: string;
  roles: DirectoryRoles;
  seeds: string[];
};
export function signingDescriptor(
  config: DirectoryConfig,
  key: KeyObject,
  peers: string[],
  issuedAt = Date.now(),
): ServerDescriptor {
  const x = createPublicKey(key).export({ format: "jwk" }).x;
  const body: DescriptorBody = {
    v: 1,
    origin: config.origin,
    operator: {
      name: config.name,
      contact: config.contact,
      key: "ed25519." + x,
    },
    software: { protocol: SIGNALING_PROTOCOL_VERSION, version: SERVER_VERSION },
    roles: config.roles,
    peers,
    issuedAt,
  };
  return {
    ...body,
    signature: sign(
      null,
      Buffer.from(canonicalDirectoryJSON(body)),
      key,
    ).toString("base64url"),
  };
}

export function startDirectory(
  config: DirectoryConfig,
  key: KeyObject,
  load = fetchPeerDescriptor,
) {
  if (
    config.seeds.length > maxDirectoryPeers ||
    !config.seeds.every(httpsOrigin)
  )
    throw Error("Invalid P2PARTY_PEERS origin list");
  let descriptor = signingDescriptor(config, key, []);
  const baseBytes = Buffer.byteLength(JSON.stringify(descriptor));
  if (
    baseBytes > maxDescriptorBytes ||
    !verifyDescriptor(descriptor, config.origin)
  )
    throw Error("Invalid public operator descriptor settings");
  let closed = false;
  const stop = new AbortController();
  let active: Promise<void> | undefined;
  async function discover() {
    // Configured seeds can use a private network. Learned peers must be public.
    const seeds = new Set(config.seeds);
    const queue = [...new Set([...config.seeds, ...descriptor.peers])].filter(
      (s) => s !== config.origin,
    );
    const verified: string[] = [];
    let remainingBytes = maxDescriptorBytes - baseBytes;
    for (let i = 0; i < Math.min(queue.length, maxDirectoryPeers) && !closed;) {
      const batch = queue.slice(i, i + Math.min(4, maxDirectoryPeers - i));
      const results = await Promise.all(
        batch.map(async (origin) => {
          try {
            const value = await load(origin, seeds.has(origin), stop.signal);
            if (verifyDescriptor(value, origin)) return { origin, value };
          } catch {
            /* unreachable, stale and invalid peers are omitted */
          }
        }),
      );
      for (const result of results)
        if (result) {
          const bytes = Buffer.byteLength(JSON.stringify(result.origin)) + 1;
          if (bytes <= remainingBytes) {
            verified.push(result.origin);
            remainingBytes -= bytes;
          }
          for (const peer of result.value.peers) {
            if (queue.length >= maxDirectoryPeers) break;
            if (peer !== config.origin && !queue.includes(peer))
              queue.push(peer);
          }
        }
      // A partial batch can discover new origins at its next array position.
      i += batch.length;
    }
    if (!closed) descriptor = signingDescriptor(config, key, verified.sort());
  }
  const refresh = () =>
    (active ??= discover().finally(() => {
      active = undefined;
    }));
  void refresh();
  const timer = setInterval(() => void refresh(), hour);
  timer.unref();
  return {
    refresh,
    fetch(request: Request) {
      if (request.method !== "GET")
        return new Response(null, { status: 405, headers: { allow: "GET" } });
      return Response.json(descriptor, {
        headers: {
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=60",
          "x-content-type-options": "nosniff",
        },
      });
    },
    close() {
      closed = true;
      clearInterval(timer);
      stop.abort();
    },
  };
}
export type ServerDirectory = ReturnType<typeof startDirectory>;
