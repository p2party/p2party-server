// Run with the pinned native worker and its published v2 vectors, on a local machine.
import { cpus } from "node:os";
import { readFile } from "node:fs/promises";
import { signatureSuites } from "../clients/evm/src/suites";
import { testnet1Upgrade } from "../clients/evm/src/upgrade";
import type { MoveCheck } from "../src/ledger/v2/frames";
import { createVerifierPool } from "../src/ledger/v2/verifierPool";
import { exerciseTransferTrees } from "./ledger-width-tree";

const [worker, sha256, vectors] = process.argv.slice(2);
if (!worker || !sha256 || !vectors || process.argv.length !== 5)
  throw Error(
    "Usage: bun tools/benchmark-ledger-width.ts WORKER SHA256 VECTORS",
  );
type Vector = MoveCheck & { name: string; code: number; wire: string };
const corpus: { vectors: Vector[] } = JSON.parse(
  await readFile(vectors, "utf8"),
);
const pool = await createVerifierPool({
  executable: worker,
  sha256,
  rulesDigest: testnet1Upgrade.rulesDigest.slice(2),
  size: 1,
});
const width = 1024;
const header = 56,
  output = 74,
  limit = 131072;
try {
  console.log(
    JSON.stringify({
      runtime: process.version,
      cpu: cpus()[0]?.model,
      arch: process.arch,
      width,
      wireLimit: limit,
    }),
  );
  for (const suite of signatureSuites.slice(0, 2)) {
    const input = 64 + 1 + 64 + suite.key + suite.signature;
    const vector = corpus.vectors.find(
      (v) => v.name === "accept-" + suite.algorithm && v.code === 0,
    );
    if (!vector) throw Error("Missing published vector for " + suite.algorithm);
    const wire = Buffer.from(vector.wire, "hex");
    if (
      wire[3] !== 1 ||
      wire[52] !== 1 ||
      wire[53] !== 2 ||
      wire.length !== header + input + 2 * output
    )
      throw Error(
        "Wire-size model differs from the signed two-output test vector",
      );
    const check = {
      policy: vector.policy,
      now_ms: vector.now_ms,
      auths: vector.auths,
      wire,
    };
    async function verify() {
      const result = await pool.checkMove(check);
      if (result.status !== "accepted")
        throw Error("Native verifier rejected its published vector");
    }
    for (let warm = 0; warm < 16; warm++) await verify();
    const samplesMs = [];
    for (let trial = 0; trial < 5; trial++) {
      const start = performance.now();
      for (let i = 0; i < width; i++) await verify();
      samplesMs.push(Number((performance.now() - start).toFixed(2)));
    }
    // A hypothetical u16/u16 layout adds two header bytes. Current v2
    // cannot encode these counts. Ordinary outputs are used throughout.
    const wideBytes = (inputs: number, outputs: number) =>
      header + 2 + inputs * input + outputs * output;
    console.log(
      JSON.stringify({
        suite: suite.algorithm,
        signedVector: vector.name,
        vectorBytes: wire.length,
        bytesPerInput: input,
        bytesPerOutput: output,
        oneInput1024Outputs: wideBytes(1, width),
        oneInput4096Outputs: wideBytes(1, 4096),
        inputs1024OneOutput: wideBytes(width, 1),
        inputs1024Outputs1024: wideBytes(width, width),
        maxSameSuiteInputsForOneOutputV2: Math.min(
          8,
          Math.floor((limit - header - output) / input),
        ),
        nativeChecksPerTrial: width,
        samplesMs,
      }),
    );
  }
  for (const recipients of [1024, 4096] as const)
    console.log(JSON.stringify(await exerciseTransferTrees(pool, recipients)));
} finally {
  await pool.close();
}
