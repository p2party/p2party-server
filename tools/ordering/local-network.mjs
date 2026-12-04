import { fixtureGenesisEnv } from "../fixtures/ledgerGenesis.ts";
// Synthetic stake and loopback port allocation shared by the local operators and tests.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { nodeSigner } from "../../clients/evm/src/node.ts";
import { receiveOwner } from "../../clients/evm/src/wire.ts";
import { ledgerConfig } from "../../src/ledger/config.ts";
import { operatorId } from "../checkpoint-crypto.mjs";
import { buildStakeEpoch, signStakeBond } from "./stake-epoch.ts";

export async function createLocalNetwork(
  dir,
  bin,
  chainId,
  paymentUnits,
  terms,
) {
  const ops = Array.from({ length: 4 }, () =>
    generateKeyPairSync("ml-dsa-65"),
  ).sort((a, b) =>
    operatorId(a.publicKey).localeCompare(operatorId(b.publicKey)),
  );
  const owners = ops.map((_, i) => {
    const privateKey = generateKeyPairSync("ml-dsa-65").privateKey;
    const key = nodeSigner(privateKey);
    const nonce = randomBytes(32);
    const unit = {
      ...receiveOwner(key, nonce),
      id: "0x" + randomBytes(64).toString("hex"),
      weight: i === 3 ? "0x2" : "0x4",
    };
    return { key, privateKey, nonce, unit, reclaimNonce: randomBytes(32) };
  });
  const genesis = join(dir, "genesis.json");
  writeFileSync(
    genesis,
    JSON.stringify({
      version: 1,
      chainId: chainId,
      rpcChainId: 123,
      spendSuites: [1, 2],
      receiveSuites: [1, 2],
      units: [...owners.map((o) => o.unit), ...paymentUnits],
    }),
    { mode: 0o600, flag: "wx" },
  );
  const source = ledgerConfig({
    LEDGER_ENABLED: "true",
    LEDGER_CHAIN_ID: chainId,
    ...fixtureGenesisEnv(genesis),
    LEDGER_GENESIS_FILE: genesis,
    LEDGER_VERIFIER: join(bin, "demos-ledger-verify"),
  });
  const network = {
    chainId: chainId,
    genesisHash: "0x" + source.genesisHash,
  };
  const bonds = await Promise.all(
    owners.map((o, i) =>
      signStakeBond(
        network,
        terms,
        ops[i].publicKey.export({ format: "pem", type: "spki" }),
        { ...o.unit, createdHeight: "0x0", spentHeight: null },
        o.key,
        o.nonce,
        o.reclaimNonce,
      ),
    ),
  );
  const manifest = { ...terms, bonds };
  const epoch = await buildStakeEpoch(source, bin, manifest);
  const sockets = await Promise.all(
    ops.map(async () => {
      const s = createServer();
      s.listen(0, "127.0.0.1");
      await once(s, "listening");
      return s;
    }),
  );
  const ports = sockets.map((s) => s.address().port);
  await Promise.all(
    sockets.map((s) => new Promise((resolve) => s.close(resolve))),
  );
  return {
    source,
    genesis,
    network,
    epoch,
    ops,
    owners,
    bonds,
    manifest,
    ports,
  };
}
