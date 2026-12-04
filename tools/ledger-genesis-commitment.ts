import {
  genesisCommitment,
  readGenesisConfiguration,
} from "../src/ledger/config";

const [file, ...extra] = process.argv.slice(2);
if (!file || extra.length)
  throw Error("Usage: bun tools/ledger-genesis-commitment.ts GENESIS.json");
console.log(genesisCommitment(readGenesisConfiguration(file)));
