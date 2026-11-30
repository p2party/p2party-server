import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { nativeMoveId } from "./dag.mjs";
import { MAX_PENDING_TRANSFERS, TransferPool } from "./transfer-pool.mjs";

const chainId = "0x" + "11".repeat(32);
// A fixed-size native envelope. These journal tests substitute the replay
// callback. The native-replay and peer-network tests use signed transfers.
function envelope(input, recipient = input) {
  const data = Buffer.alloc(244 + 1952 + 3309);
  data[0] = data[1] = data[114] = data[115] = 1;
  Buffer.from(chainId.slice(2), "hex").copy(data, 2);
  data.writeUInt32BE(input, 34);
  data.writeUInt32BE(recipient, 116);
  return "0x" + data.toString("hex");
}
function journal(t, callbacks) {
  const dir = mkdtempSync(join(tmpdir(), "p2party-transfer-pool-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return () => new TransferPool(join(dir, "votes.sqlite"), chainId, callbacks);
}
const code = (n) => (err) => err.code === n;

test("admission can warm a signature during replay and must still use the current unspent state", async (t) => {
  let head = "first";
  const warm = Promise.withResolvers();
  const current = Promise.withResolvers();
  const oldView = {
    canAccept: () => true,
    stillEligible: () => true,
    preverify: (wire) => warm.resolve(wire),
  };
  const pool = journal(t, {
    head: () => head,
    accepting: () => true,
    snapshot: () =>
      head === "first" ? Promise.resolve(oldView) : current.promise,
  })();
  t.after(() => pool.close());
  await pool.submit(envelope(1));
  head = "second";
  const wire = envelope(2);
  const pending = pool.submitGroup([wire]);
  assert.equal(await warm.promise, wire);
  assert.equal(pool.get(nativeMoveId(chainId, wire)), null);
  current.resolve({ stillEligible: () => true, canAccept: () => false });
  await assert.rejects(pending, code(-32010));
  assert.equal(pool.get(nativeMoveId(chainId, wire)), null);
});

test("group admission reserves all spends atomically and survives restart", async (t) => {
  let head = "first";
  let changeHead = false;
  let open = true;
  const bad = envelope(9);
  const openPool = journal(t, {
    head: () => head,
    accepting: () => open,
    snapshot: async () => ({
      stillEligible: () => true,
      canAccept(wire) {
        if (changeHead) head = "second";
        return wire !== bad;
      },
    }),
  });
  let pool = openPool();
  t.after(() => pool.close());
  const a = envelope(1),
    b = envelope(2);
  for (const conflict of [envelope(1, 3), envelope(3, 1), bad, a]) {
    await assert.rejects(pool.submitGroup([a, conflict]), code(-32010));
    assert.deepEqual(pool.ids(), []);
  }
  changeHead = true;
  await assert.rejects(pool.submitGroup([a, b]), code(-32005));
  assert.deepEqual(pool.ids(), []);
  changeHead = false;
  const results = await pool.submitGroup([a, b]);
  assert.equal(results.length, 2);
  pool.close();
  pool = openPool();
  assert.deepEqual(await pool.submitGroup([a, b]), results);
  assert.deepEqual(
    pool.ids(),
    results.map((r) => r.moveId),
  );
  open = false;
  await assert.rejects(pool.submitGroup([a, b]), code(-32004));
});

test("queued transfers survive restart, reserve local spends and rotate fairly through bounded proposals", async (t) => {
  let head = null,
    open = true;
  const valid = new Set(),
    checked = [];
  const snapshot = async () => ({
    stillEligible: (wire) => valid.has(wire),
    canAccept: (wire) => {
      checked.push(wire);
      return valid.has(wire);
    },
  });
  const openPool = journal(t, {
    head: () => head,
    accepting: () => open,
    snapshot,
  });
  let pool = openPool();
  t.after(() => pool.close());
  const wires = Array.from({ length: MAX_PENDING_TRANSFERS + 1 }, (_, i) =>
    envelope(i + 1),
  );
  wires.forEach((wire) => valid.add(wire));
  await assert.rejects(pool.submit("0x01"), code(-32010));
  await assert.rejects(pool.submit(envelope(600)), code(-32010));
  for (const wire of wires.slice(0, -1)) await pool.submit(wire);
  await assert.rejects(pool.submit(wires.at(-1)), code(-32005));
  await assert.rejects(pool.submit(envelope(1, 500)), code(-32010));
  await assert.rejects(pool.submit(envelope(500, 1)), code(-32010));
  const id = nativeMoveId(chainId, wires[0]);
  assert.equal(pool.get(id), wires[0]);
  const checks = checked.length;
  assert.deepEqual(await pool.submit(wires[0]), {
    moveId: id,
    status: "queued",
  });
  assert.equal(checked.length, checks);
  const first = await pool.batch([], new Map());
  assert.deepEqual(first, wires.slice(0, 16));
  const previous = new Map(first.map((w) => [nativeMoveId(chainId, w), 1]));
  pool.close();
  pool = openPool();
  assert.equal(pool.ids().length, MAX_PENDING_TRANSFERS);
  assert.deepEqual(await pool.batch([], previous), wires.slice(16, 32));
  assert.deepEqual(
    await pool.batch([wires[16]], previous),
    wires.slice(16, 32),
  );
  pool.forgetOrdered([wires[0]]);
  assert.equal(pool.get(id), null);
  head = "next";
  valid.delete(wires[1]); // locally accepted competitor or expiry in the new prefix
  await pool.submit(wires.at(-1));
  assert.equal(pool.get(nativeMoveId(chainId, wires[1])), null);
  open = false;
  await assert.rejects(pool.submit(wires[3]), code(-32004));
  pool.clear();
  assert.deepEqual(pool.ids(), []);
});

test("bounds expensive admissions, coalesces duplicates and retries when the ordered prefix advances", async (t) => {
  let head = null;
  const gates = [];
  const openPool = journal(t, {
    head: () => head,
    accepting: () => true,
    snapshot: async () => ({
      stillEligible: () => true,
      canAccept: () => new Promise((resolve) => gates.push(resolve)),
    }),
  });
  const pool = openPool();
  t.after(() => pool.close());
  const a = envelope(1),
    b = envelope(2);
  const attempts = [pool.submit(a), pool.submit(a), pool.submit(b)];
  await assert.rejects(pool.submit(envelope(3)), code(-32005));
  assert.equal(gates.length, 2);
  head = "new";
  const outcomes = Promise.all(
    attempts.map((p) => assert.rejects(p, code(-32005))),
  );
  for (const release of gates.splice(0)) release(true);
  await outcomes;
  assert.deepEqual(pool.ids(), []);
  const retry = pool.submit(a);
  await Promise.resolve();
  gates[0](true);
  assert.equal((await retry).moveId, nativeMoveId(chainId, a));
});
