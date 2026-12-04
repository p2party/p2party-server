// Disposable published-identity stand-ins for local ledger tests and research
// fixtures. Production requires the actual historical ID from a trusted source.
import {
  genesisCommitment,
  readGenesisConfiguration,
} from "../../src/ledger/config";

export function fixtureGenesis(
  config: Parameters<typeof genesisCommitment>[0],
) {
  const configSha512 = genesisCommitment(config);
  return { configSha512, id: configSha512.slice(0, 64) };
}
export function fixtureGenesisEnv(file: string) {
  const { configSha512, id } = fixtureGenesis(readGenesisConfiguration(file));
  return {
    LEDGER_PUBLISHED_GENESIS_CONFIG_SHA512: configSha512,
    LEDGER_PUBLISHED_GENESIS_ID: id,
  };
}
