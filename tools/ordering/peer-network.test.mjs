import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { nodeSigner } from "../../clients/evm/src/node.ts";
import {
  receiveOwner,
  signTransfer,
  transferIds,
} from "../../clients/evm/src/wire.ts";
import { createLocalNetwork } from "./local-network.mjs";
import { collectExecution } from "./execution.mjs";
import { newChallenge, readFreshTip, verifyFreshTip } from "./fresh-tip.mjs";
import {
  verifyCertifiedTransfer,
  verifyCertifiedTransfers,
} from "./certified-transfer.ts";
import {
  openOfflineInvoices,
  prepareOfflineFunding,
} from "./offline-invoice.mjs";

test(
  "live transfers survive a restart, receive stake-backed receipts and fund a second payment",
  { timeout: 120000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "p2party-peer-"));
    const bin = resolve(process.env.P2PARTY_NATIVE_BIN);
    const peer = resolve(process.env.P2PARTY_PEER_BUNDLE);
    const chainId = "0x" + randomBytes(32).toString("hex");
    const spender = nodeSigner(generateKeyPairSync("ml-dsa-65").privateKey);
    const nonces = Array.from({ length: 3 }, () => randomBytes(32));
    const recipients = nonces.map((n) => receiveOwner(spender, n));
    const unit = {
      ...recipients[0],
      id: "0x" + randomBytes(64).toString("hex"),
      weight: "0x8",
    };
    const { genesis, network, epoch, ops, owners, bonds, manifest, ports } =
      await createLocalNetwork(dir, bin, chainId, [unit], {
        epoch: 1,
        activeThroughRound: 10,
        exitDelayRounds: 6,
      });
    const merchant = nodeSigner(generateKeyPairSync("ml-dsa-65").privateKey);
    const bookPath = join(dir, "counter.sqlite");
    let book = openOfflineInvoices(bookPath);
    t.after(() => book.close());
    const invoice = book.issue(epoch.committee, merchant, unit.weight);
    const otherInvoice = book.issue(epoch.committee, spender, unit.weight);
    const funding = prepareOfflineFunding(epoch.committee, invoice);
    assert.throws(
      () =>
        prepareOfflineFunding(epoch.committee, {
          ...invoice,
          chainId: "other",
        }),
      /pinned/,
    );
    assert.equal(funding.weight, unit.weight);
    const first = await signTransfer(
      {
        chainId,
        input: { ...unit, createdHeight: "0x0", spentHeight: null },
        recipient: funding.recipient,
        expiryHeight: 0n,
      },
      spender,
      nonces[0],
    );
    const firstId = transferIds(first, chainId).id;
    const conflict = await signTransfer(
      {
        chainId,
        input: { ...unit, createdHeight: "0x0", spentHeight: null },
        recipient: recipients[2],
        expiryHeight: 0n,
      },
      spender,
      nonces[0],
    );
    const conflictId = transferIds(conflict, chainId).id;
    const children = new Map(),
      logs = [];
    t.after(async () => {
      await Promise.all([...children.keys()].map(stop));
      rmSync(dir, { recursive: true, force: true });
    });
    function start(i, create, roundLimit = 6) {
      const keyFile = join(dir, i + ".pem");
      if (create)
        writeFileSync(
          keyFile,
          ops[i].privateKey.export({ format: "pem", type: "pkcs8" }),
          { mode: 0o600, flag: "wx" },
        );
      const path = join(dir, i + ".json");
      writeFileSync(
        path,
        JSON.stringify({
          manifest,
          registryId: epoch.registryId,
          chainId: chainId,
          genesis,
          nativeBin: bin,
          journal: join(dir, i + ".sqlite"),
          ports,
          roundLimit,
          keyFile,
          create,
        }),
        { mode: 0o600 },
      );
      const child = spawn(process.execPath, [peer, path], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      child.stderr.on("data", (b) => {
        logs.push(b.toString().slice(0, 1200));
      });
      children.set(i, child);
    }
    async function stop(i) {
      const child = children.get(i);
      if (!child) return;
      if (child.exitCode === null && child.signalCode === null) {
        const ended = once(child, "exit");
        child.kill("SIGKILL");
        await ended;
      }
      children.delete(i);
    }
    async function get(i, route, body, signal = AbortSignal.timeout(1500)) {
      const r = await fetch("http://127.0.0.1:" + ports[i] + route, {
        method: body ? "POST" : "GET",
        body: body ? JSON.stringify(body) : undefined,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        signal,
      });
      if (!r.ok) throw Error("Peer returned " + r.status);
      return r.json();
    }
    async function rpc(i, method, ...params) {
      const response = await get(
        i,
        "/rpc",
        { jsonrpc: "2.0", id: 1, method, params },
        AbortSignal.timeout(7000),
      );
      assert.equal(response.id, 1);
      assert.equal(response.jsonrpc, "2.0");
      if (response.error)
        throw Object.assign(new Error(response.error.message), {
          code: response.error.code,
        });
      return response.result;
    }
    async function until(fn, waitingFor = "peer progress") {
      const end = Date.now() + 17000;
      let latestError;
      while (Date.now() < end) {
        for (const c of children.values())
          if (c.exitCode !== null) throw Error(logs.join("\n"));
        try {
          if (await fn()) return;
        } catch (err) {
          latestError = err;
        }
        await sleep(80);
      }
      throw Error(
        "Timed out waiting for " + waitingFor + ": " + logs.join("\n"),
        { cause: latestError },
      );
    }
    const read = async (i, nonce, signal) => {
      const tip = await get(i, "/fresh-tip", { nonce }, signal);
      return {
        tip,
        attestation: await get(
          i,
          "/execution/" + tip.checkpoint.anchorId,
          null,
          signal,
        ),
      };
    };
    start(0, true);
    await until(async () => (await get(0, "/status")).ready);
    assert.equal(await rpc(0, "demos_chainId"), chainId);
    assert.equal(await rpc(0, "demos_getGenesisHash"), network.genesisHash);
    assert.deepEqual(await rpc(0, "demos_getTransferStatus", firstId), {
      moveId: firstId,
      status: "unknown",
    });
    assert.equal(await rpc(0, "demos_getCertifiedTransfer", firstId), null);
    const queued = { moveId: firstId, status: "queued" };
    assert.deepEqual(await rpc(0, "demos_submitTransfer", first), queued);
    assert.deepEqual(await rpc(0, "demos_submitTransfer", first), queued);
    await assert.rejects(rpc(0, "demos_submitTransfer", conflict), {
      code: -32010,
    });
    // No other process has seen this payment. Only the local journal can restore it.
    await stop(0);
    start(0, false);
    await until(async () => (await get(0, "/status")).ready);
    assert.deepEqual(await rpc(0, "demos_getTransferStatus", firstId), queued);
    assert.deepEqual((await get(0, "/mempool")).ids, [firstId]);
    start(1, true);
    await until(
      async () =>
        (await get(0, "/status")).ready && (await get(1, "/status")).ready,
    );
    await until(
      async () =>
        (await rpc(1, "demos_getTransferStatus", firstId)).status === "queued",
      "gossip of the first transfer",
    );
    assert.equal(await rpc(1, "demos_getCertifiedTransfer", firstId), null);
    assert.equal((await get(0, "/inventory")).length, 0);
    await assert.rejects(
      readFreshTip(epoch.committee, read),
      /quorum|timed out/,
    );
    // Isolated validators can independently admit different spends of a unit.
    // Peer 2 already signed an empty round-one proposal. The round-two leader
    // (peer 0) will order the first payment before peer 2's conflicting wire.
    await Promise.all([stop(0), stop(1)]);
    start(2, true);
    await until(async () => (await get(2, "/status")).ready);
    assert.deepEqual(await rpc(2, "demos_submitTransfer", conflict), {
      moveId: conflictId,
      status: "queued",
    });
    const began = performance.now();
    start(0, false);
    start(1, false);
    await until(async () =>
      (await Promise.all([0, 1, 2].map((i) => get(i, "/status")))).every(
        (s) => s.anchors.length >= 2,
      ),
    );
    const reached = performance.now();
    const live = await readFreshTip(epoch.committee, read);
    assert.equal(live.pin.round, 4);
    assert.equal(live.pin.checkpoint.height, "0x5");
    const expected = await epoch.replay([first]);
    for (const [k, val] of Object.entries(expected))
      assert.equal(live.pin.checkpoint[k], val);
    assert.equal(live.certificate.votes.length, 3);
    assert.equal(await rpc(2, "demos_getCertifiedTransfer", conflictId), null);
    assert.deepEqual(await rpc(2, "demos_getTransferStatus", conflictId), {
      moveId: conflictId,
      status: "unknown",
    });
    const firstProof = await rpc(0, "demos_getCertifiedTransfer", firstId);
    const received = verifyCertifiedTransfer(
      epoch.committee,
      firstId,
      firstProof,
    );
    assert.equal(received.inputId, unit.id);
    assert.equal(received.index, "0x4");
    assert.deepEqual(received.checkpoint, live.pin.checkpoint);
    const requested = [conflictId, firstId];
    const batch = await rpc(0, "demos_getCertifiedTransfers", requested);
    assert.deepEqual(
      verifyCertifiedTransfers(epoch.committee, requested, batch),
      [null, received],
    );
    assert.throws(() =>
      verifyCertifiedTransfers(epoch.committee, [firstId, conflictId], batch),
    );
    assert.throws(() =>
      verifyCertifiedTransfers(epoch.committee, requested, {
        ...batch,
        receipts: [null, { ...batch.receipts[1], inclusion: [] }],
      }),
    );
    const unsigned = { ...batch.certificate, votes: [] };
    assert.throws(() =>
      verifyCertifiedTransfers(epoch.committee, requested, {
        ...batch,
        certificate: unsigned,
      }),
    );
    await assert.rejects(
      rpc(0, "demos_getCertifiedTransfers", [firstId, firstId]),
      { code: -32602 },
    );
    assert.deepEqual(await rpc(0, "demos_submitTransfers", [first]), [
      { moveId: firstId, status: "finalized" },
    ]);
    assert.deepEqual(await rpc(0, "demos_submitTransfer", first), {
      moveId: firstId,
      status: "finalized",
    });
    await assert.rejects(rpc(1, "demos_submitTransfer", conflict), {
      code: -32010,
    });
    assert.equal(await rpc(1, "demos_getCertifiedTransfer", conflictId), null);
    // This source still advertises its genuinely certified inventory, but its
    // certificate storage is unavailable. A cold node must keep making progress
    // through the other independent sources while requests to this one time out.
    const slowInventory = await get(0, "/inventory");
    await stop(0);
    let delayedReads = 0;
    const delayed = createHttpServer((req, res) => {
      if (req.url === "/inventory") res.end(JSON.stringify(slowInventory));
      else if (req.url.startsWith("/certificate/")) delayedReads++;
      else {
        res.writeHead(503);
        res.end();
      }
    });
    async function stopDelayed() {
      if (!delayed.listening) return;
      const ended = once(delayed, "close");
      delayed.close();
      delayed.closeAllConnections();
      await ended;
    }
    t.after(stopDelayed);
    delayed.listen(ports[0], "127.0.0.1");
    await once(delayed, "listening");
    start(3, true);
    await until(async () =>
      (await get(3, "/status")).anchors.includes(live.pin.checkpoint.anchorId),
    );
    const caught = performance.now();
    assert.ok(delayedReads >= 1);
    await stopDelayed();
    start(0, false);
    await until(async () => (await get(0, "/status")).ready);
    const anchor = live.pin.checkpoint.anchorId;
    const values = await Promise.all(
      ops.map((_, i) => get(i, "/execution/" + anchor)),
    );
    assert.deepEqual(
      collectExecution(epoch.committee, values).checkpoint,
      live.pin.checkpoint,
    );
    const saved = await readFreshTip(epoch.committee, read, live.pin);
    assert.deepEqual(saved.pin, live.pin);
    const nonce = newChallenge();
    const replies = await Promise.all(
      ops.map((_, i) => get(i, "/fresh-tip", { nonce })),
    );
    assert.throws(
      () =>
        verifyFreshTip(
          epoch.committee,
          newChallenge(),
          replies,
          live.certificate,
          live.pin,
        ),
      /Inconsistent/,
    );
    assert.throws(
      () =>
        verifyFreshTip(
          epoch.committee,
          nonce,
          replies.slice(0, 2),
          live.certificate,
          live.pin,
        ),
      /quorum/,
    );
    assert.throws(
      () =>
        verifyFreshTip(epoch.committee, nonce, replies, live.certificate, {
          ...live.pin,
          round: 6,
        }),
      /conflicts/,
    );
    // A restarted node can serve the stored historical receipt below quorum.
    // A peer that never collected the certificate cannot claim finality on its own.
    await Promise.all([stop(2), stop(3)]);
    assert.deepEqual(
      await rpc(0, "demos_getCertifiedTransfer", firstId),
      firstProof,
    );
    assert.deepEqual(await rpc(1, "demos_getTransferStatus", firstId), {
      moveId: firstId,
      status: "awaiting-certificate",
    });
    await assert.rejects(rpc(1, "demos_getCertifiedTransfer", firstId), {
      code: -32005,
    });
    await assert.rejects(
      readFreshTip(epoch.committee, read, saved.pin),
      /quorum|timed out/,
    );
    await Promise.all([stop(0), stop(1)]);
    const handoff = { funding: firstProof, opening: funding.opening };
    const mismatchedTill = openOfflineInvoices(
      join(dir, "amount-check.sqlite"),
    );
    try {
      const tooLarge = mismatchedTill.issue(epoch.committee, merchant, "0x10");
      assert.throws(
        () => mismatchedTill.accept(epoch.committee, tooLarge.id, handoff),
        /differs from the invoice/,
      );
    } finally {
      mismatchedTill.close();
    }
    assert.throws(
      () => book.accept(epoch.committee, otherInvoice.id, handoff),
      /differs from the invoice/,
    );
    assert.throws(
      () =>
        book.accept(epoch.committee, invoice.id, {
          ...handoff,
          opening: "0x" + "00".repeat(32),
        }),
      /differs from the invoice/,
    );
    const incomplete = structuredClone(handoff);
    incomplete.funding.certificate.votes.splice(1);
    assert.throws(
      () => book.accept(epoch.committee, invoice.id, incomplete),
      /quorum/i,
    );
    assert.throws(
      () =>
        book.accept(
          { ...epoch.committee, bondedOutputs: [received.outputId] },
          invoice.id,
          handoff,
        ),
      /differs from the invoice/,
    );
    assert.throws(
      () =>
        book.accept(
          { ...epoch.committee, genesisHash: "other" },
          invoice.id,
          handoff,
        ),
      /pinned/,
    );
    assert.throws(() => book.payment(invoice.id), /no accepted funding/);
    assert.equal(
      book.accept(epoch.committee, invoice.id, handoff).status,
      "accepted",
    );
    book.close();
    book = openOfflineInvoices(bookPath);
    assert.equal(
      book.accept(epoch.committee, invoice.id, handoff).status,
      "already-accepted",
    );
    const { input, nonce: opening } = book.payment(invoice.id);
    assert.equal(input.id, received.outputId);
    const redeem = {
      chainId,
      input,
      recipient: recipients[2],
      expiryHeight: 0n,
    };
    await assert.rejects(signTransfer(redeem, spender, opening), /Signing key/);
    const second = await signTransfer(redeem, merchant, opening);
    const secondId = transferIds(second, chainId).id;
    start(0, false);
    start(1, false);
    await until(
      async () =>
        (await get(0, "/status")).ready && (await get(1, "/status")).ready,
    );
    assert.deepEqual(await rpc(1, "demos_submitTransfer", second), {
      moveId: secondId,
      status: "queued",
    });
    await until(
      async () =>
        (await rpc(0, "demos_getTransferStatus", secondId)).status === "queued",
      "gossip of the recipient's spend",
    );
    assert.equal(await rpc(0, "demos_getCertifiedTransfer", secondId), null);
    await Promise.all([stop(0), stop(1)]);
    const available = [0, 1, 2];
    for (const i of available) start(i, false, 12);
    await until(async () => {
      const tip = await readFreshTip(epoch.committee, read, saved.pin);
      return tip.pin.round === 10 && tip.pin.checkpoint.height === "0x6";
    }, "quorum execution of the recipient's spend");
    const secondTip = await readFreshTip(epoch.committee, read, saved.pin);
    const secondProof = await rpc(2, "demos_getCertifiedTransfer", secondId);
    const spent = verifyCertifiedTransfer(
      epoch.committee,
      secondId,
      secondProof,
    );
    assert.equal(spent.inputId, received.outputId);
    assert.equal(spent.index, "0x5");
    assert.deepEqual(spent.checkpoint, secondTip.pin.checkpoint);
    const expectedSpent = await epoch.replay([first, second]);
    for (const [key, val] of Object.entries(expectedSpent))
      assert.equal(spent.checkpoint[key], val);
    assert.deepEqual(await rpc(2, "demos_submitTransfer", second), {
      moveId: secondId,
      status: "finalized",
    });
    assert.deepEqual(await rpc(2, "demos_getTransferStatus", conflictId), {
      moveId: conflictId,
      status: "unknown",
    });
    // Round sixteen's scheduled leader (3) stays offline. The other three
    // can certify a later leader and close the epoch.
    await Promise.all(available.map(stop));
    for (const i of available) start(i, false, 20);
    await until(async () =>
      (await Promise.all(available.map((i) => get(i, "/status")))).every(
        (s) => s.epochClosed,
      ),
    );
    const statuses = await Promise.all(available.map((i) => get(i, "/status")));
    const close = statuses[0].closingAnchor;
    assert.ok(close && statuses.every((s) => s.closingAnchor === close));
    const closingCert = collectExecution(
      epoch.committee,
      await Promise.all(available.map((i) => get(i, "/execution/" + close))),
    );
    const terminal = await get(0, "/certificate/" + close);
    assert.equal(terminal.proposal.header.round, 18);
    await assert.rejects(
      readFreshTip(epoch.committee, read, saved.pin),
      /quorum|timed out/,
    );
    const holder = owners[0];
    const exit = await signTransfer(
      {
        chainId,
        input: {
          ...receiveOwner(holder.key, holder.reclaimNonce),
          id: transferIds(bonds[0].wire, chainId).outputId,
          weight: holder.unit.weight,
          createdHeight: "0x1",
          spentHeight: null,
        },
        recipient: receiveOwner(holder.key, randomBytes(32)),
        expiryHeight: 0n,
      },
      holder.key,
      holder.reclaimNonce,
    );
    const settled = await epoch.settle(
      terminal.proposal.header,
      closingCert,
      [first, second],
      [exit],
    );
    assert.equal(settled.roots.height, "0x7");
    await stop(0);
    start(0, false, 20);
    await until(async () => (await get(0, "/status")).epochClosed);
    assert.deepEqual(
      (await get(0, "/execution/" + close)).checkpoint,
      closingCert.checkpoint,
    );
    await assert.rejects(get(0, "/fresh-tip", { nonce: newChallenge() }));
    t.diagnostic(
      "Loopback only, four processes, two committed anchors after quorum restart " +
        Math.round(reached - began) +
        " ms, cold retrieval incl. restart setup " +
        Math.round(caught - reached) +
        " ms",
    );
  },
);
