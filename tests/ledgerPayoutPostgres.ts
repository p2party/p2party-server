import { expect } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openNativeKey } from "../clients/evm/native/wallet.mjs";
import {
  createLedgerTransport,
  ledgerTransferIds,
  payoutOutputId,
  readHandle,
  receiveOwner,
  receiveOwnerV2,
  signPaymentV2,
  signPayout,
  type Hex,
  type LocalSigner,
  type PayoutOutput,
  type Unit,
} from "../clients/evm/src";
import {
  genesisFingerprint,
  ledgerConfig,
  type GenesisUnit,
} from "../src/ledger/config";
import { ledgerBodyLimit, ledgerRpc } from "../src/ledger/rpc";
import { LedgerStore } from "../src/ledger/store";
import { verifyPeer } from "../src/ledger/verifyPeer";
import { freshDatabase } from "./db/throwawayPostgres";

const verifier = process.env.P2PARTY_TEST_LEDGER_VERIFIER,
  worker = process.env.P2PARTY_TEST_V2_WORKER,
  sha = process.env.P2PARTY_TEST_V2_SHA256;
const raw = (s: string) => Buffer.from(s.slice(2), "hex");
const key = () => openNativeKey(1, randomBytes(32));
const id = (): Hex => `0x${randomBytes(64).toString("hex")}`;

