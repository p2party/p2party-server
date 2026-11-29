/**
 * Child process for serverStop.test.ts; not a test file.
 *
 * It runs the real server with a socket table of 4 and holds sockets in each
 * state the stop path meets: open and idle, open with unsent bytes, closed
 * with unsent bytes (lingering on its seat), and evicted with unsent bytes
 * (lingering in the process's share). It then stops the server, prints what
 * admission still counts, and returns without calling process.exit: the
 * parent measures how long the process takes to exit on its own.
 */
import net from "node:net";
import { mock } from "bun:test";

import type { P2PartyWSClient } from "../../src/wsServer";
import type { AdmissionLease } from "../../src/utils/admission";

const src = new URL("../../src/", import.meta.url).pathname;

// The server-side socket of every connection, in order, as it opens.
const serverSockets: P2PartyWSClient[] = [];
const { default: handleConnection } = (await import(
  `${src}utils/handleConnection.ts`
)) as { default: (ws: P2PartyWSClient) => void };
mock.module(`${src}utils/handleConnection.ts`, () => ({
  default: (ws: P2PartyWSClient) => {
    serverSockets.push(ws);
    handleConnection(ws);
  },
}));

const { P2PartyWS } = await import(`${src}wsServer.ts`);
const { admission } = await import(`${src}utils/admission.ts`);
const { mayLinger, sendBounded } = await import(`${src}utils/socketSend.ts`);

// Every lease, and how often each was released with effect.
const releases = new Map<AdmissionLease, number>();
const reserve = admission.reserve.bind(admission);
admission.reserve = (...args: Parameters<typeof reserve>) => {
  const lease = reserve(...args);
  if (lease) {
    releases.set(lease, 0);
    const release = lease.release;
    lease.release = () => {
      releases.set(lease, releases.get(lease)! + 1);
      release();
    };
  }
  return lease;
};

const server = new P2PartyWS(
  0,
  { open: () => {}, message: () => {}, close: () => {} },
  "127.0.0.1",
);
const port = server.port;

/** A raw WebSocket client from `ip`; `paused` stops reading after the upgrade. */
const connect = (ip: string, paused: boolean) =>
  new Promise<net.Socket>((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => {
      sock.write(
        `GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${Buffer.from(
          crypto.getRandomValues(new Uint8Array(16)),
        ).toString(
          "base64",
        )}\r\nSec-WebSocket-Version: 13\r\nX-Real-IP: ${ip}\r\n\r\n`,
      );
    });
    let head = "";
    const onData = (chunk: Buffer) => {
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      if (!head.startsWith("HTTP/1.1 101")) {
        reject(new Error(head.split("\r\n")[0]));
        return;
      }
      if (paused) {
        sock.off("data", onData);
        sock.pause();
      }
      resolve(sock);
    };
    sock.on("data", onData);
    sock.on("error", () => {});
  });

/** Queue unsent bytes on the server side of `ws` until Bun holds some. */
const backlog = async (ws: P2PartyWSClient) => {
  const frame = "x".repeat(64 * 1024);
  // Loopback socket buffers are autotuned on Linux. A short-lived queue can
  // drain into the peer's kernel even after its application stops reading.
  for (let i = 0; i < 512; i++) {
    if (!sendBounded(ws, frame))
      throw new Error("Socket closed before the shutdown probe");
    if (mayLinger(ws)) {
      await Bun.sleep(60);
      if (mayLinger(ws) && ws.getBufferedAmount() > 0) return;
    }
  }
  throw new Error("Paused client still drained 32 MiB of test data");
};

const clients: net.Socket[] = [];
const observed: Record<string, unknown> = {};
const counts = () => {
  const internals = admission as unknown as {
    connections: number;
    unauthenticated: number;
    lingering: number;
  };
  return {
    byteHolders: admission.byteHolders,
    connections: internals.connections,
    unauthenticated: internals.unauthenticated,
    lingering: internals.lingering,
  };
};

// 1: open, with unsent bytes; the oldest pending socket, evicted below.
clients.push(await connect("10.1.0.1", true));
await Bun.sleep(50);
await backlog(serverSockets[0]!);
// 2: open and idle.
clients.push(await connect("10.2.0.1", false));
// 3: open, with unsent bytes, kept open.
clients.push(await connect("10.3.0.1", true));
await Bun.sleep(50);
await backlog(serverSockets[2]!);
// 4: closed with unsent bytes: lingers on its seat.
clients.push(await connect("10.4.0.1", true));
await Bun.sleep(50);
await backlog(serverSockets[3]!);
serverSockets[3]!.close(1000, "closed with bytes");
await Bun.sleep(100);
// 5: the table is full; this one evicts socket 1, which lingers in the share.
clients.push(await connect("10.5.0.1", false));
await Bun.sleep(100);
observed.states = {
  evictedLingering: serverSockets[0]!.readyState !== 1,
  openIdle: serverSockets[1]!.readyState === 1,
  openWithBytes:
    serverSockets[2]!.readyState === 1 && mayLinger(serverSockets[2]!),
  closedLingering: serverSockets[3]!.readyState !== 1,
  newcomerOpen: serverSockets[4]!.readyState === 1,
};
observed.before = counts();

server.stop();
await Bun.sleep(500);
observed.after = counts();
observed.releasedTwice = [...releases.values()].filter((n) => n > 1).length;
observed.neverReleased = [...releases.values()].filter((n) => n === 0).length;
// Whether the server closed each connection: a resumed client then reads to
// the end of the stream.
observed.connectionsEnded = await Promise.all(
  clients.map(
    (sock) =>
      new Promise<boolean>((resolve) => {
        if (sock.destroyed) {
          resolve(true);
          return;
        }
        const timer = setTimeout(() => {
          resolve(false);
        }, 2000);
        sock.on("close", () => {
          clearTimeout(timer);
          resolve(true);
        });
        sock.on("data", () => {});
        sock.resume();
      }),
  ),
);
for (const sock of clients) sock.destroy();
console.log(JSON.stringify(observed));
