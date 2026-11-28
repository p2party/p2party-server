import assert from "node:assert/strict";
import { test } from "node:test";
import { RpcError } from "../../src/ledger/config.ts";
import { lengths, transferIds } from "../../clients/evm/src/wire.ts";
import { createPoolSync, createTransferRpc } from "./transfer-rpc.mjs";

const committee = {
  chainId: "0x" + "ab".repeat(32),
  genesisHash: "0x" + "01".repeat(32),
  committeeId: "0x" + "02".repeat(64),
};
// Admission tests exercise the real native signature verifier separately.
// These bytes have a real version-1 envelope and stable transfer IDs.
function candidate(number) {
  const { key, signature } = lengths(1);
  const raw = Buffer.alloc(244 + key + signature, number);
  raw.set([1, 1]);
  raw.set(Buffer.from(committee.chainId.slice(2), "hex"), 2);
  raw.set([1, 1], 114);
  const wire = "0x" + raw.toString("hex");
  return { wire, id: transferIds(wire, committee.chainId).id };
}
const request = (method, ...params) => ({
  jsonrpc: "2.0",
  id: 1,
  method,
  params,
});

test("admission and locally observed execution never stand in for a certified receipt", async () => {
  const { wire, id } = candidate(1);
  const pool = new Map();
  let proof = null,
    awaiting = false;
  const rpc = createTransferRpc({
    committee,
    pendingTransfer: (id) => pool.get(id),
    async submitTransfer(raw) {
      assert.equal(raw, wire);
      pool.set(id, raw);
      return { moveId: id, status: "queued" };
    },
    async certifiedTransfer(moveId) {
      assert.equal(moveId, id);
      if (awaiting)
        throw Object.assign(Error("Execution quorum unavailable"), {
          code: "QUORUM_UNAVAILABLE",
        });
      return proof;
    },
  });
  const send = request(
    "demos_submitTransfer",
    "0x" + wire.slice(2).toUpperCase(),
  );
  const status = request("demos_getTransferStatus", id);
  const receipt = request("demos_getCertifiedTransfer", id);
  assert.equal((await rpc(status)).result.status, "unknown");
  assert.equal((await rpc(receipt)).result, null);
  assert.deepEqual((await rpc(send)).result, { moveId: id, status: "queued" });
  assert.equal((await rpc(status)).result.status, "queued");
  pool.clear();
  awaiting = true;
  assert.equal((await rpc(status)).result.status, "awaiting-certificate");
  assert.equal((await rpc(send)).result.status, "awaiting-certificate");
  assert.equal((await rpc(receipt)).error.code, -32005);
  awaiting = false;
  proof = { certificate: {}, receipt: { id }, inclusion: [] };
  assert.deepEqual((await rpc(receipt)).result, proof);
  assert.equal((await rpc(send)).result.status, "finalized");
  assert.equal((await rpc(status)).result.status, "finalized");
  assert.equal(pool.size, 0);
});

test("RPC preserves batch IDs, pins and native admission errors", async () => {
  const rpc = createTransferRpc({
    committee,
    pendingTransfer: () => null,
    certifiedTransfer: () => null,
    submitTransfer: () => {
      throw new RpcError(-32010, "Transfer rejected");
    },
  });
  const { wire } = candidate(7);
  const badChain = wire.slice(0, 6) + "00".repeat(32) + wire.slice(70);
  const q = (method, ...params) => rpc(request(method, ...params));
  assert.equal((await q("demos_submitTransfer", badChain)).error.code, -32602);
  assert.equal((await q("demos_submitTransfer", wire)).error.code, -32010);
  assert.equal((await q("demos_submitTransfer", "0x01")).error.code, -32602);
  assert.equal((await q("demos_getTransferStatus", "0x1")).error.code, -32602);
  assert.equal((await q("demos_getGenesisHash", 0)).error.code, -32602);
  assert.equal((await rpc([])).error.code, -32600);
  const pins = await rpc([
    { jsonrpc: "2.0", id: "chain", method: "demos_chainId" },
    { jsonrpc: "2.0", method: "demos_chainId" },
    { jsonrpc: "2.0", id: null, method: "demos_getGenesisHash" },
  ]);
  assert.deepEqual(
    pins.map(({ id, result }) => [id, result]),
    [
      ["chain", committee.chainId],
      [null, committee.genesisHash],
    ],
  );
  assert.equal(
    await rpc([{ jsonrpc: "2.0", method: "demos_chainId" }]),
    undefined,
  );
});

test("peer pull validates the epoch and ID and rotates past unusable entries", async () => {
  const [a, b, c] = [1, 2, 3].map(candidate);
  let inventory = { committeeId: "other", ids: [a.id, b.id, c.id] };
  const received = [];
  const poll = createPoolSync({
    committee,
    limit: 3,
    pendingTransfer: () => null,
    submitTransfer: (wire) => received.push(wire),
    request(path) {
      if (path === "/mempool") return inventory;
      if (path.endsWith(a.id)) return b.wire;
      if (path.endsWith(b.id)) throw Error("Peer restarted");
      if (path.endsWith(c.id)) return c.wire;
      throw Error("Unexpected request");
    },
  });
  await assert.rejects(poll(), /Invalid pending/);
  inventory.committeeId = committee.committeeId;
  await poll();
  assert.deepEqual(received, []);
  await poll();
  assert.deepEqual(received, [c.wire]);
  inventory.ids.push(c.id);
  await assert.rejects(poll(), /Invalid pending/);
});
