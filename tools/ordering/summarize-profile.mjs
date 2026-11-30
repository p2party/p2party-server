// Read JSONL written by benchmark-payments. Each run contributes equally.
import { readFileSync } from "node:fs";
const [file, variant, size = "256", recipients = "1", study] =
  process.argv.slice(2);
if (!file)
  throw Error(
    "Supply a profile JSONL file and optionally a variant, burst size and recipients per payment and study",
  );
const runs = readFileSync(file, "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line))
  .filter(
    (r) =>
      r.profile &&
      (!variant || r.variant === variant) &&
      (!study || r.study === study) &&
      r.size === Number(size) &&
      r.recipientsPerTransaction === Number(recipients),
  );
if (!runs.length) throw Error("No matching profiles");
for (const role of ["validators", "client"]) {
  const totals = new Map();
  for (const run of runs) {
    for (const process of role === "validators"
      ? run.profile.validators
      : [run.profile.client]) {
      for (const [name, sample] of Object.entries(process.stages)) {
        const row = totals.get(name) ?? {
          total: 0,
          calls: 0,
          failures: 0,
          slowestP95: 0,
        };
        row.total += sample.totalMs;
        row.calls += sample.count;
        row.failures += sample.failures;
        row.slowestP95 = Math.max(row.slowestP95, sample.p95Ms);
        totals.set(name, row);
      }
    }
  }
  console.log("\n" + role + " (" + runs.length + " bursts)");
  console.table(
    [...totals]
      .sort((a, b) => b[1].total - a[1].total)
      .map(([stage, row]) => ({
        stage,
        callsPerBurst: +(row.calls / runs.length).toFixed(1),
        msPerBurst: +(row.total / runs.length).toFixed(1),
        msPerCall: +(row.total / row.calls).toFixed(3),
        slowestProcessP95Ms: row.slowestP95,
        failures: row.failures,
      })),
  );
}
