import { timedAsync, startProfile, finishProfile } from "./profile.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { tmpdir } from "node:os";
import { MAX_SUBMISSION_BATCH } from "./transfer-pool.mjs";
import { createLocalNetwork } from "./local-network.mjs";
import {
  MAX_CERTIFIED_TRANSFERS,
  verifyCertifiedTransfer,
  verifyCertifiedTransfers,
} from "./certified-transfer.ts";
import {
  PAYOUT_BYTE_BUDGET,
  payoutCapacity,
  payoutOutputId,
  signPayout,
} from "../../clients/evm/src/payout.ts";
import {
  ledgerTransferIds,
  receiveOwnerV2,
} from "../../clients/evm/src/upgrade.ts";
import { readCheckpointUnit, verifyWalletUnit } from "./wallet-proof.ts";
import { readFreshTip } from "./fresh-tip.mjs";
import { nodeSigner } from "../../clients/evm/src/node.ts";
import { receiveOwner, signTransfer } from "../../clients/evm/src/wire.ts";

const [
  sizeList = "1,8,16",
  repeatCount = "5",
  outputsArg = "1",
  onlineArg = "4",
  receiptBatchArg = "1",
  submissionBatchArg = "1",
  offeredRateArg = "0",
] = process.argv.slice(2);
const sizes = sizeList.split(",").map(Number);
const repeats = Number(repeatCount);
const receiptBatch = Number(receiptBatchArg);
const submissionBatch = Number(submissionBatchArg);
const offeredRate = Number(offeredRateArg);
if (
  !Number.isSafeInteger(offeredRate) ||
  offeredRate < 0 ||
  offeredRate > 100000
)
  throw Error("Invalid offered payments per second");
if (
  !Number.isInteger(submissionBatch) ||
  submissionBatch < 1 ||
  submissionBatch > MAX_SUBMISSION_BATCH
)
  throw Error("Invalid submission batch size");
if (
  !Number.isInteger(receiptBatch) ||
  receiptBatch < 1 ||
  receiptBatch > MAX_CERTIFIED_TRANSFERS
)
  throw Error("Invalid receipt batch size");
const recipients = Number(outputsArg),
  online = Number(onlineArg);
if (
  !Number.isInteger(recipients) ||
  recipients < 1 ||
  recipients > payoutCapacity(1, PAYOUT_BYTE_BUDGET) ||
  ![3, 4].includes(online)
)
  throw Error("Invalid recipient count or online committee size");
if (
  sizes.some((size) => !Number.isInteger(size) || size < 1 || size > 2048) ||
  !Number.isInteger(repeats) ||
  repeats < 1 ||
  repeats > 100
)
  throw Error("Use a workload of 1–2048 payments and a repeat count of 1–100");
if (!process.env.P2PARTY_NATIVE_BIN || !process.env.P2PARTY_PEER_BUNDLE)
  throw Error("Set P2PARTY_NATIVE_BIN and P2PARTY_PEER_BUNDLE");
