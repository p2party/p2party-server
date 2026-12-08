import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute, join } from "node:path";
import { RELAY_LIMITS, relayConfig } from "./grants";
import { RelayPermits } from "./permits";
import peerPolicy from "./peer-policy.conf" with { type: "text" };

const RELAY_BUILD = "4.19.2-p2party4";
type RelayConfig = NonNullable<ReturnType<typeof relayConfig>>;
const configValue = (s: string) => {
  if (!s || /[\r\n\0]/.test(s) || s.trim() !== s)
    throw Error("Invalid coturn configuration value");
  return s;
};
function port(env: NodeJS.ProcessEnv, key: string, fallback: number) {
  const raw = env[key] ?? String(fallback);
  if (!/^\d{1,5}$/.test(raw) || +raw < 1 || +raw > 65535)
    throw Error("Invalid port in " + key);
  return +raw;
}

export function coturnConfig(
  env: NodeJS.ProcessEnv,
  relay: RelayConfig | undefined,
  lookup: boolean,
  directory: string,
) {
  const limits = relay?.limits ?? RELAY_LIMITS;
  const listen = env.P2PARTY_TURN_LISTEN_IP;
  const relayIp = env.P2PARTY_TURN_RELAY_IP;
  if ((listen && !isIP(listen)) || (relayIp && !isIP(relayIp)))
    throw Error("Expected a literal coturn bind address");
  const udpPort = port(env, "P2PARTY_TURN_PORT", 3478);
  const tlsPort = port(env, "P2PARTY_TURN_TLS_PORT", 443);
  const minPort = port(env, "P2PARTY_TURN_MIN_PORT", 49152);
  const maxPort = port(env, "P2PARTY_TURN_MAX_PORT", 65535);
  if (maxPort < minPort || udpPort === tlsPort)
    throw Error("Invalid coturn listener or relay port range");
  const cert = env.P2PARTY_TURN_CERT,
    key = env.P2PARTY_TURN_KEY;
  if (
    Boolean(cert) !== Boolean(key) ||
    (cert && !isAbsolute(cert)) ||
    (key && !isAbsolute(key)) ||
    (!cert && relay?.urls.some((url) => url.startsWith("turns:")))
  )
    throw Error("TURN over TLS requires certificate and key paths");
  const pidfile = join(directory, "turnserver.pid");
  const lines = [
    "listening-port=" + udpPort,
    "alt-listening-port=0",
    "alt-tls-listening-port=0",
    listen && "listening-ip=" + listen,
    relayIp && "relay-ip=" + relayIp,
    // TURN over TLS accepts TLS 1.3 only. No curve is named, so the key
    // exchange is OpenSSL's own preference: the post-quantum hybrid
    // X25519MLKEM768 first where the host's OpenSSL is 3.5 or later, and
    // classical X25519 for a client without it.
    cert && key
      ? [
          "tls-listening-port=" + tlsPort,
          "cert=" + configValue(cert),
          "pkey=" + configValue(key),
          "no-tlsv1_2",
        ].join("\n")
      : "no-tls",
    "no-dtls",
    "fingerprint",
    "no-cli",
    "no-software-attribute",
    "simple-log",
    "no-stdout-log",
    "log-file=/dev/null",
    "pidfile=" + configValue(pidfile),
    !lookup && "no-stun",
  ];
  if (relay)
    lines.push(
      "use-auth-secret",
      "static-auth-secret=" + configValue(relay.secret),
      "realm=" + configValue(relay.scope),
      "max-bps=" + limits.bytesPerSecond,
      "bps-capacity=" + limits.capacityBytesPerSecond,
      "total-quota=" + limits.allocations,
      "user-quota=" + limits.allocationsPerGrant,
      "max-allocate-lifetime=600",
      "min-port=" + minPort,
      "max-port=" + maxPort,
      peerPolicy.trimEnd(),
      // The relay's own addresses are no peer (security review of 6
      // December, M3): an allocation cannot reach the relay's listeners or
      // its other allocations, nor anything else served on its addresses.
      ...[relayIp, listen]
        .filter((ip) => ip && ip !== "0.0.0.0" && ip !== "::")
        .map((ip) => "denied-peer-ip=" + ip),
    );
  else lines.push("stun-only");
  const probeIp =
    !listen || listen === "0.0.0.0"
      ? "127.0.0.1"
      : listen === "::"
        ? "::1"
        : listen;
  return {
    text: lines.filter(Boolean).join("\n") + "\n",
    probeIp,
    udpPort,
    pidfile,
  };
}

