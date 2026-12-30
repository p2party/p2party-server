import { fixtureGenesis } from "../tools/fixtures/ledgerGenesis.ts";
import { expect, test } from "bun:test";
import { PAYOUT_BYTE_BUDGET } from "../clients/evm/src/payout";
import { registerPayoutCodecTests } from "./ledgerPayoutCodec";
import { checkPayoutPostgres } from "./ledgerPayoutPostgres";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { freshDatabase, throwawayServerUrl } from "./db/throwawayPostgres";
import { openNativeKey } from "../clients/evm/native/wallet.mjs";
import {
  hex,
  receiveOwner,
  signTransfer,
  type Hex,
  type LocalSigner,
  type Unit,
} from "../clients/evm/src/wire";
import {
  ledgerTransferIds,
  receiveOwnerV2,
  signOwnershipClaim,
  signPaymentV2,
  testnet1Upgrade,
} from "../clients/evm/src/upgrade";
import { ledgerConfig, type LedgerConfig } from "../src/ledger/config";
import { LedgerStore } from "../src/ledger/store";
import { validateUpgrade } from "../src/ledger/v2/upgrade";
import type { VerifierPool } from "../src/ledger/v2/verifierPool";

registerPayoutCodecTests();

const verifier = process.env.P2PARTY_TEST_LEDGER_VERIFIER,
  executable = process.env.P2PARTY_TEST_V2_WORKER,
  sha512 = process.env.P2PARTY_TEST_V2_SHA512;
