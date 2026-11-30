import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { tmpdir } from "node:os";
import { createLocalNetwork } from "./local-network.mjs";
import { verifyCertifiedTransfer } from "./certified-transfer.ts";
import { nodeSigner } from "../../clients/evm/src/node.ts";
import {
  receiveOwner,
  signTransfer,
  transferIds,
} from "../../clients/evm/src/wire.ts";

const [sizeList = "1,8,16", repeatCount = "5"] = process.argv.slice(2);
const sizes = sizeList.split(",").map(Number);
const repeats = Number(repeatCount);
if (
  sizes.some((size) => !Number.isInteger(size) || size < 1 || size > 16) ||
  !Number.isInteger(repeats) ||
  repeats < 1 ||
  repeats > 100
)
  throw Error("Use burst sizes 1–16 and a repeat count 1–100");
if (!process.env.P2PARTY_NATIVE_BIN || !process.env.P2PARTY_PEER_BUNDLE)
  throw Error("Set P2PARTY_NATIVE_BIN and P2PARTY_PEER_BUNDLE");
const nativeBin = resolve(process.env.P2PARTY_NATIVE_BIN);
const peerBundle = resolve(process.env.P2PARTY_PEER_BUNDLE);
const tick = 70;
const requestTimeout = 6000;
const hexRandom = (n) => "0x" + randomBytes(n).toString("hex");
async function run(size, trial) {
  const dir = mkdtempSync(join(tmpdir(), "p2party-burst-"));
  const children = [];
  const key = nodeSigner(generateKeyPairSync("ml-dsa-65").privateKey);
  const receiver = nodeSigner(generateKeyPairSync("ml-dsa-65").privateKey);
  const chainId = hexRandom(32);
  const txns = [];
  try {
    for (let j = 0; j < size; j++) {
      const nonce = randomBytes(32);
      const unit = {
        ...receiveOwner(key, nonce),
        id: hexRandom(64),
        weight: "0x1",
      };
      const to = receiveOwner(receiver, randomBytes(32));
      const wire = await signTransfer(
        {
          chainId,
          input: { ...unit, createdHeight: "0x0", spentHeight: null },
          recipient: to,
          expiryHeight: 0n,
        },
        key,
        nonce,
      );
      txns.push({ unit, wire, ...transferIds(wire, chainId) });
    }
    const net = await createLocalNetwork(
      dir,
      nativeBin,
      chainId,
      txns.map((t) => t.unit),
      { epoch: 1, activeThroughRound: 28, exitDelayRounds: 2 },
    );
    for (const [i, keyPair] of net.ops.entries()) {
      const keyFile = join(dir, i + ".pem");
      writeFileSync(
        keyFile,
        keyPair.privateKey.export({ format: "pem", type: "pkcs8" }),
        { mode: 0o600 },
      );
      const cfgFile = join(dir, i + ".json");
      writeFileSync(
        cfgFile,
        JSON.stringify({
          ...net.network,
          manifest: net.manifest,
          registryId: net.epoch.registryId,
          genesis: net.genesis,
          nativeBin,
          ports: net.ports,
          journal: join(dir, i + ".sqlite"),
          keyFile,
          roundIntervalMs: tick,
          roundLimit: 32,
          create: true,
        }),
        { mode: 0o600 },
      );
      const child = spawn(process.execPath, [peerBundle, cfgFile], {
        stdio: ["ignore", "ignore", "inherit"],
      });
      children.push(child);
    }
    const endpoint = (i, route) => "http://127.0.0.1:" + net.ports[i] + route;
    const readiness = performance.now() + 15000;
    while (true) {
      if (children.some((c) => c.exitCode !== null))
        throw Error("child exited before readiness");
      const ready = await Promise.all(
        net.ports.map(async (_, i) => {
          try {
            return (
              await (
                await fetch(endpoint(i, "/status"), {
                  signal: AbortSignal.timeout(1000),
                })
              ).json()
            ).ready;
          } catch {
            return false;
          }
        }),
      );
      if (ready.every(Boolean)) break;
      if (performance.now() > readiness) throw Error("peer startup timeout");
      await sleep(15);
    }
    async function rpc(i, method, arg) {
      const response = await fetch(endpoint(i, "/rpc"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method, params: [arg], id: 1 }),
        signal: AbortSignal.timeout(requestTimeout),
      });
      if (!response.ok) throw Error("HTTP " + response.status);
      const reply = await response.json();
      if (reply.error)
        throw Object.assign(Error(reply.error.message), {
          code: reply.error.code,
        });
      return reply.result;
    }
    const started = performance.now();
    await Promise.all(
      net.ports.map(async (_, i) => {
        for (let j = i; j < size; j += net.ports.length) {
          const tx = txns[j];
          tx.sent = performance.now();
          const ack = await rpc(i, "demos_submitTransfer", tx.wire);
          assert.equal(ack.moveId, tx.id);
          tx.ack = performance.now();
        }
      }),
    );
    // Single wallet endpoint; receive and verify every certificate and inclusion.
    const remaining = new Set(txns);
    const deadline = performance.now() + 55000;
    const anchors = new Set();
    while (remaining.size) {
      if (children.some((c) => c.exitCode !== null))
        throw Error("child exited while processing submitted payments");
      for (const tx of remaining) {
        let proof;
        try {
          proof = await rpc(0, "demos_getCertifiedTransfer", tx.id);
        } catch (err) {
          if (err.code === -32005) continue;
          throw err;
        }
        if (!proof) continue;
        const verified = verifyCertifiedTransfer(
          net.epoch.committee,
          tx.id,
          proof,
        );
        assert.equal(verified.inputId, tx.unit.id);
        assert.equal(verified.outputId, tx.outputId);
        tx.done = performance.now();
        anchors.add(verified.checkpoint.anchorId);
        remaining.delete(tx);
      }
      if (!remaining.size) break;
      if (performance.now() > deadline)
        throw Error("incomplete receipt count: " + remaining.size);
      await sleep(20);
    }
    const elapsed = Math.max(...txns.map((t) => t.done)) - started;
    const result = {
      size,
      trial,
      suite: "ML-DSA-65",
      wireBytes: (txns[0].wire.length - 2) / 2,
      roundIntervalMs: tick,
      peerCount: 4,
      certified: size,
      distinctAnchors: anchors.size,
      elapsedMs: elapsed,
      finalizedPerSecond: (size * 1000) / elapsed,
      receiptMs: txns.map((t) => t.done - t.sent),
      ackMs: txns.map((t) => t.ack - t.sent),
    };
    console.log(JSON.stringify(result));
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const stopped = once(child, "exit");
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 4000);
        try {
          await stopped;
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    rmSync(dir, { recursive: true, force: true });
  }
}
for (let trial = 1; trial <= repeats; trial++)
  for (const size of sizes) await run(size, trial);
