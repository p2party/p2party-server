import { fixtureGenesis } from "../../../tools/fixtures/ledgerGenesis.ts";
// Cross the announced boundary using the built package and the two public client APIs.
import { test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { BrowserProvider, JsonRpcProvider } from "ethers";
import { checkPayoutPostgres } from "../../../tests/ledgerPayoutPostgres";
import { createPublicClient, http, rpcSchema } from "viem";
import {
  freshDatabase,
  throwawayServerUrl,
} from "../../../tests/db/throwawayPostgres";
import { type LedgerConfig } from "../../../src/ledger/config";
import { LedgerStore } from "../../../src/ledger/store";
import { ledgerRpc } from "../../../src/ledger/rpc";
import { openNativeKey } from "../native/wallet.mjs";
import {
  createLedgerTransport,
  ledgerTransferIds,
  readHandle,
  receiveOwner,
  receiveOwnerV2,
  signPaymentV2,
  signTransfer,
  testnet1Upgrade,
  type Hex,
  type LocalSigner,
  type NativeRpcSchema,
  type Unit,
} from "../dist/index.js";

const verifier = process.env.P2PARTY_TEST_LEDGER_VERIFIER;
const executable = process.env.P2PARTY_TEST_V2_WORKER;
const sha512 = process.env.P2PARTY_TEST_V2_SHA512;

test.skipIf(!throwawayServerUrl || !verifier || !executable || !sha512)(
  "ethers and viem recover a 1,024-output receipt and its last credit",
  () =>
    checkPayoutPostgres(
      async ({ url, chainId, rpcChainId, wire, id, lastUnit }) => {
        const ethers = new BrowserProvider(
          await createLedgerTransport({ url, chainId, rpcChainId }),
        );
        const viem = createPublicClient({
          transport: http(url),
          rpcSchema: rpcSchema<NativeRpcSchema>(),
        });
        try {
          expect(await ethers.send("demos_sendRawTransfer", [wire])).toBe(id);
          expect(
            await viem.request({
              method: "demos_sendRawTransfer",
              params: [wire],
            }),
          ).toBe(id);
          const receipt = await ethers.send("demos_getTransfer", [id]);
          expect(receipt.outputCount).toBe(1024);
          expect(
            await viem.request({
              method: "demos_getTransferByHeight",
              params: ["0x1"],
            }),
          ).toEqual(receipt);
          expect(
            await viem.request({ method: "demos_getUnit", params: [lastUnit] }),
          ).toMatchObject({ id: lastUnit, weight: "0x1" });
        } finally {
          ethers.destroy();
        }
      },
    ),
  60000,
);

test.skipIf(!throwawayServerUrl || !verifier || !executable || !sha512)(
  "ethers and viem submit and recover format-2 payments through the HTTP validator",
  async () => {
    const db = await freshDatabase([]);
    const payerKey = openNativeKey(1, randomBytes(32));
    const receiverKey = openNativeKey(2, randomBytes(72));
    const payer: LocalSigner = { ...payerKey, suite: 1 };
    const receiver: LocalSigner = { ...receiverKey, suite: 2 };
    const receiverNonce = randomBytes(32);
    let nonce = randomBytes(32);
    const chainId = testnet1Upgrade.chainId;
    let input: Unit = {
      ...receiveOwner(payer, nonce),
      id: `0x${randomBytes(64).toString("hex")}`,
      weight: "0x1",
      createdHeight: "0x0",
      spentHeight: null,
    };
    const genesis = {
      chainId,
      rpcChainId: 1234,
      spendMask: 3,
      receiveMask: 3,
      units: [input],
    };
    const config: LedgerConfig = {
      ...genesis,
      publishedGenesis: fixtureGenesis(genesis),
      genesisHash: fixtureGenesis(genesis).id,
      verifier: verifier!,
      corsOrigins: [],
    };
    const network = {
      ...testnet1Upgrade,
      genesisHash: `0x${config.genesisHash}` as Hex,
    };
    const previous = new LedgerStore(config, db.url);
    const writer = new LedgerStore(
      {
        ...config,
        upgrade: { ...network, executable: executable!, sha512: sha512! },
      },
      db.url,
    );
    let listener: ReturnType<typeof Bun.serve> | undefined;
    let ethers: JsonRpcProvider | undefined;
    try {
      await previous.initialize();
      for (let h = 1n; h <= 3n; h++) {
        const next = randomBytes(32);
        const recipient = receiveOwner(payer, next);
        const wire = await signTransfer(
          { chainId, input, recipient, expiryHeight: 9n },
          payer,
          nonce,
        );
        await previous.submit(Buffer.from(wire.slice(2), "hex"));
        const receipt = (await previous.transfer(h))!;
        input = {
          ...input,
          ...recipient,
          id: receipt.outputId as Hex,
          createdHeight: receipt.height as Hex,
        };
        nonce = next;
      }
      await writer.initialize();
      const handle = ledgerRpc(writer);
      listener = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) => handle(request, "local-wallet"),
      });
      const url = new URL("/rpc", listener.url).href;
      ethers = new JsonRpcProvider(url, undefined, {
        cacheTimeout: -1,
        batchMaxCount: 1,
      });
      const viem = createPublicClient({
        transport: http(url, { retryCount: 0 }),
        cacheTime: 0,
        rpcSchema: rpcSchema<NativeRpcSchema>(),
      });
      expect(await ethers.send("demos_getProtocol", [])).toEqual(network);

      // Both wallets can be offline at the boundary, with a receive request
      // issued under the older commitment derivation.
      const destination = receiveOwner(receiver, receiverNonce);
      expect(await ethers.getBalance(readHandle(input), 3)).toBe(1n);
      await expect(
        signPaymentV2(
          network,
          input,
          destination,
          4n,
          14n,
          payer,
          randomBytes(32),
        ),
      ).rejects.toThrow();
      await expect(
        signPaymentV2(
          { ...network, directSpendHeight: "0x6" },
          input,
          destination,
          4n,
          14n,
          payer,
          nonce,
        ),
      ).rejects.toThrow();
      const payment = await signPaymentV2(
        network,
        input,
        destination,
        4n,
        14n,
        payer,
        nonce,
      );
      const tampered =
        payment.slice(0, -2) + (payment.endsWith("00") ? "01" : "00");
      await expect(
        ethers.send("demos_sendRawTransfer", [tampered]),
      ).rejects.toThrow();
      expect((await writer.head()).height).toBe("0x3");
      const paymentId = await viem.request({
        method: "demos_sendRawTransfer",
        params: [payment],
      });
      const receipt = await ethers.send("demos_getTransfer", [paymentId]);
      expect(receipt.height).toBe("0x4");
      expect(receipt.inputId).toBe(input.id);
      expect(receipt.outputId).toBe(
        ledgerTransferIds(payment, chainId).outputId,
      );
      expect(
        await viem.getBalance({
          address: readHandle(destination),
          blockNumber: 4n,
        }),
      ).toBe(1n);

      const recipient = receiveOwnerV2(chainId, payer, randomBytes(32));
      const received = await ethers.send("demos_getUnit", [receipt.outputId]);
      const onward = await signPaymentV2(
        network,
        received,
        recipient,
        5n,
        14n,
        receiver,
        receiverNonce,
      );
      const onwardId = await ethers.send("demos_sendRawTransfer", [onward]);
      expect(
        await viem.request({
          method: "demos_sendRawTransfer",
          params: [onward],
        }),
      ).toBe(onwardId);
      expect(await ethers.getBalance(readHandle(destination), 5)).toBe(0n);
      expect(
        await viem.getBalance({
          address: readHandle(recipient),
          blockNumber: 5n,
        }),
      ).toBe(1n);
      expect((await writer.head()).height).toBe("0x5");
    } finally {
      ethers?.destroy();
      listener?.stop(true);
      payerKey.lock();
      receiverKey.lock();
      await Promise.all([previous.close(), writer.close()]);
      await db.drop();
    }
  },
  60000,
);
