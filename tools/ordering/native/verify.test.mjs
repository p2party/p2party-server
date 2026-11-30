import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { test } from "node:test";

const bin = resolve(process.env.P2PARTY_NATIVE_BIN);
const verify = createRequire(import.meta.url)(
  join(bin, "ordering-verify.node"),
);
test("all four suites agree byte for byte with the native verifier executable", async () => {
  const fromHex = (text) => Buffer.from(text.slice(2), "hex");
  function oracle(input) {
    const result = spawnSync(join(bin, "demos-ledger-verify"), [], {
      input,
      env: {},
    });
    assert([0, 1].includes(result.status));
    return result.status === 0 ? result.stdout : null;
  }
  for (const extended of [false, true]) {
    const f = JSON.parse(
      execFileSync(
        join(bin, "demos-ledger-fixture"),
        extended ? ["--extended-suites"] : [],
      ),
    );
    const prefix = Buffer.alloc(183);
    prefix.write("DLV1");
    fromHex(f.chainId).copy(prefix, 4);
    prefix[36] = prefix[37] = extended ? 15 : 3;
    prefix.writeBigUInt64BE(8n, 110);
    fromHex(f.inputId).copy(prefix, 46);
    prefix[118] = extended ? 3 : 1;
    fromHex(f.commitment).copy(prefix, 119);
    for (const [i, wire] of [f.first, f.second].entries()) {
      prefix.writeBigUInt64BE(BigInt(i + 1), 38);
      const input = Buffer.concat([prefix, fromHex(wire)]);
      const expected = oracle(input);
      assert.equal(expected?.length, 193);
      const outstanding = verify(input);
      input[input.length - 1] ^= 1;
      assert.deepEqual(
        await outstanding,
        expected,
        "validation owns an immutable copy",
      );
      assert.equal(oracle(input), null);
      assert.equal(await verify(input), null);
      for (const wrong of [
        Buffer.alloc(0),
        input.subarray(0, 182),
        input.subarray(0, -1),
        Buffer.concat([input, Buffer.alloc(1)]),
      ])
        assert.equal(await verify(wrong), null);
      input[input.length - 1] ^= 1;
      for (const offset of [0, 36, 37, 118]) {
        const wrong = Buffer.from(input);
        wrong[offset] = 255;
        assert.equal(oracle(wrong), null);
        assert.equal(await verify(wrong), null);
      }
      expected.copy(prefix, 46, 64, 128);
      prefix[118] = expected[128];
      expected.copy(prefix, 119, 129);
    }
  }
});
