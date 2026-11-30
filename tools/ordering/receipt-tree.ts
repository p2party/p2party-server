import {
  ReceiptFrontier,
  receiptBranch,
  receiptLeaf,
} from "../../src/ledger/receiptFrontier.ts";

const emptyRoot = new ReceiptFrontier().root();

/** Immutable RFC 9162 tree at one ordered snapshot. Odd subtrees advance
 * unchanged. Each wallet proof touches at most one sibling per level. */
export class ReceiptTree {
  private readonly levels: Buffer[][];

  constructor(ids: readonly Buffer[]) {
    let level: Buffer[] = ids.map(receiptLeaf);
    this.levels = [level];
    while (level.length > 1) {
      const next: Buffer[] = [];
      for (let i = 0; i < level.length; i += 2) {
        const left = level[i]!,
          right = level[i + 1];
        next.push(right ? receiptBranch(left, right) : left);
      }
      this.levels.push(next);
      level = next;
    }
  }

  root() {
    return Buffer.from(this.levels.at(-1)![0] ?? emptyRoot);
  }

  inclusion(index: number) {
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= this.levels[0]!.length
    )
      throw Error("Unknown receipt index");
    const proof: Buffer[] = [];
    for (const level of this.levels) {
      const sibling = level[index ^ 1];
      if (sibling) proof.push(Buffer.from(sibling));
      index = Math.floor(index / 2);
    }
    return proof;
  }
}
