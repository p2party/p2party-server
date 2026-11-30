import {
  parsePayout,
  payoutAuthorization,
  payoutOutputId,
  type PayoutNetwork,
} from "../../clients/evm/src/payout";
import type { Suite, Hex } from "../../clients/evm/src/wire";
import { bytes, hex, hexQuantity, RpcError, type LedgerConfig } from "./config";
import type { StoredUnit } from "./native";
import { VerifierBusyError, type VerifierPool } from "./v2/verifierPool";

export async function validatePayout(
  config: LedgerConfig,
  network: PayoutNetwork,
  worker: Pick<VerifierPool, "verifySignature">,
  height: bigint,
  input: StoredUnit,
  wire: Buffer,
) {
  const reject = () => new RpcError(-32010, "Transfer rejected");
  let move, authorization;
  try {
    move = parsePayout(wire, network.chainId, network.payoutWireBytes);
    authorization = payoutAuthorization(
      move,
      network,
      {
        id: hex(input.id) as Hex,
        suite: input.suite as Suite,
        commitment: hex(input.commitment) as Hex,
        weight: hexQuantity(input.weight) as Hex,
        createdHeight: hexQuantity(input.created) as Hex,
        spentHeight:
          input.spent === null ? null : (hexQuantity(input.spent) as Hex),
      },
      height,
    );
  } catch {
    throw reject();
  }
  if (
    !(config.spendMask & (1 << (move.suite - 1))) ||
    move.outputs.some((o) => !(config.receiveMask & (1 << (o.suite - 1))))
  )
    throw reject();
  try {
    if (
      !(await worker.verifySignature({
        suite: move.suite,
        publicKey: move.publicKey,
        signature: move.signature,
        ...authorization,
      }))
    )
      throw reject();
  } catch (error) {
    if (error instanceof VerifierBusyError)
      throw new RpcError(-32005, "Validator busy; retry");
    throw error;
  }
  return {
    id: bytes(move.id, 64),
    outputs: move.outputs.map((output, index) => ({
      outputId: bytes(payoutOutputId(move.id, index), 64),
      suite: output.suite,
      commitment: bytes(output.commitment, 64),
      weight: output.weight.toString(),
    })),
  };
}
