import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { ReceiptTree } from "./receipt-tree.ts";
import {
  ReceiptFrontier,
  receiptBranch,
  receiptLeaf,
} from "../../src/ledger/receiptFrontier.ts";
import { verifyLogInclusion } from "../../clients/evm/native/receipt.mjs";

test("WASM keeps the full 64-bit log position at an unbalanced right edge", () => {
  const index = 1n << 40n;
  const id = createHash("sha512").update("rightmost payment").digest();
  const left = createHash("sha512").update("earlier subtree").digest();
  const root = receiptBranch(left, receiptLeaf(id));
  assert.equal(verifyLogInclusion(index + 1n, index, root, id, [left]), true);
  assert.equal(verifyLogInclusion(index + 1n, 0n, root, id, [left]), false);
});

test("every indexed receipt agrees with the pinned native Merkle proof", () => {
  const bin = process.env.P2PARTY_NATIVE_BIN;
  assert.ok(bin);
  for (const size of [0, 1, 2, 3, 7, 63, 64, 65]) {
    const ids = Array.from({ length: size }, (_, i) =>
      createHash("sha512").update(String(i)).digest(),
    );
    const input = ids.map((id) => "0x" + id.toString("hex") + "\n").join("");
    const tree = new ReceiptTree(ids),
      frontier = new ReceiptFrontier();
    ids.forEach((id) => frontier.append(id));
    assert.deepEqual(tree.root(), frontier.root());
    assert.throws(() => tree.inclusion(-1));
    assert.throws(() => tree.inclusion(size));
    for (let i = 0; i < size; i++) {
      const path = tree.inclusion(i);
      assert.equal(
        verifyLogInclusion(BigInt(size), BigInt(i), tree.root(), ids[i]!, path),
        true,
      );
      assert.equal(
        verifyLogInclusion(
          BigInt(size),
          BigInt(i),
          Buffer.alloc(64),
          ids[i]!,
          path,
        ),
        false,
      );
      assert.equal(
        verifyLogInclusion(BigInt(size), BigInt(i), tree.root(), ids[i]!, [
          ...path,
          ids[i]!,
        ]),
        false,
      );
      if (path.length)
        assert.equal(
          verifyLogInclusion(
            BigInt(size),
            BigInt(i),
            tree.root(),
            ids[i]!,
            path.slice(1),
          ),
          false,
        );
      const cli: string = execFileSync(
        join(bin, "demos-ledger-log"),
        ["inclusion", "0x" + i.toString(16)],
        { input, encoding: "utf8" },
      );
      assert.equal(
        tree
          .inclusion(i)
          .map((h) => "0x" + h.toString("hex") + "\n")
          .join(""),
        cli,
      );
    }
  }
});