const check = test.skipIf(
  !throwawayServerUrl || !verifier || !executable || !sha512,
);
const raw = (wire: string) => Buffer.from(wire.slice(2), "hex");
check(
  "one signed HTTP payout creates 1,024 spendable credits, rolls back a late conflict and replays on PostgreSQL",
  () => checkPayoutPostgres(),
  60000,
);
check(
  "a genesis-pinned byte budget permits 1,697 spendable recipients and independently replays their payment",
  () => checkPayoutPostgres(undefined, PAYOUT_BYTE_BUDGET),
  60000,
);
check(
  "an in-place upgrade preserves the old receipts, verifies possession, and serializes claim and payment races",
  async () => {
    const db = await freshDatabase([]),
      replica = await freshDatabase([]);
    const key = openNativeKey(1, randomBytes(32)),
      other = openNativeKey(2, randomBytes(72));
    const signer = { ...key, suite: 1 } as LocalSigner,
      receiver = { ...other, suite: 2 } as LocalSigner;
    const chainId = testnet1Upgrade.chainId;
    let nonce = randomBytes(32);
    let unit: Unit = {
      ...receiveOwner(signer, nonce),
      id: hex(randomBytes(64)),
      weight: "0x1",
      createdHeight: "0x0",
      spentHeight: null,
    };
    const base = {
      chainId,
      rpcChainId: 1234,
      spendMask: 3,
      receiveMask: 3,
      units: [unit],
    };
    const config: LedgerConfig = {
      ...base,
      publishedGenesis: fixtureGenesis(base),
      genesisHash: fixtureGenesis(base).id,
      verifier: verifier!,
      corsOrigins: [],
    };
    const network = {
      ...testnet1Upgrade,
      genesisHash: ("0x" + config.genesisHash) as Hex,
    };
    const active = {
      ...config,
      upgrade: { ...network, executable: executable!, sha512: sha512! },
    };
    const old = new LedgerStore(config, db.url),
      priorRelease = new LedgerStore(
        {
          ...active,
          upgrade: { ...active.upgrade, directSpendHeight: undefined },
        },
        db.url,
      ),
      writer = new LedgerStore(active, db.url),
      follower = new LedgerStore(active, replica.url);
    try {
      await old.initialize();
      const prefix = [];
      for (let h = 1; h <= 3; h++) {
        const next = randomBytes(32),
          dest = receiveOwner(signer, next);
        const w = await signTransfer(
          { chainId, input: unit, recipient: dest, expiryHeight: 10n },
          signer,
          nonce,
        );
        await old.submit(raw(w));
        const receipt = (await old.transfer(BigInt(h)))!;
        prefix.push(receipt);
        nonce = next;
        unit = {
          ...unit,
          ...dest,
          id: receipt.outputId as Hex,
          createdHeight: ("0x" + h) as Hex,
        };
      }
      await priorRelease.initialize();
      await writer.initialize();
      await writer.initialize();
      await expect(priorRelease.initialize()).rejects.toThrow(
        "direct payment height",
      );
      await follower.initialize("replica");
      for (const item of prefix) {
        expect(await writer.transfer(BigInt(item.height))).toEqual(item);
        expect(await writer.submit(raw(item.wire))).toBe(item.id);
        expect(await follower.submit(raw(item.wire))).toBe(item.id);
      }
      const legacy = await signTransfer(
        {
          chainId,
          input: unit,
          recipient: receiveOwner(signer, randomBytes(32)),
          expiryHeight: 8n,
        },
        signer,
        nonce,
      );
      await expect(writer.submit(raw(legacy))).rejects.toThrow();
      await expect(old.submit(raw(legacy))).rejects.toThrow();
      await expect(
        signOwnershipClaim(network, unit, 4n, receiver, nonce),
      ).rejects.toThrow();
      // A valid native signature for a different stored owner cannot spend this ID.
      const otherNonce = randomBytes(32);
      const differentOwner = { ...unit, ...receiveOwner(signer, otherNonce) };
      const foreignPayment = await signPaymentV2(
        network,
        differentOwner,
        receiveOwnerV2(chainId, receiver, randomBytes(32)),
        4n,
        12n,
        signer,
        otherNonce,
      );
      await expect(writer.submit(raw(foreignPayment))).rejects.toThrow();
      const claim = await signOwnershipClaim(network, unit, 4n, signer, nonce);
      const bad = raw(claim);
      bad[bad.length - 1] ^= 1;
      await expect(writer.submit(bad)).rejects.toThrow();
      const wrongNetwork = await signOwnershipClaim(
        { ...network, genesisHash: hex(randomBytes(32)) },
        unit,
        4n,
        signer,
        nonce,
      );
      await expect(writer.submit(raw(wrongNetwork))).rejects.toThrow();
      expect((await writer.head()).height).toBe("0x3");
      const [first, retry] = await Promise.all([
        writer.submit(raw(claim)),
        writer.submit(raw(claim)),
      ]);
      expect(first).toBe(retry);
      expect(first).toBe(ledgerTransferIds(claim, chainId).id);
      expect(await follower.submit(raw(claim))).toBe(first);
      const owned = (await writer.unit(
        raw(ledgerTransferIds(claim, chainId).outputId),
      )) as Unit;
      expect(owned.commitment).toBe(
        receiveOwnerV2(chainId, signer, nonce).commitment,
      );
      const competing = await Promise.all(
        [randomBytes(32), randomBytes(32)].map((n) =>
          signPaymentV2(
            network,
            owned,
            receiveOwnerV2(chainId, receiver, n),
            5n,
            10n,
            signer,
            nonce,
          ),
        ),
      );
      // A refused transfer is permanent. A verifier that accepted the same
      // bytes but returned inconsistent IDs cannot establish a refusal.
      const validate = (checkMove: VerifierPool["checkMove"]) =>
        validateUpgrade(
          config,
          network,
          {
            checkMove,
            verifySignature: async () => false,
            close: async () => {},
          },
          5n,
          {
            id: raw(owned.id),
            suite: owned.suite,
            commitment: raw(owned.commitment),
            weight: "1",
            created: "4",
            spent: null,
          },
          raw(competing[0]),
        );
      await expect(
        validate(async () => ({ status: "rejected", code: 1 })),
      ).rejects.toHaveProperty("code", -32010);
      await expect(
        validate(async () => ({
          status: "accepted",
          moveId: "00".repeat(64),
          outputIds: [],
          witnessHash: "00".repeat(64),
        })),
      ).rejects.toHaveProperty("code", -32005);
      await expect(
        validate(async () => {
          throw Error("worker unavailable");
        }),
      ).rejects.toHaveProperty("code", -32005);
      const results = await Promise.allSettled(
        competing.map((w) => writer.submit(raw(w))),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const payment = (await writer.transfer(5n))!;
      expect(await follower.submit(raw(payment.wire))).toBe(payment.id);
      expect(await follower.transfer(5n)).toEqual(payment);
      expect(
        (
          await db.client.query(
            "SELECT sum(weight)::text AS supply FROM p2party_ledger.units WHERE spent IS NULL",
          )
        ).rows[0].supply,
      ).toBe("1");
      await expect(old.initialize()).rejects.toThrow("stored ledger upgrade");
      // This history also followed the older self-claim policy. A database
      // still carrying that policy cannot install an activation in its past.
      await db.client.query(
        "UPDATE p2party_ledger.protocol_upgrade SET direct_spend_height=NULL WHERE singleton",
      );
      await expect(writer.initialize()).rejects.toThrow("retroactively");
      expect((await writer.head()).height).toBe("0x5");
    } finally {
      key.lock();
      other.lock();
      await Promise.all([
        old.close(),
        priorRelease.close(),
        writer.close(),
        follower.close(),
      ]);
      await Promise.all([db.drop(), replica.drop()]);
    }
  },
  60000,
);

const original = new URL(
  "./fixtures/ledger-testnet1-height-3.json",
  import.meta.url,
);
check(
  "replay the public Testnet 1 prefix exactly across its height-four activation",
  async () => {
    const db = await freshDatabase([]);
    const config = ledgerConfig({
      LEDGER_ENABLED: "true",
      LEDGER_CHAIN_ID: testnet1Upgrade.chainId,
      LEDGER_GENESIS_FILE: resolve("deploy/testnet/genesis.json"),
      LEDGER_VERIFIER: verifier,
      LEDGER_V2_ACTIVATION_HEIGHT: "4",
      LEDGER_V2_WORKER: executable,
      LEDGER_V2_SHA512: sha512,
    })!;
    const store = new LedgerStore(config, db.url);
    try {
      await store.initialize();
      const receipts = JSON.parse(readFileSync(original, "utf8"));
      for (let h = 1; h <= 3; h++) {
        const item = receipts.find((v: { id: number }) => v.id === h).result;
        expect(await store.submit(raw(item.wire))).toBe(item.id);
        expect(await store.transfer(BigInt(h))).toEqual(item);
      }
      expect((await store.head()).height).toBe("0x3");
      expect(
        (
          await db.client.query(
            "SELECT sum(weight)::text AS supply FROM p2party_ledger.units WHERE spent IS NULL",
          )
        ).rows[0].supply,
      ).toBe("128");
    } finally {
      await store.close();
      await db.drop();
    }
  },
  30000,
);
