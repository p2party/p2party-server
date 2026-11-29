import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authorizationStatement,
  moveId,
  ownerCommitment,
  witnessHash,
} from "../../src/ledger/v2/commitments";
import {
  decodeMoveVerdict,
  encodeCheckMove,
  type MoveCheck,
} from "../../src/ledger/v2/frames";
import {
  createVerifierPool,
  VerifierBusyError,
  type VerifierPool,
} from "../../src/ledger/v2/verifierPool";

const rulesDigest =
  "8da203c0ec75da7f6279683f2449abe69affd8b4634855ec217d0a12989fef66fe8e38fac7930fd1942a49c3e95479ba41661da2962fb9a49b6802e80a322b1d";
const query: MoveCheck = {
  policy: {
    chain_id: "01".repeat(32),
    spend_suites: 3,
    receive_suites: 3,
    consensus_suites: 1,
    kinds: 15,
    amount_rule: 0,
    max_expiry_ms: "86400000",
  },
  auths: [],
  now_ms: "18446744073709551615",
  wire: "00",
};
const directories: string[] = [];
const pools: VerifierPool[] = [];
afterEach(async () => {
  await Promise.all(pools.splice(0).map((p) => p.close()));
  await Promise.all(
    directories.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

// A disposable peer makes worker exits and short reads deterministic. It only
// counts CHECK_MOVE frames, so a retry or an unexpected third execution is visible.
async function fixture(onCheck: string) {
  const dir = await mkdtemp(join(tmpdir(), "p2party-worker-test-"));
  directories.push(dir);
  const executable = join(dir, "fixture");
  const countFile = join(dir, "checks");
  const source = [
    "#!" + process.execPath,
    'const fs = require("node:fs");',
    "const countFile = " + JSON.stringify(countFile) + ";",
    'const rules = Buffer.from("0000004101' + rulesDigest + '","hex");',
    'const rejected = Buffer.from("00000003000008","hex");',
    "let data = Buffer.alloc(0);",
    'process.stdin.on("data", (chunk) => {',
    "  data = Buffer.concat([data, chunk]);",
    "  while (data.length >= 4 && data.length >= data.readUInt32BE() + 4) {",
    "    const op = data[4]; data = data.subarray(4 + data.readUInt32BE());",
    "    if (op === 5) { process.stdout.write(rules); continue; }",
    '    fs.appendFileSync(countFile, "x");',
    onCheck,
    "  }",
    "});",
  ].join("\n");
  await writeFile(executable, source, { mode: 0o700 });
  const sha256 = createHash("sha256").update(source).digest("hex");
  return { options: { executable, sha256, rulesDigest, size: 1 }, countFile };
}

test("the caller checks both pins before processing moves", async () => {
  const { options } = await fixture("");
  await expect(
    createVerifierPool({ ...options, sha256: "11".repeat(32) }),
  ).rejects.toThrow("SHA-256 mismatch");
  await expect(
    createVerifierPool({ ...options, rulesDigest: "22".repeat(64) }),
  ).rejects.toThrow("rules digest mismatch");
});

test("restarts once from the checked copy and accepts a fragmented reply", async () => {
  const { options, countFile } = await fixture(
    "if (fs.statSync(countFile).size === 1) process.exit(20); process.stdout.write(rejected.subarray(0, 2)); setTimeout(() => process.stdout.write(rejected.subarray(2)), 5);",
  );
  const pool = await createVerifierPool(options);
  pools.push(pool);
  await writeFile(options.executable, "source replaced after the pin check");
  expect(await pool.checkMove(query)).toEqual({ status: "rejected", code: 8 });
  expect(await readFile(countFile, "utf8")).toBe("xx");
  expect(await pool.checkMove(query)).toEqual({ status: "rejected", code: 8 });
  expect(await readFile(countFile, "utf8")).toBe("xxx");
});

for (const [name, body, message] of [
  [
    "local fault",
    'process.stdout.write(Buffer.from("0000000102", "hex"));',
    "local fault",
  ],
  [
    "invalid reply",
    'process.stdout.write(Buffer.from("0000000300ffff", "hex"));',
    "Invalid native move reply",
  ],
  [
    "oversized reply",
    'process.stdout.write(Buffer.from("000fffff", "hex"));',
    "reply length",
  ],
  [
    "truncated reply",
    'process.stdout.write(Buffer.from("0000000300", "hex"), () => process.exit(0));',
    "exited",
  ],
  ["timeout", "", "timed out"],
]) {
  test(name + " aborts verification after one retry", async () => {
    const { options, countFile } = await fixture(body);
    const pool = await createVerifierPool({
      ...options,
      timeoutMs: name === "timeout" ? 500 : 3000,
    });
    pools.push(pool);
    await expect(pool.checkMove(query)).rejects.toThrow(message);
    expect(await readFile(countFile, "utf8")).toBe("xx");
  });
}

test("capacity is bounded and concurrent close reaps active workers", async () => {
  const { options } = await fixture("");
  const pool = await createVerifierPool(options);
  pools.push(pool);
  const active = pool.checkMove(query).catch((error: Error) => error);
  await expect(pool.checkMove(query)).rejects.toBeInstanceOf(VerifierBusyError);
  await Promise.all([pool.close(), pool.close()]);
  expect(await active).toMatchObject({ message: "Native verifier closed" });
  await expect(pool.checkMove(query)).rejects.toThrow("closed");
});

test("the IPC encoder preserves uint64 and refuses ambiguous fields", () => {
  const frame = encodeCheckMove(query);
  expect(frame.readUInt32BE()).toBe(frame.length - 4);
  expect(frame.readBigUInt64BE(62)).toBe(0xffffffffffffffffn);
  for (const now_ms of ["01", "-1", "18446744073709551616"]) {
    expect(() => encodeCheckMove({ ...query, now_ms })).toThrow();
  }
  for (const wire of ["0", "ffzz", "00".repeat(262144)]) {
    expect(() => encodeCheckMove({ ...query, wire })).toThrow();
  }
  for (const hex of ["0100", "00000d", "0201", "03"]) {
    expect(() => decodeMoveVerdict(Buffer.from(hex, "hex"))).toThrow();
  }
  const inconsistent = Buffer.alloc(194);
  inconsistent[0] = 1;
  inconsistent[129] = 1;
  expect(() => decodeMoveVerdict(inconsistent)).toThrow("output identifier");
});

type Vector = MoveCheck & {
  wire: string;
  name: string;
  code: number;
  result?: {
    move_id: string;
    witness_hash: string;
    body_len: number;
    outputs: { id: string }[];
  };
};
const executable = process.env.P2PARTY_TEST_V2_WORKER;
const sha256 = process.env.P2PARTY_TEST_V2_SHA256;
const vectors = process.env.P2PARTY_TEST_V2_VECTORS;
test.skipIf(!executable && !sha256 && !vectors)(
  "native worker matches every published move vector and rejects a different chain",
  async () => {
    if (!executable || !sha256 || !vectors)
      throw new Error("Supply the worker, SHA-256 and vectors together");
    const corpus: Vector[] = JSON.parse(
      await readFile(vectors, "utf8"),
    ).vectors;
    expect(corpus.length).toBe(259);
    const pool = await createVerifierPool({
      executable,
      sha256,
      rulesDigest,
      size: 2,
    });
    pools.push(pool);
    const reasons: Record<number, number[]> = {
      2: [-11, -47],
      3: [-8, -9, -10],
      4: [-18, -19, -20, -21, -42],
      5: [-27, -28, -29],
      6: [-33],
      7: [-23, -24],
      8: [-30, -31, -32],
      9: [-34],
      10: [-35],
      11: [-26],
      12: [-3],
    };
    async function check(vector: Vector) {
      if ([-1, -2, -36].includes(vector.code)) {
        await expect(pool.checkMove(vector)).rejects.toThrow("local fault");
        return;
      }
      const result = await pool.checkMove(vector);
      if (vector.result && vector.code === 0) {
        const wire = Buffer.from(vector.wire, "hex");
        expect(
          moveId(wire.subarray(0, vector.result.body_len)).toString("hex"),
          vector.name,
        ).toBe(vector.result.move_id);
        expect(
          witnessHash(wire.subarray(vector.result.body_len)).toString("hex"),
          vector.name,
        ).toBe(vector.result.witness_hash);
        expect(result, vector.name).toEqual({
          status: "accepted",
          moveId: vector.result.move_id,
          witnessHash: vector.result.witness_hash,
          outputIds: vector.result.outputs.map((o) => o.id),
        });
      } else {
        const reason = Object.entries(reasons).find(([, codes]) =>
          codes.includes(vector.code),
        );
        expect(result, vector.name).toEqual({
          status: "rejected",
          code: Number(reason?.[0] ?? 1),
        });
      }
    }
    for (let i = 0; i < corpus.length; i += 2)
      await Promise.all(corpus.slice(i, i + 2).map(check));
    const payment = corpus.find((v) => v.code === 0)!;
    expect(
      await pool.checkMove({
        ...payment,
        policy: { ...payment.policy, chain_id: "cd".repeat(32) },
      }),
    ).toEqual({ status: "rejected", code: 2 });
    for (const [suite, keyBytes] of [
      [1, 1952],
      [2, 48],
      [3, 2592],
      [4, 64],
    ]) {
      const spend = corpus.find(
        (v) =>
          v.code === 0 &&
          v.auths[0]?.suite === suite &&
          v.result?.outputs.length === 2,
      )!;
      const wire = Buffer.from(spend.wire, "hex");
      const chain = wire.subarray(4, 36),
        input = wire.subarray(56, 120),
        nonceHash = wire.subarray(121, 185);
      const publicKey = wire.subarray(185, 185 + keyBytes);
      const pkHash = createHash("sha512").update(publicKey).digest();
      const owner = ownerCommitment(chain, suite, nonceHash, pkHash);
      expect(owner.toString("hex")).toBe(spend.auths[0].commitment);
      const message = authorizationStatement(
        chain,
        suite,
        owner,
        input,
        Buffer.from(spend.result!.move_id, "hex"),
        wire.readBigUInt64BE(36),
      );
      const signature = wire.subarray(spend.result!.body_len);
      const context = Buffer.from("p2party/ledger/v2/move");
      expect(
        await pool.verifySignature({
          suite,
          context,
          message,
          publicKey,
          signature,
        }),
      ).toBe(true);
      expect(
        await pool.verifySignature({
          suite,
          context: Buffer.concat([context, Buffer.from([0])]),
          message,
          publicKey,
          signature,
        }),
      ).toBe(false);
    }
  },
  30000,
);
