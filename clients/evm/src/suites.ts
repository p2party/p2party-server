/** Suite IDs and field sizes are part of native transfer format version 1. */
export const signatureSuites = [
  { id: 1, algorithm: "ml-dsa-65", key: 1952, signature: 3309 },
  { id: 2, algorithm: "slh-dsa-sha2-192s", key: 48, signature: 16224 },
  { id: 3, algorithm: "ml-dsa-87", key: 2592, signature: 4627 },
  { id: 4, algorithm: "slh-dsa-shake-256s", key: 64, signature: 29792 },
] as const;

export const transferWireSizes = Object.freeze(
  signatureSuites.map(({ key, signature }) => 244 + key + signature),
);

export type Suite = (typeof signatureSuites)[number]["id"];

/** The first ledger height at which new outputs or signatures are refused. */
export interface SuiteRetirement {
  suite: Suite;
  stopReceivingAt: `0x${string}`;
  stopSpendingAt?: `0x${string}`;
}

export function suiteMasksAtHeight(
  spendMask: number,
  receiveMask: number,
  retirements: readonly SuiteRetirement[],
  height: bigint,
) {
  for (const rule of retirements) {
    const bit = 1 << (rule.suite - 1);
    if (height >= BigInt(rule.stopReceivingAt)) receiveMask &= ~bit;
    if (
      rule.stopSpendingAt !== undefined &&
      height >= BigInt(rule.stopSpendingAt)
    )
      spendMask &= ~bit;
  }
  return { spendMask, receiveMask };
}

export function isSuite(id: unknown): id is Suite {
  return signatureSuites.some((suite) => suite.id === id);
}

export function hasTransferHexLength(length: number): boolean {
  return transferWireSizes.some((size) => length === 2 + 2 * size);
}
