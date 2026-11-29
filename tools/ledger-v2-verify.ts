import { createVerifierPool } from "../src/ledger/v2/verifierPool";

async function main() {
  const [executable, sha256, rulesDigest] = process.argv.slice(2);
  if (process.argv.length !== 5 || !executable || !sha256 || !rulesDigest)
    throw new Error(
      "Usage: bun run ledger:v2:verify /absolute/path/worker SHA256 RULES_DIGEST < public-move.json",
    );
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 640 * 1024) throw new Error("Move JSON exceeds 640 KiB");
    chunks.push(bytes);
  }
  const check = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const pool = await createVerifierPool({
    executable,
    sha256,
    rulesDigest,
    size: 1,
  });
  try {
    const result = await pool.checkMove(check);
    console.log(JSON.stringify(result));
    if (result.status === "rejected") process.exitCode = 1;
  } finally {
    await pool.close();
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? error.message : "Local verification failed",
  );
  process.exitCode = 2;
});
