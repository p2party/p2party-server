// Cross the announced boundary using the built package and the two public client APIs.
import { test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { JsonRpcProvider } from "ethers";
import { createPublicClient, http, rpcSchema } from "viem";
import {
  freshDatabase,
  throwawayServerUrl,
} from "../../../tests/db/throwawayPostgres";
import {
  genesisFingerprint,
  type LedgerConfig,
} from "../../../src/ledger/config";
import { LedgerStore } from "../../../src/ledger/store";
import { ledgerRpc } from "../../../src/ledger/rpc";
import { openNativeKey } from "../native/wallet.mjs";
import {
  ledgerTransferIds,
  readHandle,
  receiveOwner,
  receiveOwnerV2,
  signOwnershipClaim,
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
const sha256 = process.env.P2PARTY_TEST_V2_SHA256;

test.skipIf(!throwawayServerUrl || !verifier || !executable || !sha256)(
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
      genesisHash: genesisFingerprint(genesis),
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
        upgrade: { ...network, executable: executable!, sha256: sha256! },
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

      const claim = await signOwnershipClaim(network, input, 4n, payer, nonce);
      const claimId = await ethers.send("demos_sendRawTransfer", [claim]);
      const claimReceipt = await viem.request({
        method: "demos_getTransfer",
        params: [claimId],
      });
      expect(claimReceipt?.outputId).toBe(
        ledgerTransferIds(claim, chainId).outputId,
      );
      const upgraded = await viem.request({
        method: "demos_getUnit",
        params: [claimReceipt!.outputId],
      });
      const destination = receiveOwnerV2(chainId, receiver, receiverNonce);
      const payment = await signPaymentV2(
        network,
        upgraded!,
        destination,
        5n,
        14n,
        payer,
        nonce,
      );
      const paymentId = await viem.request({
        method: "demos_sendRawTransfer",
        params: [payment],
      });
      const receipt = await ethers.send("demos_getTransfer", [paymentId]);
      expect(receipt.outputId).toBe(
        ledgerTransferIds(payment, chainId).outputId,
      );
      expect(
        await viem.getBalance({
          address: readHandle(destination),
          blockNumber: 5n,
        }),
      ).toBe(1n);

      const recipient = receiveOwnerV2(chainId, payer, randomBytes(32));
      const received = await ethers.send("demos_getUnit", [receipt.outputId]);
      const onward = await signPaymentV2(
        network,
        received,
        recipient,
        6n,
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
      expect(await ethers.getBalance(readHandle(destination), 6)).toBe(0n);
      expect(
        await viem.getBalance({
          address: readHandle(recipient),
          blockNumber: 6n,
        }),
      ).toBe(1n);
      expect((await writer.head()).height).toBe("0x6");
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
