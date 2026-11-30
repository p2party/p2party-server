// Disposable state for the native transfer-width experiment. Never opened by the server.
import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import {
  authorizationStatement,
  moveId,
  ownerCommitment,
} from "../src/ledger/v2/commitments";
import type { VerifierPool } from "../src/ledger/v2/verifierPool";

const sha512 = (b: Buffer) => createHash("sha512").update(b).digest();
const context = Buffer.from("p2party/ledger/v2/move");
const expiry = 60000n;
type Output = {
  amount: bigint;
  keys: { privateKey: KeyObject; publicKey: KeyObject };
  publicKey: Buffer;
  nonceHash: Buffer;
  commitment: Buffer;
};
type Coin = Output & { id: Buffer };

export async function exerciseTransferTrees(
  verifier: VerifierPool,
  recipients: 1024 | 4096,
) {
  const chain = randomBytes(32);
  const treasury = generateKeyPairSync("ml-dsa-65");
  const unspent = new Map<string, Coin>();
  const usedCommitments = new Set<string>();
  const policy = {
    chain_id: chain.toString("hex"),
    spend_suites: 1,
    receive_suites: 1,
    consensus_suites: 0,
    kinds: 1,
    amount_rule: 0,
    max_expiry_ms: "86400000",
  };
  function output(amount: bigint, keys = treasury): Output {
    const nonceHash = sha512(randomBytes(32));
    const publicKey = keys.publicKey.export({ format: "raw-public" });
    return {
      amount,
      keys,
      publicKey,
      nonceHash,
      commitment: ownerCommitment(chain, 1, nonceHash, sha512(publicKey)),
    };
  }
  let moves = 0,
    wireBytes = 0;
  async function transfer(inputs: Coin[], outputs: Output[]) {
    assert(
      inputs.length >= 1 &&
        inputs.length <= 8 &&
        outputs.length >= 1 &&
        outputs.length <= 16,
    );
    const header = Buffer.alloc(56);
    header.set([0x50, 0x4c, 2, 1]);
    header.set(chain, 4);
    header.writeBigUInt64BE(expiry, 36);
    header.set([inputs.length, outputs.length], 52);
    const body = Buffer.concat([
      header,
      ...inputs.flatMap((i) => [i.id, Buffer.of(1), i.nonceHash, i.publicKey]),
      ...outputs.map((o) => {
        const encoded = Buffer.alloc(74);
        encoded.set([1, 1]);
        encoded.set(o.commitment, 2);
        encoded.writeBigUInt64BE(o.amount, 66);
        return encoded;
      }),
    ]);
    const id = moveId(body);
    const signatures = inputs.map((i) =>
      sign(
        null,
        authorizationStatement(chain, 1, i.commitment, i.id, id, expiry),
        { key: i.keys.privateKey, context },
      ),
    );
    const wire = Buffer.concat([body, ...signatures]);
    const auths = inputs.map((i) => {
      const stored = unspent.get(i.id.toString("hex"));
      assert(stored, "Input must be available in this history");
      return {
        kind: 1,
        id: stored.id.toString("hex"),
        amount: stored.amount.toString(),
        suite: 1,
        commitment: stored.commitment.toString("hex"),
        public_key: "",
        consensus_suite: 0,
        consensus_public_key: "",
      };
    });
    const result = await verifier.checkMove({
      wire,
      auths,
      policy,
      now_ms: "1000",
    });
    if (result.status !== "accepted")
      throw Error("Native transfer rejected, code " + result.code);
    assert.equal(result.moveId, id.toString("hex"));
    assert.equal(result.outputIds.length, outputs.length);
    const next = outputs.map((o, index) => ({
      ...o,
      id: Buffer.from(result.outputIds[index]!, "hex"),
    }));
    const names = next.map((o) => o.commitment.toString("hex"));
    assert.equal(new Set(names).size, names.length);
    assert(names.every((name) => !usedCommitments.has(name)));
    for (const i of inputs) assert(unspent.delete(i.id.toString("hex")));
    for (const o of next) {
      unspent.set(o.id.toString("hex"), o);
      usedCommitments.add(o.commitment.toString("hex"));
    }
    moves++;
    wireBytes += wire.length;
    return next;
  }
  const start = { ...output(BigInt(recipients)), id: randomBytes(64) };
  unspent.set(start.id.toString("hex"), start);
  usedCommitments.add(start.commitment.toString("hex"));
  let layer: Coin[] = [start];
  const firstFanOut = recipients / (16 * 16);
  for (const [level, fanOut] of [firstFanOut, 16, 16].entries()) {
    const next: Coin[] = [];
    for (const input of layer) {
      const children = Array.from({ length: fanOut }, () =>
        output(
          input.amount / BigInt(fanOut),
          level === 2 ? generateKeyPairSync("ml-dsa-65") : treasury,
        ),
      );
      next.push(...(await transfer([input], children)));
    }
    layer = next;
  }
  assert.equal(moves, 1 + firstFanOut + firstFanOut * 16);
  assert.equal(unspent.size, recipients);
  assert(layer.every((o) => o.amount === 1n));
  assert.equal(
    new Set(layer.map((o) => o.publicKey.toString("hex"))).size,
    recipients,
  );
  const payout = { levels: 3, moves, wireBytes, recipientKeys: layer.length };
  moves = 0;
  wireBytes = 0;
  let levels = 0;
  while (layer.length > 1) {
    const next: Coin[] = [];
    for (let i = 0; i < layer.length; i += 8) {
      const group = layer.slice(i, i + 8);
      const amount = group.reduce((total, o) => total + o.amount, 0n);
      next.push(...(await transfer(group, [output(amount)])));
    }
    layer = next;
    levels++;
  }
  assert.equal(unspent.size, 1);
  assert.equal(layer[0]!.amount, BigInt(recipients));
  assert.equal(moves, recipients === 1024 ? 147 : 585);
  return {
    payout,
    consolidation: {
      levels,
      moves,
      wireBytes,
      finalUnits: layer[0]!.amount.toString(),
    },
  };
}