// Probe the local child with an ordinary Binding or unauthenticated Allocate.
// The latter must answer 401 before the issuer may promise a TURN allocation.
function listening(
  host: string,
  port: number,
  turn: boolean,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createSocket(isIP(host) === 6 ? "udp6" : "udp4");
    const request = Buffer.alloc(turn ? 28 : 20);
    request.writeUInt16BE(turn ? 3 : 1);
    request.writeUInt16BE(request.length - 20, 2);
    request.writeUInt32BE(0x2112a442, 4);
    randomBytes(12).copy(request, 8);
    if (turn) {
      request.writeUInt16BE(0x19, 20);
      request.writeUInt16BE(4, 22);
      request[24] = 17;
    }
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.close();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 750);
    socket.once("error", () => finish(false));
    socket.connect(port, host, () => {
      socket.once("message", (data) => {
        if (
          data.length < 20 ||
          !data.subarray(4, 20).equals(request.subarray(4, 20)) ||
          data.readUInt16BE(2) !== data.length - 20 ||
          data.readUInt16BE(0) !== (turn ? 0x113 : 0x101)
        )
          return finish(false);
        if (!turn) return finish(true);
        for (let off = 20; off + 4 <= data.length;) {
          const len = data.readUInt16BE(off + 2);
          if (off + 4 + len > data.length) break;
          if (data.readUInt16BE(off) === 9 && len >= 4)
            return finish(data[off + 6] === 4 && data[off + 7] === 1);
          off += 4 + ((len + 3) & ~3);
        }
        finish(false);
      });
      socket.send(request, (err) => {
        if (err) finish(false);
      });
    });
  });
}

export async function superviseCoturn(
  env: NodeJS.ProcessEnv,
  relay: RelayConfig | undefined,
  lookup: boolean,
) {
  const state = env.P2PARTY_STATE_DIR;
  if (!state || !isAbsolute(state))
    throw Error(
      "P2PARTY_STATE_DIR must be an absolute operator-owned directory",
    );
  const binary = env.P2PARTY_COTURN_BINARY ?? "/usr/bin/turnserver";
  if (!isAbsolute(binary))
    throw Error("P2PARTY_COTURN_BINARY must be absolute");
  const version = Bun.spawnSync([binary, "--version"], {
    timeout: 3000,
    stderr: "ignore",
  });
  if (
    !version.success ||
    (relay && version.stdout.toString().trim() !== RELAY_BUILD)
  )
    throw Error(
      "The relay requires the p2party coturn build with shared grant limits",
    );
  await mkdir(state, { mode: 0o700, recursive: true });
  const permits = relay
    ? new RelayPermits(join(state, "relay-grants"))
    : undefined;
  await permits?.initialize();
  const dir = await mkdtemp(join(state, "coturn-"));
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let closed = false,
    ready = false,
    probing = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    const config = coturnConfig(env, relay, lookup, dir);
    const path = join(dir, "turnserver.conf");
    await writeFile(path, config.text, { mode: 0o600 });
    const check = async () => {
      const current = child;
      if (!current || closed || probing) return;
      probing = true;
      let ok = false;
      try {
        const pid = await readFile(config.pidfile, "utf8");
        ok =
          Number(pid.trim()) === current.pid &&
          (await listening(config.probeIp, config.udpPort, Boolean(relay)));
      } catch {
        /* The child writes its pidfile after binding. */
      } finally {
        if (child === current)
          ready = !closed && current.exitCode === null && ok;
        probing = false;
      }
    };
    const start = () => {
      if (closed) return;
      // The kernel releases this lock if the child dies. A second worker with
      // the same state and listener cannot serve the grant in a second process.
      child = Bun.spawn(
        [
          "setpriv",
          "--pdeathsig",
          "TERM",
          "--",
          "flock",
          "--nonblock",
          "--no-fork",
          join(state, "turn-" + config.udpPort + ".lock"),
          binary,
          "-c",
          path,
        ],
        {
          env: {
            PATH: env.PATH ?? "/usr/bin:/bin",
            P2PARTY_TURN_GRANTS_DIR: permits?.directory,
          },
          stdout: "ignore",
          stderr: "ignore",
          stdin: "ignore",
        },
      );
      void child.exited.then(() => {
        ready = false;
        child = undefined;
        if (!closed) retry = setTimeout(start, 2000);
      });
      void check();
    };
    start();
    timer = setInterval(() => void check(), 1000);
    const prune =
      permits &&
      setInterval(() => {
        void permits
          .prune()
          .catch(() =>
            console.error("p2party: could not prune expired relay grants"),
          );
      }, 60_000);
    return {
      permits,
      ready: () => ready,
      async close() {
        closed = true;
        ready = false;
        clearTimeout(retry);
        clearInterval(timer);
        clearInterval(prune);
        const current = child;
        if (current) {
          current.kill("SIGTERM");
          const kill = setTimeout(() => current.kill("SIGKILL"), 3000);
          try {
            await current.exited;
          } finally {
            clearTimeout(kill);
          }
        }
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    closed = true;
    clearInterval(timer);
    clearTimeout(retry);
    child?.kill();
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
