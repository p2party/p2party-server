// Compare identical public byte inputs with independent algorithms. Construction,
// parsing and quorum verification are outside this component timer.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ReceiptTree } from "./receipt-tree.ts";
import {
  receiptBranch,
  receiptLeaf,
} from "../../src/ledger/receiptFrontier.ts";
import { verifyLogInclusion } from "../../clients/evm/native/receipt.mjs";

const size = 1024;
const ids = Array.from({ length: size }, (_, i) =>
  createHash("sha512").update(String(i)).digest(),
);
const tree = new ReceiptTree(ids),
  root = tree.root();
const paths = ids.map((_, i) => tree.inclusion(i));
// This fixture is a full binary tree. The test suite uses irregular trees too.
function provider(index) {
  let node = receiptLeaf(ids[index]);
  for (const sibling of paths[index]) {
    node =
      index % 2 ? receiptBranch(sibling, node) : receiptBranch(node, sibling);
    index = Math.floor(index / 2);
  }
  return node.equals(root);
}
const methods = {
  provider,
  wasm: (i) =>
    verifyLogInclusion(BigInt(size), BigInt(i), root, ids[i], paths[i]),
};
for (let pair = 0; pair <= 12; pair++) {
  for (const variant of pair % 2
    ? ["provider", "wasm"]
    : ["wasm", "provider"]) {
    const start = performance.now();
    for (let i = 0; i < size; i++) assert.equal(methods[variant](i), true);
    if (pair)
      console.log(
        JSON.stringify({
          pair,
          variant,
          size,
          elapsedMs: performance.now() - start,
        }),
      );
  }
}
