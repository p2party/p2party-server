import { createHash } from "node:crypto";

// RFC 9162 tree shape over SHA-512 and the 64-byte IDs of validated moves.
// Level k holds the rightmost complete subtree of size 2^k, if present.
export const receiptBranch = (left: Buffer, right: Buffer) =>
  createHash("sha512")
    .update(Buffer.from([1]))
    .update(left)
    .update(right)
    .digest();

export function receiptLeaf(moveId: Buffer) {
  if (moveId.length !== 64) throw new Error("Invalid move ID");
  return createHash("sha512")
    .update(Buffer.from([0]))
    .update(moveId)
    .digest();
}
export class ReceiptFrontier {
  private readonly levels: (Buffer | undefined)[] = [];
  append(moveId: Buffer) {
    let subtree = receiptLeaf(moveId);
    let level = 0;
    while (this.levels[level]) {
      subtree = receiptBranch(this.levels[level]!, subtree);
      this.levels[level++] = undefined;
    }
    this.levels[level] = subtree;
  }
  root(): Buffer {
    let result: Buffer | undefined;
    for (const left of this.levels) {
      if (left) result = result ? receiptBranch(left, result) : left;
    }
    return result ? Buffer.from(result) : createHash("sha512").digest();
  }
}
