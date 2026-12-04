import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  openNativeKey,
  verifyNativeSignature,
} from "../clients/evm/native/wallet.mjs";
import {
  isPayoutHex,
  MAX_PAYOUT_OUTPUTS,
  PAYOUT_BYTE_BUDGET,
  payoutCapacity,
  parsePayout,
  payoutAuthorization,
  payoutOutputId,
  signPayout,
} from "../clients/evm/src/payout";
import { receiveOwnerV2, testnet1Upgrade } from "../clients/evm/src/upgrade";
import { createVerifierPool } from "../src/ledger/v2/verifierPool";
import { hex, type Hex, type Unit } from "../clients/evm/src/wire";

const network = {
  chainId: hex(Buffer.alloc(32, 1)),
  genesisHash: hex(Buffer.alloc(32, 2)),
  payoutHeight: "0x1" as Hex,
};
const nonce = Buffer.alloc(32, 3);
const recipients = Array.from({ length: MAX_PAYOUT_OUTPUTS }, (_, i) => ({
  suite: 1 as const,
  commitment: hex(
    createHash("sha512")
      .update("payout recipient " + i)
      .digest(),
  ),
  weight: 1n,
}));
const nativeTag = (name: string, ...data: Uint8Array[]) => {
  const h = createHash("sha512")
    .update(Buffer.from([name.length]))
    .update(name, "ascii");
  for (const bytes of data) h.update(bytes);
  return h.digest();
};
export function registerPayoutCodecTests() {
  test("payout capacity follows each signing suite's wire cost", () => {
    for (const [suite, base, count] of [
      [1, 5448, 1697],
      [2, 16459, 1548],
      [3, 7406, 1671],
      [4, 30043, 1365],
    ] as const) {
      expect(payoutCapacity(suite)).toBe(1024);
      expect(payoutCapacity(suite, PAYOUT_BYTE_BUDGET)).toBe(count);
      expect(base + count * 74).toBeLessThanOrEqual(PAYOUT_BYTE_BUDGET);
      expect(base + (count + 1) * 74).toBeGreaterThan(PAYOUT_BYTE_BUDGET);
      expect(() => payoutCapacity(suite, PAYOUT_BYTE_BUDGET + 1)).toThrow();
    }
  });
  for (const [suite, seedBytes, wireBytes, signatureBytes] of [
    [1, 32, 81224, 3309],
    [2, 72, 92235, 16224],
    [3, 32, 83182, 4627],
    [4, 96, 105819, 29792],
  ] as const) {
    test(
      "payout wire and signature match the independent transcript for suite " +
        suite,
      async () => {
        const key = openNativeKey(suite, Buffer.alloc(seedBytes, 7)),
          signer = { ...key, suite };
        try {
          const input: Unit = {
            ...receiveOwnerV2(network.chainId, signer, nonce),
            id: hex(Buffer.alloc(64, 4)),
            weight: "0x400",
            createdHeight: "0x0",
            spentHeight: null,
          };
          const raw = await signPayout(
            network,
            input,
            recipients,
            1n,
            42n,
            signer,
            nonce,
          );
          expect(isPayoutHex(raw)).toBe(true);
          const wire = Buffer.from(raw.slice(2), "hex");
          expect(wire.length).toBe(wireBytes);
          const move = parsePayout(wire, network.chainId);
          const end = wire.length - signatureBytes;
          expect(wire.subarray(52, 58).toString("hex")).toBe("000104000000");
          const digest = nativeTag(
            "p2party/ledger/v3/payout-id",
            wire.subarray(0, end),
          );
          expect(move.id).toBe(hex(digest));
          const lastId = nativeTag(
            "p2party/ledger/v3/output-id",
            digest,
            Buffer.from([3, 255]),
          );
          expect(payoutOutputId(move.id, 1023)).toBe(hex(lastId));
          const statement = nativeTag(
            "p2party/ledger/v3/authorize",
            Buffer.alloc(32, 2),
            digest,
          );
          const { message, context } = payoutAuthorization(
            move,
            network,
            input,
            42n,
          );
          expect(hex(message)).toBe(hex(statement));
          expect(Buffer.from(context).toString()).toBe(
            "p2party/ledger/v3/payout",
          );
          expect(
            verifyNativeSignature(
              suite,
              move.signature,
              statement,
              key.publicKey,
              context,
            ),
          ).toBe(true);
          const executable = process.env.P2PARTY_TEST_V2_WORKER,
            sha512 = process.env.P2PARTY_TEST_V2_SHA512;
          if (executable && sha512) {
            const worker = await createVerifierPool({
              executable,
              sha512,
              rulesDigest: testnet1Upgrade.rulesDigest.slice(2),
              size: 1,
            });
            try {
              expect(
                await worker.verifySignature({
                  suite,
                  context,
                  message: statement,
                  publicKey: key.publicKey,
                  signature: move.signature,
                }),
              ).toBe(true);
            } finally {
              await worker.close();
            }
          }
          expect(() =>
            payoutAuthorization(move, network, input, 43n),
          ).toThrow();
          expect(() =>
            parsePayout(wire.subarray(0, -1), network.chainId),
          ).toThrow();
          expect(() => parsePayout(wire, network.genesisHash)).toThrow();
          if (suite === 1) {
            for (const [offset, value] of [
              [52, 2],
              [54, 0],
              [54, 1025],
              [56, 1],
            ] as const) {
              const changed = Buffer.from(wire);
              changed.writeUInt16BE(value, offset);
              expect(() => parsePayout(changed, network.chainId)).toThrow();
            }
            for (const list of [
              [],
              [...recipients, recipients[0]!],
              recipients.slice(1),
              [...recipients.slice(1), recipients[1]!],
              [{ ...recipients[0]!, weight: 0n }],
              [{ ...recipients[0]!, weight: 2n ** 64n + 1024n }],
            ])
              await expect(
                signPayout(network, input, list, 1n, 42n, signer, nonce),
              ).rejects.toThrow();
          }
        } finally {
          key.lock();
        }
      },
      30000,
    );
  }
}