const nativeBin = resolve(process.env.P2PARTY_NATIVE_BIN);
const peerBundle = resolve(process.env.P2PARTY_PEER_BUNDLE);
const tick = 70;
const profiling = process.env.P2PARTY_ORDERING_PROFILE === "1";
async function profileCommand(child, command) {
  const reply = once(child, "message", { signal: AbortSignal.timeout(5000) });
  child.send(command);
  const [result] = await reply;
  if (command === "profile-start" && result !== "profile-started")
    throw Error("Validator did not start profiling");
  if (command === "profile-stop" && !result?.stages)
    throw Error("Validator did not return its profile");
  return result;
}
const requestTimeout = recipients > 1 ? 30000 : 6000;
const hexRandom = (n) => "0x" + randomBytes(n).toString("hex");
async function run(size, trial) {
  // Allow the larger workload to finish admission before the local epoch closes.
  const activeThroughRound = size > 256 ? 120 : 28;
  const dir = mkdtempSync(join(tmpdir(), "p2party-burst-"));
  const children = [];
  const setupStart = performance.now();
  const key = nodeSigner(generateKeyPairSync("ml-dsa-65").privateKey);
  const receiver = nodeSigner(generateKeyPairSync("ml-dsa-65").privateKey);
  const chainId = hexRandom(32);
  const txns = [];
  try {
    for (let j = 0; j < size; j++) {
      const nonce = randomBytes(32);
      const funded = 2 ** Math.ceil(Math.log2(recipients));
      const unit = {
        ...receiveOwner(key, nonce),
        id: hexRandom(64),
        weight: "0x" + funded.toString(16),
      };
      txns.push({ unit, nonce, funded });
    }
    const fundedAt = performance.now();
    const net = await createLocalNetwork(
      dir,
      nativeBin,
      chainId,
      txns.map((t) => t.unit),
      {
        epoch: 1,
        activeThroughRound,
        exitDelayRounds: 2,
        ...((recipients > 1 || size > 16) && {
          payoutWireBytes: PAYOUT_BYTE_BUDGET,
        }),
      },
    );
    const configuredAt = performance.now();
    for (const tx of txns) {
      const input = { ...tx.unit, createdHeight: "0x0", spentHeight: null };
      if (recipients === 1) {
        tx.wire = await signTransfer(
          {
            chainId,
            input,
            recipient: receiveOwner(receiver, randomBytes(32)),
            expiryHeight: 0n,
          },
          key,
          tx.nonce,
        );
      } else {
        const outputs = Array.from({ length: recipients }, (_, i) => ({
          ...receiveOwnerV2(
            chainId,
            nodeSigner(generateKeyPairSync("ml-dsa-65").privateKey),
            randomBytes(32),
          ),
          weight: BigInt(i === 0 ? tx.funded - recipients + 1 : 1),
        }));
        tx.last = outputs.at(-1);
        tx.wire = await signPayout(
          {
            ...net.network,
            payoutHeight: "0x1",
            payoutWireBytes: PAYOUT_BYTE_BUDGET,
          },
          input,
          outputs,
          5n,
          5000n,
          key,
          tx.nonce,
        );
      }
      Object.assign(tx, ledgerTransferIds(tx.wire, chainId));
    }
    const signedAt = performance.now();
    for (const [i, keyPair] of net.ops.slice(0, online).entries()) {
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
          roundLimit:
            recipients > 1 && size <= 256 ? 16 : activeThroughRound + 4,
          create: true,
        }),
        { mode: 0o600 },
      );
      const child = spawn(process.execPath, [peerBundle, cfgFile], {
        stdio: profiling
          ? ["ignore", "ignore", "inherit", "ipc"]
          : ["ignore", "ignore", "inherit"],
      });
      children.push(child);
    }
    const endpoint = (i, route) => "http://127.0.0.1:" + net.ports[i] + route;
    const readiness = performance.now() + 15000;
    while (true) {
      if (children.some((c) => c.exitCode !== null))
        throw Error("child exited before readiness");
      const ready = await Promise.all(
        net.ports.slice(0, online).map(async (_, i) => {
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
    const setupMs = {
      keysAndInputs: fundedAt - setupStart,
      genesisAndCommittee: configuredAt - fundedAt,
      walletSigningAndIds: signedAt - configuredAt,
      startValidators: performance.now() - signedAt,
    };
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
    if (profiling) {
      await Promise.all(
        children.map((child) => profileCommand(child, "profile-start")),
      );
      startProfile();
    }
    const started = performance.now();
    txns.forEach((tx, i) => {
      tx.offered = started + (offeredRate ? (i * 1000) / offeredRate : 0);
    });
    let allQueuedMs, submissionError;
    const submissions = Promise.all(
      net.ports.slice(0, online).map(async (_, i) => {
        const assigned = txns.filter((_, j) => j % online === i);
        for (let j = 0; j < assigned.length; j += submissionBatch) {
          const group = assigned.slice(j, j + submissionBatch);
          const availableIn = group.at(-1).offered - performance.now();
          if (availableIn > 0) await sleep(availableIn);
          const sent = performance.now();
          group.forEach((tx) => {
            tx.sent = sent;
          });
          let acks;
          for (let attempt = 0; !acks; attempt++) {
            try {
              acks = await timedAsync("client.submitRoundTrip", async () =>
                submissionBatch === 1
                  ? [await rpc(i, "demos_submitTransfer", group[0].wire)]
                  : rpc(
                      i,
                      "demos_submitTransfers",
                      group.map((tx) => tx.wire),
                    ),
              );
            } catch (error) {
              if (error.code !== -32005 || attempt >= 40) throw error;
              await sleep(25);
            }
          }
          assert.equal(acks.length, group.length);
          for (const [index, tx] of group.entries()) {
            assert.equal(acks[index].moveId, tx.id);
            tx.ack = performance.now();
          }
        }
      }),
    ).then(
      () => {
        allQueuedMs = performance.now() - started;
      },
      (error) => {
        submissionError = error;
      },
    );
    if (!offeredRate) await submissions;
    let walletVerifyMs = 0;
    // Single wallet endpoint; receive and verify every certificate and inclusion.
    const remaining = new Set(txns);
    const deadline = performance.now() + 55000;
    const anchors = new Set();
    while (remaining.size) {
      if (submissionError) throw submissionError;
      if (children.some((c) => c.exitCode !== null))
        throw Error("child exited while processing submitted payments");
      const waiting = [...remaining].filter((tx) => tx.ack !== undefined);
      for (let first = 0; first < waiting.length; first += receiptBatch) {
        const group = waiting.slice(first, first + receiptBatch);
        const ids = group.map((tx) => tx.id);
        const single = receiptBatch === 1;
        let proof;
        try {
          proof = await timedAsync("client.receiptRoundTrip", () =>
            single
              ? rpc(0, "demos_getCertifiedTransfer", ids[0])
              : rpc(0, "demos_getCertifiedTransfers", ids),
          );
        } catch (err) {
          if (err.code === -32005) continue;
          throw err;
        }
        if (!proof) continue;
        const verifyStart = performance.now();
        const accepted = single
          ? [verifyCertifiedTransfer(net.epoch.committee, ids[0], proof)]
          : verifyCertifiedTransfers(net.epoch.committee, ids, proof);
        walletVerifyMs += performance.now() - verifyStart;
        for (const [i, verified] of accepted.entries()) {
          if (verified === null) continue;
          const tx = group[i];
          assert.equal(verified.inputId, tx.unit.id);
          assert.equal(verified.outputId, tx.outputId);
          tx.done = performance.now();
          tx.proof = single
            ? proof
            : { certificate: proof.certificate, ...proof.receipts[i] };
          anchors.add(verified.checkpoint.anchorId);
          remaining.delete(tx);
        }
      }
      if (!remaining.size) break;
      if (performance.now() > deadline)
        throw Error("incomplete receipt count: " + remaining.size);
      await timedAsync("client.pollWait", () => sleep(20));
    }
    await submissions;
    if (submissionError) throw submissionError;
    const elapsed = Math.max(...txns.map((t) => t.done)) - started;
    const unitProofMs = [];
    let freshCheckpointMs;
    if (recipients > 1) {
      const start = performance.now();
      let fresh;
      while (!fresh) {
        try {
          fresh = await readFreshTip(
            net.epoch.committee,
            async (i, nonce, signal) => {
              const tipResponse = await fetch(endpoint(i, "/fresh-tip"), {
                method: "POST",
                body: JSON.stringify({ nonce }),
                signal,
              });
              if (!tipResponse.ok) throw Error("Peer has no current tip");
              const tip = await tipResponse.json();
              const response = await fetch(
                endpoint(i, "/execution/" + tip.checkpoint.anchorId),
                { signal },
              );
              if (!response.ok) throw Error("Peer has no execution vote");
              return { tip, attestation: await response.json() };
            },
          );
          if (
            txns.some(
              (tx) =>
                BigInt(tx.proof.certificate.checkpoint.height) >
                BigInt(fresh.pin.checkpoint.height),
            )
          )
            fresh = undefined;
        } catch (error) {
          if (performance.now() - start > 30000) throw error;
        }
        if (!fresh) {
          if (performance.now() - start > 30000)
            throw Error("Timed out waiting for a fresh payout checkpoint");
          await sleep(30);
        }
      }
      freshCheckpointMs = performance.now() - start;
      for (const tx of txns) {
        const { certificate } = fresh,
          cp = fresh.pin.checkpoint;
        const id = payoutOutputId(tx.id, recipients - 1);
        const start = performance.now();
        const expected = {
          id,
          suite: tx.last.suite,
          commitment: tx.last.commitment,
          weight: "0x1",
        };
        const { proof } = await readCheckpointUnit(
          net.source,
          net.epoch.committee,
          fresh.pin,
          certificate,
          expected,
          async (index, anchor, unit, signal) => {
            const response = await fetch(
              endpoint(index, "/unit/" + anchor + "/" + unit),
              { signal },
            );
            if (!response.ok) throw Error("Peer cannot serve this unit");
            return response.json();
          },
        );
        unitProofMs.push(performance.now() - start);
        assert.throws(() =>
          verifyWalletUnit(
            net.source,
            net.epoch.committee,
            cp,
            certificate,
            expected,
            { ...proof, outputIndex: 0 },
          ),
        );
        const changed =
          tx.wire.slice(0, -2) + (tx.wire.endsWith("00") ? "01" : "00");
        assert.throws(() =>
          verifyCertifiedTransfer(net.epoch.committee, tx.id, {
            ...tx.proof,
            receipt: { ...tx.proof.receipt, wire: changed },
          }),
        );
      }
    }
    const profile = profiling
      ? {
          client: finishProfile(),
          validators: await Promise.all(
            children.map((child) => profileCommand(child, "profile-stop")),
          ),
        }
      : undefined;
    const result = {
      ...(profile && { profile, setupMs }),
      size,
      trial,
      suite: "ML-DSA-65",
      wireBytes: (txns[0].wire.length - 2) / 2,
      roundIntervalMs: tick,
      activeThroughRound,
      peerCount: 4,
      onlinePeers: online,
      receiptBatch,
      submissionBatch,
      offeredRate,
      recipientsPerTransaction: recipients,
      recipientCredits: size * recipients,
      creditsPerSecond: (size * recipients * 1000) / elapsed,
      unitProofMs,
      freshCheckpointMs,
      certified: size,
      distinctAnchors: anchors.size,
      elapsedMs: elapsed,
      allQueuedMs,
      walletVerifyMs,
      firstReceiptMs: Math.min(...txns.map((t) => t.done)) - started,
      finalizedPerSecond: (size * 1000) / elapsed,
      receiptMs: txns.map((t) => t.done - t.sent),
      verifiedAtMs: txns.map((t) => t.done - started),
      ...(offeredRate && {
        offeredToVerifiedMs: txns.map((t) => t.done - t.offered),
      }),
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
