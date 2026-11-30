import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { nodeSigner } from "../../clients/evm/src/node.ts";
import { receiveOwner, transferIds } from "../../clients/evm/src/wire.ts";
import {
  PAYOUT_BYTE_BUDGET,
  signPayout,
} from "../../clients/evm/src/payout.ts";
import { createLocalNetwork } from "./local-network.mjs";
import { signedWireId, Validator } from "./dag.mjs";
import { buildStakeEpoch } from "./stake-epoch.ts";
import { TransferPool } from "./transfer-pool.mjs";

test("the signed stake policy binds payout witnesses, every reserved recipient and bonded inputs", async (t) => {
  const bin = process.env.P2PARTY_NATIVE_BIN;
  const dir = mkdtempSync(join(tmpdir(), "p2party-payout-epoch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = nodeSigner(generateKeyPairSync("ml-dsa-65").privateKey);
  const chainId = "0x" + randomBytes(32).toString("hex");
  const opening = () => randomBytes(32);
  const entries = Array.from({ length: 3 }, () => {
    const nonce = opening();
    return {
      nonce,
      unit: {
        id: "0x" + randomBytes(64).toString("hex"),
        ...receiveOwner(key, nonce),
        weight: "0x800",
      },
    };
  });
  const net = await createLocalNetwork(
    dir,
    bin,
    chainId,
    entries.map((e) => e.unit),
    {
      epoch: 1,
      activeThroughRound: 8,
      exitDelayRounds: 2,
      payoutWireBytes: PAYOUT_BYTE_BUDGET,
    },
  );
  const { payoutWireBytes, ...stripped } = net.manifest;
  await assert.rejects(
    buildStakeEpoch(net.source, bin, stripped),
    /stake authorization/,
  );
  const policy = { ...net.network, payoutHeight: "0x1", payoutWireBytes };
  function outputs() {
    return Array.from({ length: 1100 }, (_, i) => ({
      ...receiveOwner(key, opening()),
      weight: i === 0 ? 949n : 1n,
    }));
  }
  const a = outputs(),
    b = outputs();
  b[b.length - 1] = a.at(-1);
  const sign = (entry, list) =>
    signPayout(
      policy,
      { ...entry.unit, createdHeight: "0x0", spentHeight: null },
      list,
      5n,
      100n,
      key,
      entry.nonce,
    );
  const wire = await sign(entries[0], a),
    conflict = await sign(entries[1], b);
  const clean = await sign(entries[2], outputs());
  const altered = wire.slice(0, -2) + (wire.endsWith("00") ? "01" : "00");
  assert.notEqual(
    signedWireId(chainId, altered, payoutWireBytes),
    signedWireId(chainId, wire, payoutWireBytes),
  );
  const validator = new Validator(
    net.epoch.committee,
    net.ops[0].privateKey,
    join(dir, "votes.sqlite"),
    { create: true },
  );
  t.after(() => validator.close());
  const proposal = validator.propose(1, [], [wire]);
  assert.throws(
    () => validator.acknowledge({ ...proposal, wires: [altered] }),
    /commitment mismatch/,
  );
  assert.throws(
    () => validator.propose(2, [], Array(7).fill(wire)),
    /byte budget/,
  );
  const { key: bondKey, unit, reclaimNonce } = net.owners[0];
  const locked = await signPayout(
    policy,
    {
      id: transferIds(net.bonds[0].wire, chainId).outputId,
      ...receiveOwner(bondKey, reclaimNonce),
      weight: unit.weight,
      createdHeight: "0x1",
      spentHeight: null,
    },
    [{ ...receiveOwner(key, opening()), weight: BigInt(unit.weight) }],
    5n,
    100n,
    bondKey,
    reclaimNonce,
  );
  const initial = await net.epoch.snapshot([]);
  assert.equal(await initial.canAccept(locked), false);
  assert.equal(await initial.canAccept(altered), false);
  assert.deepEqual(await net.epoch.replay([locked]), initial.roots);
  const open = () =>
    new TransferPool(join(dir, "pending.sqlite"), chainId, {
      head: () => null,
      snapshot: () => net.epoch.snapshot([]),
      accepting: () => true,
      payoutWireBytes,
    });
  const pool = open();
  try {
    await pool.submit(wire);
  } finally {
    pool.close();
  }
  const recovered = open();
  try {
    await assert.rejects(recovered.submit(conflict), (e) => e.code === -32010);
    await recovered.submit(clean);
    recovered.forgetOrdered([wire]);
    await recovered.submit(conflict);
  } finally {
    recovered.close();
  }
  const one = await net.epoch.snapshot([wire]);
  assert.equal(one.stillEligible(conflict), false);
  assert.equal(one.stillEligible(clean), true);
  assert.deepEqual(
    await net.epoch.replay([altered, wire, conflict]),
    one.roots,
  );
});
