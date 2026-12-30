import { bytes, hex, hexQuantity, quantity, RpcError } from "./config";
import { checkPeer, localPeer, verifyReceipt } from "./peer";
import { ledgerBodyLimit, RPC_HEAD_MAX_AGE_MS } from "./rpc";
import { busy, rejected, transferHint, type LedgerStore } from "./store";

/** The source orders new transfers. Only local native execution advances this database. */
export function ledgerFollower(store: LedgerStore, endpoint: string) {
  const ask = localPeer(endpoint, ledgerBodyLimit(store.config));
  let inFlight: Promise<boolean> | undefined;
  let sourceHeight: bigint | undefined;
  let verifiedHeight: bigint | undefined;
  let lastCheck = -Infinity;
  let lastPolicyCheck = -Infinity;
  let failed = false;

  async function advance() {
    const local = quantity((await store.head()).height);
    let remote = quantity(await ask("eth_blockNumber"));
    // Recheck identity, fork rules and the persisted tip on startup, after any
    // outage, before extending history and periodically while both heads are idle.
    if (
      failed ||
      remote !== local ||
      performance.now() - lastPolicyCheck >= 30_000
    ) {
      remote = (await checkPeer(store, ask)).peerHeight;
      if (remote < local)
        throw new Error("Source is behind the verified history");
      if (local > 0n)
        await verifyReceipt(
          store,
          local,
          await ask("demos_getTransferByHeight", [hexQuantity(local)]),
          false,
        );
      lastPolicyCheck = performance.now();
    }
    sourceHeight = remote;
    verifiedHeight = local;
    // Fetch two receipts concurrently within the source's admission limit.
    // Execute in strict order and yield between groups of at most 32 receipts.
    const end = remote < local + 32n ? remote : local + 32n;
    for (let height = local + 1n; height <= end; height += 2n) {
      const heights = height < end ? [height, height + 1n] : [height];
      const receipts = await Promise.all(
        heights.map((n) => ask("demos_getTransferByHeight", [hexQuantity(n)])),
      );
      for (const [i, n] of heights.entries()) {
        await verifyReceipt(store, n, receipts[i], true);
        verifiedHeight = n;
      }
    }
    failed = false;
    lastCheck = performance.now();
    return verifiedHeight === remote;
  }

  function sync() {
    return (inFlight ??= advance()
      .catch((error: unknown) => {
        failed = true;
        // A refusal while replaying the source's history says nothing
        // about the caller's submission, which may not have been sent yet.
        if (error instanceof RpcError && error.code === -32010) throw busy();
        throw error;
      })
      .finally(() => {
        inFlight = undefined;
      }));
  }

  async function submit(wire: Buffer, signal: AbortSignal) {
    // All clients, including wallets connected here, use the same ordering
    // authority. A lost reply can always be retried with the identical bytes.
    try {
      if (!(await sync())) throw busy();
      signal.throwIfAborted();
      const raw = hex(wire);
      const id = bytes(await ask("demos_sendRawTransfer", [raw], signal), 64);
      // A periodic pass may already be reading the old source head. Join it,
      // then start another if this transfer has not yet been executed locally.
      for (let pass = 0; pass < 3; pass++) {
        signal.throwIfAborted();
        const receipt = await store.transfer(id);
        if (receipt) {
          if (receipt.wire === raw) return hex(id);
          // A verified, different spend of this input is final. An unrelated
          // receipt from a confused orderer leaves the outcome unknown.
          if (receipt.inputId === hex(transferHint(wire).inputId))
            throw rejected();
          throw busy();
        }
        if (pass < 2) await sync();
      }
    } catch (error) {
      if (error instanceof RpcError && error.code === -32010) throw error;
    }
    throw busy();
  }

  function health() {
    const fresh = performance.now() - lastCheck <= RPC_HEAD_MAX_AGE_MS;
    const status =
      failed || !fresh
        ? "unavailable"
        : verifiedHeight === sourceHeight
          ? "ok"
          : "syncing";
    return {
      role: "replica" as const,
      status,
      sourceHeight:
        sourceHeight === undefined ? null : hexQuantity(sourceHeight),
      verifiedHeight:
        verifiedHeight === undefined ? null : hexQuantity(verifiedHeight),
    } as const;
  }
  return { sync, submit, health };
}
