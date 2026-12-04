import { fixtureGenesisEnv } from "../fixtures/ledgerGenesis.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { transferIds, type Hex } from "../../clients/evm/src/wire.ts";
import { ledgerConfig } from "../../src/ledger/config.ts";
import { attestExecution, collectExecution } from "./execution.mjs";
import { localCommittee } from "./test-support.mjs";
import { createOrderedLedger } from "./native-replay.ts";
import { verifyClaim, verifyWalletUnit } from "./wallet-proof.ts";
import { verifyCertifiedTransfer } from "./certified-transfer.ts";

test("three local validators replay native conflicts and certify independently verifiable wallet proofs", async (t) => {
  const env = process.env.P2PARTY_NATIVE_BIN;
  assert.ok(
    env,
    "Set P2PARTY_NATIVE_BIN to the built libdemos ledger directory",
  );
  const bin = resolve(env);
  const f = JSON.parse(
    execFileSync(join(bin, "demos-ledger-fixture"), { encoding: "utf8" }),
  );
  const dir = mkdtempSync(join(tmpdir(), "p2party-replay-genesis-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const genesis = join(dir, "genesis.json");
  const g = {
    id: f.inputId,
    suite: 1,
    weight: "0x8",
    commitment: f.commitment,
  };
  const ceiling = {
    id: f.ceilingId,
    suite: 1,
    weight: "0x8000000000000000",
    commitment: f.ceilingCommitment,
  };
  writeFileSync(
    genesis,
    JSON.stringify({
      version: 1,
      chainId: f.chainId,
      rpcChainId: 123,
      spendSuites: [1, 2],
      receiveSuites: [1, 2],
      units: [g, ceiling],
    }),
  );
  const config = ledgerConfig({
    LEDGER_ENABLED: "true",
    LEDGER_CHAIN_ID: f.chainId,
    ...fixtureGenesisEnv(genesis),
    LEDGER_GENESIS_FILE: genesis,
    LEDGER_VERIFIER: join(bin, "demos-ledger-verify"),
  })!;
  const network = {
    chainId: config.chainId,
    genesisHash: "0x" + config.genesisHash,
  };
  const { committee, validators, close, round } = localCommittee(network);
  t.after(close);
  assert.throws(
    () =>
      createOrderedLedger(
        config,
        { ...committee, genesisHash: "0x" + "ff".repeat(32) },
        bin,
      ),
    /genesis/,
  );
  // Each validator starts from its own pinned genesis.
  const ledgers = validators.map(() =>
    createOrderedLedger(config, committee, bin),
  );
  const invalidSig =
    f.first.slice(0, -2) + (f.first.endsWith("aa") ? "bb" : "aa");
  const initial = await ledgers[0]!.snapshot([]);
  await Promise.all([
    initial.preverify(f.first),
    initial.preverify(invalidSig),
  ]);
  assert.equal(await initial.canAccept(invalidSig), false);
  assert.equal(await initial.canAccept(f.first), true);
  assert.equal(await initial.canAccept(f.second), false);
  assert.equal(initial.hasReceipt(transferIds(f.first, f.chainId).id), false);
  const advanced = await ledgers[0]!.snapshot([f.ceilingFirst]);
  assert.equal(advanced.stillEligible(f.first), false);
  assert.equal(await advanced.canAccept(f.first), false);
  // Source opening, expiry and owner uniqueness are meaningful only after
  // ordering. Exact duplicates can also arrive through different DAG vertices.
  const proposed = [invalidSig, f.first, f.alternate, f.reuse, f.second];
  round(1, {
    wires: (i: number) => (i === 0 ? proposed : i === 1 ? [f.first] : []),
  });
  round(2);
  round(3, { wires: (i: number) => (i === 0 ? [f.ceilingFirst] : []) });
  round(4);
  const anchor = validators[0]!.anchorIds[0];
  assert.ok(anchor);
  const ordered = validators[0]!.orderedWires(anchor);
  assert.deepEqual(ordered, proposed);
  const signed = await Promise.all(
    validators
      .slice(0, 3)
      .map((v, i) => attestExecution(v, anchor, ledgers[i]!.replay)),
  );
  const cert = collectExecution(committee, signed);
  const snapshot = await ledgers[3]!.snapshot(ordered);
  assert.equal(await snapshot.canAccept(f.alternate), false);
  const pin = {
    ...network,
    committeeId: committee.committeeId,
    anchorId: anchor,
    ...snapshot.roots,
  };
  assert.deepEqual(cert.checkpoint, pin);
  assert.equal(pin.height, "0x2");
  const two = [f.first, f.second];
  assert.deepEqual(
    await ledgers[0]!.replay([...two, f.first, f.alternate, f.reuse]),
    snapshot.roots,
  );
  assert.deepEqual(
    await ledgers[0]!.replay([f.second, f.first, f.second]),
    await ledgers[0]!.replay([f.first]),
  );
  // The first wire expires at height 1. Consuming a different unit at height 1
  // leaves it expired even though its input still exists and is unspent.
  assert.deepEqual(
    await ledgers[0]!.replay([f.ceilingFirst, f.first]),
    await ledgers[0]!.replay([f.ceilingFirst]),
  );
  const receiptRoot = execFileSync(join(bin, "demos-ledger-log"), ["root"], {
    input: two.map((w) => transferIds(w, f.chainId).id + "\n").join(""),
    encoding: "utf8",
  }).trim();
  assert.equal(pin.logRoot, receiptRoot);
  const first = transferIds(f.first, f.chainId),
    last = transferIds(f.second, f.chainId);
  // Reusing a prefix must produce every byte a new verifier gets from genesis.
  const reader = createOrderedLedger(config, committee, bin);
  const prefixWires = [invalidSig, f.first, f.alternate];
  const prefix = await reader.snapshot(prefixWires);
  const earlierProof = prefix.prove(first.outputId);
  const extension = [...prefixWires, f.first, f.reuse, f.second];
  const extended = await reader.snapshot(extension);
  const cold = await createOrderedLedger(config, committee, bin).snapshot(
    extension,
  );
  const overlapping = createOrderedLedger(config, committee, bin);
  const firstView = overlapping.snapshot(prefixWires);
  const nextView = overlapping.snapshot(extension);
  assert.equal(overlapping.snapshot(extension), nextView);
  const alternateView = overlapping.snapshot([f.alternate]);
  const [firstDone, nextDone, alternateDone] = await Promise.all([
    firstView,
    nextView,
    alternateView,
  ]);
  assert.deepEqual(
    firstDone.roots,
    (await createOrderedLedger(config, committee, bin).snapshot(prefixWires))
      .roots,
  );
  assert.deepEqual(nextDone.roots, cold.roots);
  assert.deepEqual(nextDone.prove(last.outputId), cold.prove(last.outputId));
  assert.deepEqual(
    alternateDone.roots,
    (await createOrderedLedger(config, committee, bin).snapshot([f.alternate]))
      .roots,
  );
  assert.deepEqual(extended.roots, cold.roots);
  assert.deepEqual(extended.acceptedWires(), cold.acceptedWires());
  assert.deepEqual(extended.receipt(last.id), cold.receipt(last.id));
  assert.deepEqual(extended.prove(last.outputId), cold.prove(last.outputId));
  assert.equal(extended.unspent(first.outputId), null);
  assert.ok(prefix.unspent(first.outputId));
  assert.deepEqual(prefix.prove(first.outputId), earlierProof);
  assert.equal(await prefix.canAccept(f.second), true);
  for (const fork of [
    [f.ceilingFirst, f.first],
    [f.second, f.first, f.second],
    [],
  ]) {
    assert.deepEqual(
      await reader.replay(fork),
      await createOrderedLedger(config, committee, bin).replay(fork),
    );
  }
  assert.equal(
    await (await reader.snapshot([], () => false)).canAccept(f.first),
    false,
  );
  assert.equal(await (await reader.snapshot([])).canAccept(f.first), true);
  const inclusion = snapshot.receipt(first.id);
  assert.ok(inclusion);
  const paid = { ...inclusion, certificate: cert };
  assert.deepEqual(verifyCertifiedTransfer(committee, first.id, paid), {
    ...first,
    index: "0x0",
    checkpoint: pin,
  });
  assert.equal(snapshot.receipt(transferIds(f.alternate, f.chainId).id), null);
  assert.throws(() => verifyCertifiedTransfer(committee, last.id, paid));
  assert.throws(() =>
    verifyCertifiedTransfer(committee, first.id, {
      ...paid,
      receipt: { ...paid.receipt, wire: f.second },
    }),
  );
  assert.throws(() =>
    verifyCertifiedTransfer(committee, first.id, {
      ...paid,
      receipt: { ...paid.receipt, outputId: last.outputId },
    }),
  );
  assert.throws(() =>
    verifyCertifiedTransfer(committee, first.id, {
      ...paid,
      receipt: { ...paid.receipt, index: "0x1" },
    }),
  );
  assert.throws(() =>
    verifyCertifiedTransfer(committee, first.id, {
      ...paid,
      inclusion: [],
    }),
  );
  assert.throws(() =>
    verifyCertifiedTransfer(committee, first.id, {
      ...paid,
      certificate: { ...cert, votes: cert.votes.slice(0, 1) },
    }),
  );
  function recipient(wire: Hex) {
    const raw = Buffer.from(wire.slice(2), "hex");
    return {
      suite: raw[115]!,
      commitment: "0x" + raw.subarray(116, 180).toString("hex"),
    };
  }
  const output = { id: last.outputId, ...recipient(f.second) };
  const proof = snapshot.prove(output.id);
  assert.equal(proof.origin, "transfer");
  if (proof.origin !== "transfer") throw new Error("Missing derived witness");
  assert.deepEqual(
    verifyWalletUnit(config, committee, pin, cert, output, proof),
    {
      ...output,
      weight: g.weight,
      createdHeight: "0x2",
      spentHeight: null,
    },
  );
  const verify = (p: typeof proof) =>
    verifyWalletUnit(config, committee, pin, cert, output, p);
  assert.throws(() => verify({ ...proof, index: "0x0" }), /receipt/i);
  assert.throws(
    () => verify({ ...proof, inclusion: [...proof.inclusion, pin.stateRoot] }),
    /receipt/i,
  );
  assert.throws(() => verify({ ...proof, wire: f.first }));
  assert.throws(() => verify({ ...proof, move: proof.owner }), /state claim/i);
  assert.throws(
    () => verify({ ...proof, spent: proof.spent + "00" }),
    /state claim/i,
  );
  assert.throws(
    () =>
      verifyWalletUnit(
        config,
        committee,
        pin,
        cert,
        { ...output, commitment: f.commitment },
        proof,
      ),
    /requested/,
  );
  assert.throws(
    () =>
      verifyWalletUnit(
        config,
        committee,
        pin,
        cert,
        { ...output, suite: 2 },
        proof,
      ),
    /requested/,
  );
  assert.throws(
    () =>
      verifyWalletUnit(config, committee, pin, cert, g, snapshot.prove(g.id)),
    /state claim/i,
  );
  assert.throws(
    () =>
      verifyWalletUnit(
        config,
        committee,
        pin,
        cert,
        { id: first.outputId, ...recipient(f.first) },
        snapshot.prove(first.outputId),
      ),
    /state claim/i,
  );
  assert.deepEqual(
    verifyWalletUnit(
      config,
      committee,
      pin,
      cert,
      ceiling,
      snapshot.prove(ceiling.id),
    ),
    { ...ceiling, createdHeight: "0x0", spentHeight: null },
  );
  const genesisWitness = snapshot.prove(ceiling.id);
  assert.throws(
    () =>
      verifyWalletUnit(config, committee, pin, cert, output, genesisWitness),
    /absent.*genesis/i,
  );
  assert.throws(
    () =>
      verifyWalletUnit(
        { ...config, chainId: "0x" + "aa".repeat(32) },
        committee,
        pin,
        cert,
        output,
        proof,
      ),
    /genesis/,
  );
  for (const change of [
    { stateRoot: pin.logRoot },
    { logRoot: pin.stateRoot },
    { height: "0x0" },
    { anchorId: pin.stateRoot },
    { chainId: "0x" + "aa".repeat(32) },
  ])
    assert.throws(() =>
      verifyWalletUnit(
        config,
        committee,
        { ...pin, ...change },
        cert,
        output,
        proof,
      ),
    );
  const earlier = await ledgers[0]!.snapshot([f.first]);
  assert.throws(() =>
    verifyWalletUnit(
      config,
      committee,
      pin,
      cert,
      { id: first.outputId, ...recipient(f.first) },
      earlier.prove(first.outputId),
    ),
  );
  // A claimed hash accompanying altered allocations does not bind their
  // weights; recompute the canonical genesis before replay or wallet use.
  const edited = {
    ...config,
    units: config.units.map((u) =>
      u.id === ceiling.id ? { ...u, weight: "0x1" } : u,
    ),
  };
  assert.throws(() => createOrderedLedger(edited, committee, bin), /genesis/i);
  assert.throws(
    () =>
      verifyWalletUnit(edited, committee, pin, cert, ceiling, genesisWitness),
    /genesis/i,
  );
  const editedPolicy = { ...config, receiveMask: 1 };
  assert.throws(
    () => createOrderedLedger(editedPolicy, committee, bin),
    /genesis/i,
  );
  // Caller mutation after construction cannot change an active replay.
  const mutable = structuredClone(config);
  const independent = createOrderedLedger(mutable, committee, bin);
  mutable.units.length = 0;
  assert.deepEqual(await independent.replay(two), snapshot.roots);
  for (const bad of [
    null,
    {},
    { origin: "other" },
    { ...proof, address: output.commitment },
    { ...proof, origin: "genesis" },
  ])
    assert.throws(() =>
      verifyWalletUnit(config, committee, pin, cert, output, bad as never),
    );
  for (const bad of [
    { ...output, weight: "0x1" },
    { ...output, id: output.id.slice(2) },
    { ...output, suite: "1" },
    { ...output, commitment: null },
    { ...output, address: output.commitment },
  ])
    assert.throws(() =>
      verifyWalletUnit(config, committee, pin, cert, bad as never, proof),
    );
  assert.throws(() =>
    verifyClaim(pin.stateRoot, "move", last.id, 1 as never, proof.move),
  );
  // A helper that exits successfully with a data-dependent inconsistent
  // reply is also a local fault. The validators must withhold their vote.
  const helperDir = join(dir, "helpers");
  mkdirSync(helperDir);
  function reply(name: string, data: Buffer) {
    const exe = join(helperDir, name);
    writeFileSync(
      exe,
      '#!/bin/sh\n/bin/cat >/dev/null\nexec /bin/cat "$0.response"\n',
      { mode: 0o700 },
    );
    writeFileSync(exe + ".response", data);
    return exe;
  }
  const badReply = Buffer.alloc(193);
  badReply[128] = 1;
  const mismatched = createOrderedLedger(
    { ...config, verifier: reply("verifier", badReply) },
    committee,
    bin,
  );
  await assert.rejects(mismatched.replay([f.first]), /response disagrees/i);
  for (const raw of [
    Buffer.from(pin.stateRoot + "\n\n"),
    Buffer.from(pin.stateRoot.replace("0", "°") + "\n", "latin1"),
  ]) {
    reply("demos-ledger-state", raw);
    await assert.rejects(
      createOrderedLedger(config, committee, helperDir).replay([]),
    );
  }
  // The next anchor includes a third receipt, forming an uneven history tree.
  // The wallet advancing its pin must reject the older genuine certificate.
  round(5);
  round(6);
  const nextAnchor = validators[0]!.anchorIds[1]!;
  const nextSigned = await Promise.all(
    validators
      .slice(0, 3)
      .map((v, i) => attestExecution(v, nextAnchor, ledgers[i]!.replay)),
  );
  const nextCert = collectExecution(committee, nextSigned);
  const next = await ledgers[3]!.snapshot(
    validators[3]!.orderedWires(nextAnchor),
  );
  const nextPin = { ...pin, ...next.roots, anchorId: nextAnchor };
  assert.equal(nextPin.height, "0x3");
  const third = {
    id: transferIds(f.ceilingFirst, f.chainId).outputId,
    ...recipient(f.ceilingFirst),
  };
  for (const [unit, height] of [
    [output, "0x2"],
    [third, "0x3"],
  ] as const)
    assert.equal(
      verifyWalletUnit(
        config,
        committee,
        nextPin,
        nextCert,
        unit,
        next.prove(unit.id),
      ).createdHeight,
      height,
    );
  assert.throws(
    () => verifyWalletUnit(config, committee, nextPin, cert, output, proof),
    /unexpected executed state/i,
  );
  assert.throws(
    () => verifyWalletUnit(config, committee, nextPin, nextCert, output, proof),
    /receipt/i,
  );
  // A missing native verifier is a local fault. It can never count as a
  // deterministic invalid transaction and produce a signed empty checkpoint.
  const broken = createOrderedLedger(
    { ...config, verifier: join(dir, "missing") },
    committee,
    bin,
  );
  await assert.rejects(
    attestExecution(validators[3]!, anchor, broken.replay),
    /unavailable/,
  );
});
