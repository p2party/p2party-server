import { hasTransferHexLength } from "../../clients/evm/src/suites.ts";
import { hasUpgradeHexLength } from "../../clients/evm/src/upgrade";
import { isPayoutHex } from "../../clients/evm/src/payout";
import { isDeepStrictEqual } from "node:util";
import { bytes, hexQuantity, quantity, RpcError } from "./config";
import { ledgerProtocol } from "./rpc";
import type { LedgerStore } from "./store";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a JSON object from the peer");
  return value as Record<string, unknown>;
}

// The configured ordering peer must be on loopback. Each response
// is capped while streaming, including when no Content-Length is supplied.
export function peerUrl(endpoint: string) {
  const url = new URL(endpoint);
  if (
    !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("Supply the local peer's loopback RPC URL");
  return url;
}

export function localPeer(endpoint: string, receiptLimit: number) {
  const url = peerUrl(endpoint);
  let id = 0;
  return async (
    method: string,
    params: string[] = [],
    signal?: AbortSignal,
  ) => {
    const requestId = ++id;
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
      redirect: "error",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
        : AbortSignal.timeout(5000),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error("Peer RPC unavailable");
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > receiptLimit)
          throw new Error("Peer RPC response exceeds the receipt limit");
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    const result = object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (
      result.id !== requestId ||
      result.jsonrpc !== "2.0" ||
      Object.hasOwn(result, "result") === Object.hasOwn(result, "error")
    )
      throw new Error("Invalid peer RPC response");
    if (Object.hasOwn(result, "error")) {
      const error = object(result.error);
      if (method === "demos_sendRawTransfer" && error.code === -32010)
        throw new RpcError(-32010, "Transfer rejected");
      throw new Error("Peer RPC unavailable");
    }
    return result.result;
  };
}

export async function checkPeer(
  store: LedgerStore,
  ask: ReturnType<typeof localPeer>,
) {
  const head = object(await ask("demos_getHead"));
  const identity = await ask("demos_getGenesisHash");
  if (
    head.chainId !== store.config.chainId ||
    identity !== "0x" + store.config.genesisHash
  )
    throw new Error("Peer chain or genesis does not match local configuration");
  const policy = object(await ask("demos_getSuitePolicy"));
  const expected = store.config.suiteRetirements ?? [];
  const remote = policy.retirements;
  if (
    policy.chainId !== head.chainId ||
    policy.genesisHash !== identity ||
    !Array.isArray(remote) ||
    remote.length !== expected.length ||
    !expected.every((rule) =>
      remote.some(
        (r: Record<string, unknown>) =>
          r &&
          r.suite === rule.suite &&
          r.stopReceivingAt === rule.stopReceivingAt &&
          r.stopSpendingAt === rule.stopSpendingAt,
      ),
    )
  )
    throw new Error(
      "Peer suite retirements differ from the locally pinned policy",
    );
  if (
    !isDeepStrictEqual(
      await ask("demos_getProtocol"),
      ledgerProtocol(store.config),
    )
  )
    throw new Error("Peer protocol differs from the locally pinned rules");
  return { peerHeight: quantity(head.height), identity: identity as string };
}

export async function verifyReceipt(
  store: LedgerStore,
  n: bigint,
  receipt: unknown,
  append: boolean,
) {
  const number = hexQuantity(n);
  const peer = object(receipt);
  const payout =
    store.config.upgrade?.payoutHeight &&
    isPayoutHex(peer.wire, store.config.upgrade.payoutWireBytes);
  if (
    peer.height !== number ||
    typeof peer.wire !== "string" ||
    !(
      hasTransferHexLength(peer.wire.length) ||
      (store.config.upgrade && hasUpgradeHexLength(peer.wire.length)) ||
      payout
    )
  )
    throw new Error("Peer supplied an invalid receipt or a gap in history");
  const count = peer.outputCount;
  if (
    payout
      ? typeof count !== "number" ||
        !Number.isInteger(count) ||
        count < 1 ||
        count !== Number.parseInt(peer.wire.slice(110, 114), 16)
      : count !== undefined
  )
    throw new Error("Peer supplied an invalid receipt output count");
  const expected = {
    height: n,
    id: bytes(peer.id, 64),
    inputId: bytes(peer.inputId, 64),
    outputId: bytes(peer.outputId, 64),
    outputCount: count as number | undefined,
  };
  const wire = bytes(peer.wire, (peer.wire.length - 2) / 2);
  if (append) await store.submit(wire, expected);
  const local = await store.transfer(n);
  if (
    !local ||
    local.id !== peer.id ||
    local.wire !== peer.wire ||
    local.outputId !== peer.outputId ||
    local.outputCount !== peer.outputCount ||
    local.inputId !== peer.inputId
  )
    throw new Error(
      "Peer history conflicts with the locally verified receipt at " + number,
    );
  return expected.id;
}
