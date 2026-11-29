// bun --no-env-file tools/benchmark-ledger-codecs.ts
import { randomBytes } from "node:crypto";
import { cpus } from "node:os";
import { encodeCheckMove, type MoveCheck } from "../src/ledger/v2/frames";
import {
  nativePaymentBody,
  openNativeKey,
} from "../clients/evm/native/wallet.mjs";
import { hex, lengths, type Suite } from "../clients/evm/src/wire";

import {
  receiveOwnerV2,
  signPaymentV2,
  testnet1Upgrade as network,
} from "../clients/evm/src/upgrade";
let sink = 0;
function measure(label: string, n: number, work: () => number) {
  for (let i = 0; i < 200; i++) sink ^= work();
  const sample = [];
  for (let trial = 0; trial < 9; trial++) {
    const start = performance.now();
    for (let i = 0; i < n; i++) sink ^= work();
    sample.push(((performance.now() - start) * 1000) / n);
  }
  sample.sort((a, b) => a - b);
  return {
    operation: label,
    median_us: Number(sample[4]!.toFixed(3)),
    slowest_sample_us: Number(sample[8]!.toFixed(3)),
  };
}
console.log(
  JSON.stringify({
    runtime: Bun.version,
    cpu: cpus()[0]?.model,
    platform: process.platform,
    arch: process.arch,
    samples: 9,
  }),
);
for (const suite of [1, 2] as const) {
  const key = openNativeKey(suite, randomBytes(suite === 1 ? 32 : 72)),
    signer = { ...key, suite },
    nonce = randomBytes(32);
  const input = {
    ...receiveOwnerV2(network.chainId, signer, nonce),
    id: hex(randomBytes(64)),
    weight: "0x1" as const,
    createdHeight: "0x4" as const,
    spentHeight: null,
  };
  const wire = await signPaymentV2(
    network,
    input,
    receiveOwnerV2(network.chainId, signer, randomBytes(32)),
    5n,
    100n,
    signer,
    nonce,
  );
  key.lock();
  const vector: MoveCheck & { wire: string } = {
    wire: wire.slice(2),
    policy: {
      chain_id: network.chainId.slice(2),
      amount_rule: 2,
      kinds: 1,
      spend_suites: 3,
      receive_suites: 3,
      consensus_suites: 0,
      max_expiry_ms: "86400000",
    },
    now_ms: "5000",
    auths: [
      {
        kind: 1,
        id: input.id.slice(2),
        suite,
        amount: "1",
        commitment: input.commitment.slice(2),
        public_key: "",
        consensus_suite: 0,
        consensus_public_key: "",
      },
    ],
  };
  const bytes = Buffer.from(vector.wire, "hex");
  const query = { ...vector, wire: bytes };
  const frame = encodeCheckMove(vector);
  if (!frame.equals(encodeCheckMove(query))) throw Error("Encoders disagree");
  function viewBody() {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const { key, signature } = lengths(bytes[120] as Suite);
    const size = 259 + key;
    if (
      view.getUint32(0) !== 0x504c0201 ||
      view.getUint32(52) !== 0x01010000 ||
      view.getBigUint64(44) !== 0n ||
      bytes[185 + key] !== 1 ||
      bytes.length !== size + signature
    )
      throw Error("Invalid payment layout");
    return size;
  }
  if (nativePaymentBody(bytes) !== viewBody()) throw Error("Decoders disagree");
  const results = [
    measure(
      "hex decode: previous match/map",
      200,
      () =>
        Uint8Array.from(vector.wire.match(/../g)!, (h) => parseInt(h, 16))
          .length,
    ),
    measure(
      "hex decode: runtime",
      2000,
      () => Uint8Array.fromHex(vector.wire).length,
    ),
    measure(
      "hex encode: previous map/join",
      200,
      () =>
        Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
          .length,
    ),
    measure("hex encode: runtime", 2000, () => bytes.toHex().length),
    measure("payment body: borrowed DataView", 10000, viewBody),
    measure("payment body: libdemos WASM including copy", 3000, () =>
      nativePaymentBody(bytes),
    ),
    measure(
      "worker frame: hex round trip",
      1000,
      () => encodeCheckMove({ ...vector, wire: bytes.toString("hex") }).length,
    ),
    measure("worker frame: binary", 1000, () => encodeCheckMove(query).length),
  ];
  console.log(
    JSON.stringify({
      suite,
      name: "one-unit-v2-payment",
      bytes: bytes.length,
      frame: frame.length,
      results,
    }),
  );
}
if (sink === -1) console.log(sink);
