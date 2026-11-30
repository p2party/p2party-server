// Warm SQLite lookup in the ordering validator's real journal. Fixture rows
// stand in for stored certificate JSON. No consensus or signing is timed.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Validator } from "./dag.mjs";
import { localCommittee } from "./test-support.mjs";

const fixture = localCommittee({
  chainId: "0x" + "11".repeat(32),
  genesisHash: "0x" + "22".repeat(32),
});
const db = new DatabaseSync(fixture.paths[0]);
const index = "executed_certificates_height";
const insert = db.prepare(
  "INSERT INTO executed_certificates(anchor,height,data) VALUES(?,?,?)",
);
const reads = 100;
let seeded = 0;
try {
  for (const count of [64, 1024, 4096]) {
    db.exec("BEGIN");
    while (seeded < count) {
      const sequence = ++seeded;
      const anchor = sequence.toString(16).padStart(128, "0");
      // Ties exercise the latest-rowid rule. The size approximates three
      // encoded ML-DSA-65 signatures, excluding their verification cost.
      insert.run(
        anchor,
        Math.ceil(sequence / 2),
        JSON.stringify({ sequence, padding: "x".repeat(13_500) }),
      );
    }
    db.exec("COMMIT");
    for (let pair = 1; pair <= 5; pair++) {
      for (const indexed of pair % 2 ? [false, true] : [true, false]) {
        db.exec("DROP INDEX IF EXISTS " + index);
        if (indexed) {
          // Reopening an existing journal runs the production schema upgrade.
          fixture.validators[0].close();
          fixture.validators[0] = new Validator(
            fixture.committee,
            fixture.keys[0],
            fixture.paths[0],
          );
        }
        const read = () =>
          assert.equal(
            fixture.validators[0].latestExecutionCertificate().sequence,
            count,
          );
        for (let i = 0; i < 10; i++) read();
        const start = performance.now();
        for (let i = 0; i < reads; i++) read();
        console.log(
          JSON.stringify({
            count,
            pair,
            indexed,
            reads,
            meanMs: (performance.now() - start) / reads,
          }),
        );
      }
    }
  }
} finally {
  db.close();
  fixture.close();
}
