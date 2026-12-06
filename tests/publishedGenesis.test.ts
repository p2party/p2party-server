import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { testnet1Upgrade } from "../clients/evm/src/upgrade";
import {
  genesisCommitment,
  genesisFingerprint,
  readGenesisConfiguration,
} from "../src/ledger/config";

test("the public testnet fixture preserves its published identity and refuses inconsistent pins", () => {
  const config = readGenesisConfiguration(
    resolve("deploy/testnet/genesis.json"),
  );
  const sha512 = genesisCommitment(config),
    id = testnet1Upgrade.genesisHash.slice(2);
  expect(sha512).toBe(
    "6dfa1b0d27901e19d47ed8c4c56cbaa0c7bbcdd9f2b52130345fafb81bdfff7f8c737f1b6b84e3bd9ef2cf7508a0c23dacd129d59a0d1fd2966acb3024c14205",
  );
  expect(genesisFingerprint(config)).toBe(id);
  expect(() => genesisFingerprint({ ...config, rpcChainId: 123 })).toThrow(
    "trusted pin",
  );
  expect(() =>
    genesisFingerprint({
      ...config,
      publishedGenesis: { configSha512: sha512, id: "a".repeat(64) },
    }),
  ).toThrow("trusted pin");
  const other = { ...config, chainId: "0x" + "01".repeat(32) };
  expect(() => genesisFingerprint(other)).toThrow(
    "LEDGER_PUBLISHED_GENESIS_ID",
  );
  const reference = {
    id: "ab".repeat(32),
    configSha512: genesisCommitment(other),
  };
  expect(genesisFingerprint({ ...other, publishedGenesis: reference })).toBe(
    reference.id,
  );
  expect(() =>
    genesisFingerprint({ ...other, publishedGenesis: { ...reference, id } }),
  ).toThrow("trusted pin");
  expect(() =>
    genesisFingerprint({
      ...other,
      rpcChainId: 123,
      publishedGenesis: reference,
    }),
  ).toThrow("trusted pin");
});
