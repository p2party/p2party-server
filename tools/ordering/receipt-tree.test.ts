import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { ReceiptTree } from "./receipt-tree.ts";
import { ReceiptFrontier } from "../../src/ledger/receiptFrontier.ts";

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
