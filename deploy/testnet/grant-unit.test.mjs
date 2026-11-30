import assert from "node:assert/strict";
import {
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  verify,
} from "node:crypto";
import test from "node:test";
import { grantTestUnit, readPaymentRequest } from "./grant-unit.mjs";
import {
  checkUpgradeInput,
  parseUpgrade,
  receiveOwner,
  receiveOwnerV2,
  signOwnershipClaim,
  testnet1Upgrade as network,
} from "../../clients/evm/dist/index.js";
import { nodeSigner } from "../../clients/evm/dist/node.js";

const hex = (value) => "0x" + value.toString("hex");
const genesisFile =
  "0x38d42d50a5a6d5ceb43fd6f63235e542716b1df5ccff59161c5fd7810aed17c6";
function request(recipient) {
  return {
    type: "p2party.payment-request",
    version: 2,
    chainId: network.chainId,
    genesis: genesisFile,
    weight: "0x1",
    recipient,
  };
}

test("grant accepts both generations of public requests and rejects ambiguous destinations", () => {
  const recipient = { suite: 2, commitment: hex(randomBytes(64)) };
  const valid = request(recipient);
  assert.deepEqual(readPaymentRequest(JSON.stringify(valid)), recipient);
  assert.deepEqual(
    readPaymentRequest(JSON.stringify({ ...valid, version: 1 })),
    recipient,
  );
  for (const altered of [
    { ...valid, version: 3 },
    { ...valid, genesis: network.genesisHash },
    { ...valid, chainId: "0x00" },
    { ...valid, weight: "0x2" },
    { ...valid, nonce: "private" },
  ])
    assert.throws(() => readPaymentRequest(JSON.stringify(altered)));
  assert.throws(() =>
    readPaymentRequest(
      JSON.stringify(valid).replace('"version":2', '"version":1,"version":2'),
    ),
  );
});

for (const previousClaim of [false, true])
  test(`a single grant recovers after interruption, lost replies and later spending (previous claim: ${previousClaim})`, async () => {
    const { privateKey } = generateKeyPairSync("ml-dsa-65");
    const publicKey = createPublicKey(privateKey);
    const signer = nodeSigner(privateKey),
      nonce = randomBytes(32);
    const entry = {
      ...receiveOwner(signer, nonce),
      id: hex(randomBytes(64)),
      weight: "0x1",
      createdHeight: "0x0",
      spentHeight: null,
    };
    const recipient = receiveOwnerV2(network.chainId, signer, randomBytes(32));
    const units = new Map([[entry.id, structuredClone(entry)]]);
    const receipts = new Map();
    const errors = [];
    let rules = { ...network, activationHeight: "0x8" };
    let readsOfKey = 0;
    async function rpc(method, arg) {
      if (method === "demos_getProtocol") return rules;
      if (method === "demos_getHead")
        return { height: "0x" + (3 + receipts.size).toString(16) };
      if (method === "demos_getUnit")
        return structuredClone(units.get(arg) ?? null);
      if (method === "demos_getTransferByHeight") return receipts.get(arg);
      assert.equal(method, "demos_sendRawTransfer");
      const move = parseUpgrade(
        Buffer.from(arg.slice(2), "hex"),
        network.chainId,
      );
      const height = 4n + BigInt(receipts.size);
      const source = units.get(move.inputId);
      checkUpgradeInput(move, network, source, height);
      assert.ok(
        verify(
          null,
          move.message,
          { key: publicKey, context: move.context },
          move.signature,
        ),
      );
      if (errors[0] === "before-payment") {
        errors.shift();
        throw new Error("payment connection interrupted before commit");
      }
      const at = "0x" + height.toString(16);
      source.spentHeight = at;
      units.set(move.outputId, {
        ...move.destination,
        id: move.outputId,
        weight: "0x1",
        createdHeight: at,
        spentHeight: null,
      });
      receipts.set(at, {
        id: move.id,
        height: at,
        inputId: move.inputId,
        outputId: move.outputId,
        wire: arg,
      });
      if (errors.shift()) throw new Error("connection lost after commit");
      return move.id;
    }
    const args = {
      rpc,
      entry,
      recipient,
      loadKey() {
        readsOfKey++;
        return { signer, nonce };
      },
    };
    await assert.rejects(grantTestUnit(args), /pinned Ciclostile/);
    await assert.rejects(
      grantTestUnit({ ...args, historicalOnly: true }),
      /public payment request/,
    );
    assert.equal(readsOfKey, 0);
    assert.equal(receipts.size, 0);
    rules = network;
    if (previousClaim)
      await rpc(
        "demos_sendRawTransfer",
        await signOwnershipClaim(network, entry, 4n, signer, nonce),
      );
    errors.push("before-payment", "after-payment");
    await assert.rejects(grantTestUnit(args), /before commit/);
    assert.equal(receipts.size, Number(previousClaim));
    const paid = await grantTestUnit(args);
    assert.equal(paid.height, previousClaim ? "0x5" : "0x4");
    assert.equal(units.get(paid.outputId).commitment, recipient.commitment);
    units.get(paid.outputId).spentHeight = "0x6";
    assert.deepEqual(await grantTestUnit(args), paid);
    await assert.rejects(
      grantTestUnit({
        ...args,
        recipient: receiveOwnerV2(network.chainId, signer, randomBytes(32)),
      }),
      /different recipient/,
    );
    assert.equal(receipts.size, 1 + Number(previousClaim));
  });

test("an old grant remains recoverable by its public receipt without loading custody", async () => {
  const entry = {
    id: hex(randomBytes(64)),
    suite: 1,
    commitment: hex(randomBytes(64)),
    weight: "0x1",
    createdHeight: "0x0",
    spentHeight: "0x1",
  };
  const recipient = { suite: 2, commitment: hex(randomBytes(64)) },
    outputId = hex(randomBytes(64));
  const move = {
    id: hex(randomBytes(64)),
    wire: "0x01",
    inputId: entry.id,
    outputId,
    height: "0x1",
  };
  const rpc = async (method, arg) => {
    if (method === "demos_getTransferByHeight") return move;
    assert.equal(method, "demos_getUnit");
    return arg === entry.id
      ? entry
      : {
          ...recipient,
          id: outputId,
          weight: "0x1",
          createdHeight: "0x1",
          spentHeight: "0x2",
        };
  };
  const result = await grantTestUnit({
    rpc,
    entry,
    recipient,
    historicalOnly: true,
    loadKey: () => assert.fail("historical lookup opened custody"),
  });
  assert.deepEqual(result, { moveId: move.id, outputId, height: "0x1" });
});
