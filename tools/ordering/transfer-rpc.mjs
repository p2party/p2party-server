import { MAX_SUBMISSION_BATCH } from "./transfer-pool.mjs";
import { validReceiptIds } from "./certified-transfer.ts";
import { timed, timedAsync } from "./profile.ts";
import { invalidParams, RpcError } from "../../src/ledger/config.ts";
import { hasTransferHexLength } from "../../clients/evm/src/suites.ts";
import { isPayoutHex } from "../../clients/evm/src/payout.ts";
import { submittedMove } from "./payout-witness.ts";

const moveIdPattern = /^0x[0-9a-f]{128}$/;
const error = (id, code, message) => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});

function argumentsOf(params, count) {
  if (params === undefined && count === 0) return [];
  if (!Array.isArray(params) || params.length !== count) throw invalidParams();
  return params;
}

function getMoveId(wire, committee) {
  try {
    return submittedMove(
      committee.chainId,
      typeof wire === "string" ? wire.toLowerCase() : wire,
      committee.payoutWireBytes,
    ).id;
  } catch {
    throw invalidParams();
  }
}

/** A queue acknowledgement and an independently verifiable receipt have distinct RPC contracts. */
export function createTransferRpc({
  committee,
  submitTransfer,
  submitGroup,
  pendingTransfer,
  certifiedTransfer,
  mayHaveReceipt = () => true,
}) {
  function submission(raw) {
    if (
      typeof raw !== "string" ||
      !(
        hasTransferHexLength(raw.length) ||
        (committee.payoutWireBytes &&
          isPayoutHex(raw, committee.payoutWireBytes))
      )
    )
      throw invalidParams();
    const wire = raw.toLowerCase();
    const moveId = timed("rpc.decodeMove", () => getMoveId(wire, committee));
    return { wire, moveId };
  }
  async function prior({ wire, moveId }) {
    if (!mayHaveReceipt(moveId, wire)) return null;
    try {
      if (
        await timedAsync("admission.checkFinalized", () =>
          certifiedTransfer(moveId),
        )
      )
        return { moveId, status: "finalized" };
    } catch (e) {
      if (e?.code === "QUORUM_UNAVAILABLE")
        return { moveId, status: "awaiting-certificate" };
      throw e;
    }
    return null;
  }
  async function call(method, params) {
    if (method === "demos_chainId" || method === "demos_getGenesisHash") {
      argumentsOf(params, 0);
      return method === "demos_chainId"
        ? committee.chainId
        : committee.genesisHash;
    }
    if (method === "demos_submitTransfer") {
      const [raw] = argumentsOf(params, 1);
      const move = submission(raw);
      return (
        (await prior(move)) ??
        timedAsync("rpc.submit", () => submitTransfer(move.wire))
      );
    }
    if (method === "demos_submitTransfers") {
      const [wires] = argumentsOf(params, 1);
      if (
        !Array.isArray(wires) ||
        !wires.length ||
        wires.length > MAX_SUBMISSION_BATCH
      )
        throw invalidParams();
      const moves = Array.from(wires, submission);
      if (new Set(moves.map((m) => m.moveId)).size !== moves.length)
        throw invalidParams();
      const known = await Promise.all(moves.map(prior));
      const fresh = moves.filter((_, i) => !known[i]).map((m) => m.wire);
      const queued = fresh.length
        ? await timedAsync("rpc.submitGroup", () => submitGroup(fresh))
        : [];
      let next = 0;
      return known.map((result) => result ?? queued[next++]);
    }
    if (method === "demos_getCertifiedTransfers") {
      const [ids] = argumentsOf(params, 1);
      if (!validReceiptIds(ids)) throw invalidParams();
      try {
        return await timedAsync("rpc.receiptBatch", () =>
          certifiedTransfer.batch(ids),
        );
      } catch (e) {
        if (e?.code === "QUORUM_UNAVAILABLE")
          throw new RpcError(-32005, "Execution quorum unavailable; retry");
        throw e;
      }
    }
    if (
      method !== "demos_getTransferStatus" &&
      method !== "demos_getCertifiedTransfer"
    )
      throw new RpcError(-32601, "Method not found");
    const [moveId] = argumentsOf(params, 1);
    if (typeof moveId !== "string" || !moveIdPattern.test(moveId))
      throw invalidParams();
    let proof;
    try {
      proof = await timedAsync("rpc.receipt", () => certifiedTransfer(moveId));
    } catch (e) {
      if (e?.code !== "QUORUM_UNAVAILABLE") throw e;
      if (method === "demos_getTransferStatus")
        return { moveId, status: "awaiting-certificate" };
      throw new RpcError(-32005, "Execution quorum unavailable; retry");
    }
    if (method === "demos_getCertifiedTransfer") return proof;
    const status = proof
      ? "finalized"
      : pendingTransfer(moveId)
        ? "queued"
        : "unknown";
    return { moveId, status };
  }

  async function reply(request) {
    if (!request || typeof request !== "object" || Array.isArray(request))
      return error(null, -32600, "Invalid request");
    const { id, jsonrpc, method, params } = request;
    if (
      jsonrpc !== "2.0" ||
      typeof method !== "string" ||
      method.length > 80 ||
      !(
        id === undefined ||
        id === null ||
        Number.isSafeInteger(id) ||
        (typeof id === "string" && id.length <= 128)
      )
    )
      return error(null, -32600, "Invalid request");
    try {
      const result = await call(method, params);
      if (id !== undefined) return { jsonrpc, id, result };
    } catch (e) {
      if (id !== undefined)
        return e instanceof RpcError
          ? error(id, e.code, e.message)
          : error(id, -32603, "Internal error");
    }
  }

  return async (request) => {
    if (!Array.isArray(request)) return reply(request);
    if (!request.length || request.length > 8)
      return error(null, -32600, "Invalid request");
    const responses = [];
    for (const item of request) {
      const response = await reply(item);
      if (response !== undefined) responses.push(response);
    }
    return responses.length ? responses : undefined;
  };
}

/** Pull from a single configured peer. Each pass has bounded work; rotate through
 * the inventory so one bad or persistently rejected entry cannot block the rest. */
export function createPoolSync({
  committee,
  limit,
  request,
  pendingTransfer,
  submitTransfer,
}) {
  let offset = 0;
  return async () => {
    const inventory = await request("/mempool");
    if (
      inventory?.committeeId !== committee.committeeId ||
      !Array.isArray(inventory.ids) ||
      inventory.ids.length > limit ||
      !inventory.ids.every(
        (id) => typeof id === "string" && moveIdPattern.test(id),
      )
    )
      throw Error("Invalid pending transfer inventory");
    const ids = [...new Set(inventory.ids)].filter(
      (id) => !pendingTransfer(id),
    );
    if (!ids.length) return;
    const pos = offset % ids.length;
    offset = (pos + Math.min(ids.length, 2)) % ids.length;
    await Promise.allSettled(
      Array.from({ length: Math.min(ids.length, 2) }, async (_, i) => {
        const id = ids[(pos + i) % ids.length];
        const wire = await request("/mempool/" + id);
        if (getMoveId(wire, committee) !== id)
          throw Error("Pending transfer ID differs from its advertisement");
        await submitTransfer(wire.toLowerCase());
      }),
    );
  };
}
