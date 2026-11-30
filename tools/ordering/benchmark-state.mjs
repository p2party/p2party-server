// Exercise the same growing tree and compare every intermediate root.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const dirs = process.argv.slice(2).map((dir) => resolve(dir));
if (dirs.length !== 2)
  throw Error("Supply the reference and candidate native binary directories");
const bindings = dirs.map((dir) =>
  createRequire(import.meta.url)(join(dir, "ordering-verify.node")),
);
const kinds = ["spent", "move", "owner"];
const batches = [];
let claims = 0,
  transcript = "";
for (const count of [256, 1, 16, 64, 256, 1024]) {
  const parts = [];
  for (let i = 0; i < count; i++) {
    const sequence = claims + i;
    const id = createHash("sha512").update(String(sequence)).digest();
    const kind = sequence % kinds.length;
    parts.push(Buffer.of(kind + 1), id);
    transcript += kinds[kind] + " 0x" + id.toString("hex") + "\n";
  }
  const root = execFileSync(
    join(dirs[0], "demos-ledger-state"),
    ["root", "-"],
    { input: transcript, encoding: "utf8" },
  ).trim();
  batches.push({ before: claims, count, input: Buffer.concat(parts), root });
  claims += count;
}
for (let pair = 1; pair <= 6; pair++) {
  for (const index of pair % 2 ? [0, 1] : [1, 0]) {
    const tree = bindings[index].createState();
    for (const { before, count, input, root } of batches) {
      const start = performance.now();
      const digest = await tree.append(input);
      const elapsedMs = performance.now() - start;
      assert.equal("0x" + digest.toString("hex"), root);
      console.log(
        JSON.stringify({
          pair,
          variant: index ? "leaf-cache" : "reference",
          before,
          count,
          elapsedMs,
        }),
      );
    }
  }
}
