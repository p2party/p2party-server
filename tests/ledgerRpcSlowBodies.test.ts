/**
 * SEC-SRV-4, as the audit's p4-rpc-slots probe ran it: slow request bodies
 * over real TCP to the signaling listener, which hands /rpc to the ledger
 * handler with the requester's admission key. The ledger store is a stand-in
 * that answers the head; no database is involved.
 */
import net from "node:net";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { ledgerRpc } from "../src/ledger/rpc";
import { P2PartyWS } from "../src/wsServer";
import { freePort } from "./db/signalingWorker";

import type { LedgerStore } from "../src/ledger/store";

const port = freePort();
let server: P2PartyWS | undefined;
const trusted = process.env.TRUST_LOCAL_PROXY;

beforeAll(() => {
  // As Caddy does: the listener trusts X-Real-IP from loopback.
  process.env.TRUST_LOCAL_PROXY = "true";
  server = new P2PartyWS(
    port,
    { open: () => {}, message: () => {}, close: () => {} },
    `127.0.0.1:${port}`,
    ledgerRpc({
      config: { rpcChainId: 0x50325054, corsOrigins: ["*"], chainId: "0x01" },
      head: async () => ({ chainId: "0x01", height: "0x3" }),
    } as unknown as LedgerStore),
  );
});
afterAll(() => {
  (server as { stop?: () => void } | undefined)?.stop?.();
  if (trusted === undefined) delete process.env.TRUST_LOCAL_PROXY;
  else process.env.TRUST_LOCAL_PROXY = trusted;
});

/** A POST that announces 60000 bytes and sends one. */
const slowBody = (ip: string): net.Socket => {
  const socket = net.connect(port, "127.0.0.1", () => {
    socket.write(
      `POST /rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 60000\r\nX-Real-IP: ${ip}\r\n\r\n[`,
    );
  });
  socket.on("error", () => {});
  return socket;
};

const chainId = (ip: string) =>
  fetch(`http://127.0.0.1:${port}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": ip },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId" }),
  });

test("ten slow bodies from one source leave eth_chainId and /rpc/health answering another", async () => {
  expect((await chainId("203.0.113.9")).status).toBe(200);
  const pool: net.Socket[] = [];
  // Keep ten open, replacing each one the server answers or drops.
  const refill = () => {
    for (let i = pool.length - 1; i >= 0; i--)
      if (pool[i]!.destroyed) pool.splice(i, 1);
    while (pool.length < 10) {
      const socket = slowBody("198.51.100.66");
      socket.on("data", () => socket.destroy());
      pool.push(socket);
    }
  };
  refill();
  const timer = setInterval(refill, 250);
  try {
    await Bun.sleep(500);
    for (let round = 0; round < 4; round++) {
      const rpc = await chainId("203.0.113.9");
      expect(rpc.status).toBe(200);
      expect(((await rpc.json()) as { result: string }).result).toBe(
        "0x50325054",
      );
      const health = await fetch(`http://127.0.0.1:${port}/rpc/health`, {
        headers: { "x-real-ip": "203.0.113.10" },
      });
      expect(health.status).toBe(200);
      await Bun.sleep(1000);
    }
    // The slow source itself is held to its own body slots.
    expect((await chainId("198.51.100.66")).status).toBe(429);
  } finally {
    clearInterval(timer);
    for (const socket of pool) socket.destroy();
  }
}, 30_000);