export async function checkPayoutPostgres(
  checkClients?: (sample: {
    url: string;
    chainId: Hex;
    rpcChainId: number;
    wire: Hex;
    id: Hex;
    lastUnit: Hex;
  }) => Promise<void>,
) {
  const db = await freshDatabase([]),
    copy = await freshDatabase([]);
  const dir = mkdtempSync(join(tmpdir(), "p2party-funded-genesis-"));
  const payerKey = key(),
    lastKey = key();
  const payer: LocalSigner = { ...payerKey, suite: 1 },
    last: LocalSigner = { ...lastKey, suite: 1 };
  const chainId: Hex = `0x${randomBytes(32).toString("hex")}`,
    nonce = randomBytes(32),
    lastNonce = randomBytes(32);
  const source = receiveOwner(payer, nonce);
  const reserveNonce = randomBytes(32);
  const reserve: Unit = {
    ...receiveOwnerV2(chainId, payer, reserveNonce),
    id: id(),
    weight: "0x4",
    createdHeight: "0x0",
    spentHeight: null,
  };
  const input: Unit = {
    ...source,
    id: id(),
    weight: "0x400",
    createdHeight: "0x0",
    spentHeight: null,
  };
  const units: GenesisUnit[] = [
    { ...source, id: input.id, weight: input.weight },
    {
      suite: reserve.suite,
      commitment: reserve.commitment,
      id: reserve.id,
      weight: reserve.weight,
    },
  ].sort((a, b) => a.id.localeCompare(b.id));
  const file = join(dir, "genesis.json"),
    rpcChainId = 20261130;
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      chainId,
      rpcChainId,
      spendSuites: [1, 2],
      receiveSuites: [1, 2],
      units,
    }),
  );
  const pin = genesisFingerprint({
    chainId,
    rpcChainId,
    spendMask: 3,
    receiveMask: 3,
    units,
  });
  const env = {
    LEDGER_ENABLED: "true",
    LEDGER_CHAIN_ID: chainId,
    LEDGER_GENESIS_FILE: file,
    LEDGER_VERIFIER: verifier,
    LEDGER_V2_WORKER: worker,
    LEDGER_V2_SHA256: sha,
    LEDGER_V2_ACTIVATION_HEIGHT: "1",
    LEDGER_PAYOUT_GENESIS_SHA256: pin,
  };
  expect(() =>
    ledgerConfig({ ...env, LEDGER_PAYOUT_GENESIS_SHA256: "0".repeat(64) }),
  ).toThrow();
  const config = ledgerConfig(env)!;
  const network = {
    ...config.upgrade!,
    payoutHeight: config.upgrade!.payoutHeight!,
  };
  const writer = new LedgerStore(config, db.url),
    replica = new LedgerStore(config, copy.url);
  const rpc = ledgerRpc(writer);
  let wrongReceiptCount = false;
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: ledgerBodyLimit(config),
    fetch: async (req) => {
      const response = await rpc(req);
      if (!wrongReceiptCount) return response;
      const data = await response.json();
      if (data.result?.outputCount) data.result.outputCount--;
      return Response.json(data);
    },
  });
  try {
    await writer.initialize();
    await replica.initialize("replica");
    const client = await createLedgerTransport({
      url: http.url.href,
      chainId,
      rpcChainId,
    });
    const call = (method: string, ...params: unknown[]) =>
      client.request({ method, params });
    const submit = (wire: Hex) => call("demos_sendRawTransfer", wire);
    expect(await call("demos_getProtocol")).toMatchObject({
      payoutHeight: "0x1",
      maxPayoutOutputs: 1024,
    });
    const outputs: PayoutOutput[] = [],
      distinctKeys = new Set<string>();
    for (let i = 0; i < 1024; i++) {
      const recipient = i === 1023 ? lastKey : key();
      const opening = i === 1023 ? lastNonce : randomBytes(32);
      outputs.push({
        ...receiveOwnerV2(
          chainId,
          { suite: 1, publicKey: recipient.publicKey },
          opening,
        ),
        weight: 1n,
      });
      distinctKeys.add(
        createHash("sha256").update(recipient.publicKey).digest("hex"),
      );
      if (i !== 1023) recipient.lock();
    }
    expect(distinctKeys.size).toBe(1024);
    const sign = (list: PayoutOutput[]) =>
      signPayout(network, input, list, 1n, 64n, payer, nonce);
    // A valid signature and a collision with an existing unit on the last database row.
    const colliding = [...outputs.slice(0, -1), { ...reserve, weight: 1n }];
    await expect(submit(await sign(colliding))).rejects.toThrow(
      "Transfer rejected",
    );
    expect(await writer.head()).toMatchObject({ height: "0x0" });
    expect((await writer.unit(raw(input.id)))?.spentHeight).toBeNull();
    expect(
      (
        await db.client.query(
          "SELECT count(*)::int AS n FROM p2party_ledger.units",
        )
      ).rows[0].n,
    ).toBe(2);
    const wire = await sign(outputs);
    expect(raw(wire).length).toBe(81224);
    const corrupt = raw(wire),
      lastCommitmentByte = 187 + payer.publicKey.length + 1023 * 74 + 65;
    corrupt[lastCommitmentByte] ^= 1;
    await expect(submit(`0x${corrupt.toString("hex")}`)).rejects.toThrow(
      "Transfer rejected",
    );
    const otherGenesis = await signPayout(
      { ...network, genesisHash: `0x${"ab".repeat(32)}` },
      input,
      outputs,
      1n,
      64n,
      payer,
      nonce,
    );
    await expect(submit(otherGenesis)).rejects.toThrow("Transfer rejected");
    const started = performance.now();
    const accepted = await submit(wire);
    const commitMs = performance.now() - started;
    expect(await submit(wire)).toBe(accepted);
    const receipt = await call("demos_getTransferByHeight", "0x1");
    expect(receipt).toMatchObject({
      id: accepted,
      outputId: payoutOutputId(accepted, 0),
      outputCount: 1024,
    });
    expect(ledgerTransferIds(wire, chainId).id).toBe(accepted);
    const stored = await db.client.query(
      "SELECT id,commitment,weight FROM p2party_ledger.units WHERE created=1",
    );
    const byId = new Map(stored.rows.map((r) => [r.id.toString("hex"), r]));
    expect(byId.size).toBe(1024);
    for (let i = 0; i < outputs.length; i++) {
      const row = byId.get(payoutOutputId(accepted, i).slice(2));
      expect(row.commitment.toString("hex")).toBe(
        outputs[i]!.commitment.slice(2),
      );
      expect(row.weight).toBe("1");
    }
    wrongReceiptCount = true;
    await expect(verifyPeer(replica, http.url.href, 1n)).rejects.toThrow();
    expect(await replica.head()).toMatchObject({ height: "0x0" });
    wrongReceiptCount = false;
    const replayStart = performance.now();
    await verifyPeer(replica, http.url.href, 1n);
    const replayMs = performance.now() - replayStart;
    expect(await replica.transfer(1n)).toEqual(receipt);
    const lastId = payoutOutputId(accepted, 1023);
    if (checkClients)
      await checkClients({
        url: http.url.href,
        chainId,
        rpcChainId,
        wire,
        id: accepted,
        lastUnit: lastId,
      });
    const received = (await call("demos_getUnit", lastId)) as Unit;
    expect(
      await call("demos_listUnspent", 1, outputs[1023]!.commitment, 1),
    ).toEqual([received]);
    expect(
      await call("eth_getBalance", readHandle(outputs[1023]!), "latest"),
    ).toBe("0x1");
    const next = receiveOwnerV2(chainId, last, randomBytes(32));
    const ordinary = await signPaymentV2(
      network,
      received,
      next,
      2n,
      64n,
      last,
      lastNonce,
    );
    const competing = await signPayout(
      network,
      received,
      [{ ...next, weight: 1n }],
      2n,
      64n,
      last,
      lastNonce,
    );
    const race = await Promise.allSettled([
      submit(ordinary),
      submit(competing),
    ]);
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await submit(wire)).toBe(accepted);
    await verifyPeer(replica, http.url.href, 2n);
    expect(await replica.unit(raw(lastId))).toEqual(
      await writer.unit(raw(lastId)),
    );
    expect((await writer.unit(raw(lastId)))?.spentHeight).toBe("0x2");
    const changeNonce = randomBytes(32);
    const split = await signPayout(
      network,
      reserve,
      [
        { ...receiveOwnerV2(chainId, payer, changeNonce), weight: 3n },
        { ...receiveOwnerV2(chainId, last, randomBytes(32)), weight: 1n },
      ],
      3n,
      64n,
      payer,
      reserveNonce,
    );
    const splitId = await submit(split);
    const change = (await call(
      "demos_getUnit",
      payoutOutputId(splitId, 0),
    )) as Unit;
    expect(change.weight).toBe("0x3");
    const onward = await signPayout(
      network,
      change,
      [{ ...receiveOwnerV2(chainId, last, randomBytes(32)), weight: 3n }],
      4n,
      64n,
      payer,
      changeNonce,
    );
    await submit(onward);
    await verifyPeer(replica, http.url.href, 4n);
    expect((await replica.unit(raw(change.id)))?.spentHeight).toBe("0x4");
    expect(
      (
        await db.client.query(
          "SELECT sum(weight)::text AS supply FROM p2party_ledger.units WHERE spent IS NULL",
        )
      ).rows[0].supply,
    ).toBe("1028");
    if (process.env.P2PARTY_REPORT_PAYOUT === "1")
      console.log(
        JSON.stringify({
          recipients: 1024,
          wireBytes: 81224,
          loopbackCommitMs: commitMs,
          replicaReplayMs: replayMs,
        }),
      );
  } finally {
    await http.stop(true);
    await Promise.all([writer.close(), replica.close()]);
    await Promise.all([db.drop(), copy.drop()]);
    payerKey.lock();
    lastKey.lock();
    rmSync(dir, { recursive: true, force: true });
  }
}
