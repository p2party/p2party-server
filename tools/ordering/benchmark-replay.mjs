import { fixtureGenesisEnv } from "../fixtures/ledgerGenesis.ts";
// Time one growing history against cold replay of the identical signed wires.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { nodeSigner } from "../../clients/evm/src/node.ts";
import {
  receiveOwner,
  signTransfer,
  transferIds,
} from "../../clients/evm/src/wire.ts";
import { ledgerConfig } from "../../src/ledger/config.ts";
import { createOrderedLedger } from "./native-replay.ts";

const prefixSize = 256,
  added = 16,
  pairs = 6;
assert(
  process.env.P2PARTY_NATIVE_BIN,
  "Set P2PARTY_NATIVE_BIN to the pinned native build",
);
const bin = resolve(process.env.P2PARTY_NATIVE_BIN);
const dir = mkdtempSync(join(tmpdir(), "p2party-replay-study-"));
try {
  const key = nodeSigner(generateKeyPairSync("ml-dsa-65").privateKey);
  const chainId = "0x" + randomBytes(32).toString("hex");
  const units = [],
    wires = [];
  for (let i = 0; i < prefixSize + added; i++) {
    const nonce = randomBytes(32);
    const unit = {
      ...receiveOwner(key, nonce),
      id: "0x" + randomBytes(64).toString("hex"),
      weight: "0x1",
    };
    units.push(unit);
    wires.push(
      await signTransfer(
        {
          chainId,
          input: { ...unit, createdHeight: "0x0", spentHeight: null },
          recipient: receiveOwner(key, randomBytes(32)),
          expiryHeight: 0n,
        },
        key,
        nonce,
      ),
    );
  }
  const genesis = join(dir, "genesis.json");
  writeFileSync(
    genesis,
    JSON.stringify({
      version: 1,
      chainId,
      rpcChainId: 123,
      spendSuites: [1],
      receiveSuites: [1],
      units,
    }),
    { mode: 0o600 },
  );
  const config = ledgerConfig({
    LEDGER_ENABLED: "true",
    LEDGER_CHAIN_ID: chainId,
    ...fixtureGenesisEnv(genesis),
    LEDGER_GENESIS_FILE: genesis,
    LEDGER_VERIFIER: join(bin, "demos-ledger-verify"),
  });
  const network = { chainId, genesisHash: "0x" + config.genesisHash };
  const prefix = wires.slice(0, prefixSize);
  const last = transferIds(wires.at(-1), chainId);
  let reference;
  for (let pair = 1; pair <= pairs; pair++) {
    for (const mode of pair % 2
      ? ["cold", "extension"]
      : ["extension", "cold"]) {
      const ledger = createOrderedLedger(config, network, bin);
      if (mode === "extension") await ledger.snapshot(prefix);
      const start = performance.now();
      const snapshot = await ledger.snapshot(wires);
      const elapsedMs = performance.now() - start;
      assert.equal(snapshot.acceptedWires().length, wires.length);
      const result = {
        roots: snapshot.roots,
        receipt: snapshot.receipt(last.id),
        proof: snapshot.prove(last.outputId),
      };
      if (reference) assert.deepEqual(result, reference);
      else reference = result;
      console.log(JSON.stringify({ pair, mode, prefixSize, added, elapsedMs }));
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
