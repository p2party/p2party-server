import {
  checkUpgradeInput,
  heightTime,
  parseUpgrade,
  type UpgradeNetwork,
} from "../../../clients/evm/src/upgrade";
import type { Suite } from "../../../clients/evm/src/suites";
import {
  bytes,
  hex,
  hexQuantity,
  RpcError,
  type LedgerConfig,
} from "../config";
import type { StoredUnit } from "../native";
import { VerifierBusyError, type VerifierPool } from "./verifierPool";

export async function validateUpgrade(
  config: LedgerConfig,
  network: UpgradeNetwork,
  worker: VerifierPool,
  height: bigint,
  input: StoredUnit,
  wire: Buffer,
) {
  const rejected = () => new RpcError(-32010, "Transfer rejected");
  let move;
  try {
    move = parseUpgrade(wire, network.chainId);
    checkUpgradeInput(
      move,
      network,
      {
        id: hex(input.id) as `0x${string}`,
        suite: input.suite as Suite,
        commitment: hex(input.commitment) as `0x${string}`,
        weight: hexQuantity(input.weight) as `0x${string}`,
        createdHeight: hexQuantity(input.created) as `0x${string}`,
        spentHeight: null,
      },
      height,
    );
  } catch {
    throw rejected();
  }
  if (
    !(config.spendMask & (1 << (input.suite - 1))) ||
    !(config.receiveMask & (1 << (move.destination.suite - 1)))
  )
    throw rejected();
  try {
    if (move.kind === "claim") {
      if (
        !(await worker.verifySignature({
          suite: input.suite,
          publicKey: move.publicKey,
          signature: move.signature,
          context: move.context,
          message: move.message,
        }))
      )
        throw rejected();
    } else {
      const verdict = await worker.checkMove({
        policy: {
          chain_id: network.chainId.slice(2),
          spend_suites: config.spendMask,
          receive_suites: config.receiveMask,
          consensus_suites: 0,
          kinds: 1,
          amount_rule: 2,
          max_expiry_ms: "86400000",
        },
        now_ms: heightTime(height).toString(),
        auths: [
          {
            kind: 1,
            id: input.id.toString("hex"),
            amount: input.weight,
            suite: input.suite,
            // checkUpgradeInput opened the actual stored commitment with these
            // same witness bytes. The native statement uses the v2 derivation.
            commitment: move.source.commitment.slice(2),
            public_key: "",
            consensus_suite: 0,
            consensus_public_key: "",
          },
        ],
        wire,
      });
      if (verdict.status !== "accepted") throw rejected();
      // The worker accepted this payment. A disagreement between the
      // two implementations cannot establish that the payment is invalid.
      if (
        "0x" + verdict.moveId !== move.id ||
        verdict.outputIds.length !== 1 ||
        "0x" + verdict.outputIds[0] !== move.outputId
      )
        throw new RpcError(-32005, "Native payment identifiers disagree");
    }
  } catch (error) {
    if (error instanceof VerifierBusyError)
      throw new RpcError(-32005, "Validator busy; retry");
    if (error instanceof RpcError) throw error;
    throw new RpcError(-32005, "Native verifier unavailable");
  }
  return {
    id: bytes(move.id, 64),
    outputId: bytes(move.outputId, 64),
    suite: move.destination.suite,
    commitment: bytes(move.destination.commitment, 64),
  };
}
