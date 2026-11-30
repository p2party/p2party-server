import { nativeMoveId } from "./dag.mjs";
import { createPublicKey, verify } from "node:crypto";
import {
  isPayoutHex,
  parsePayout,
  payoutSigningPayload,
} from "../../clients/evm/src/payout.ts";
import {
  bytes,
  lengths,
  type Suite,
  type Hex,
} from "../../clients/evm/src/wire.ts";
import type { SignatureCheck } from "../../src/ledger/v2/frames.ts";

export function verifyPayoutSignature({
  suite,
  publicKey,
  signature,
  message,
  context,
}: SignatureCheck) {
  const key = createPublicKey({
    key: Buffer.from(publicKey),
    format: "raw-public",
    asymmetricKeyType: lengths(suite as Suite).algorithm,
  });
  return verify(
    null,
    message,
    { key, context: Buffer.from(context) },
    signature,
  );
}

/** The receipt log commits to the body. Authenticate the supplied witness separately. */
export function readCertifiedPayout(
  wire: string,
  network: { chainId: string; genesisHash: string; payoutWireBytes?: number },
) {
  const move = parsePayout(
    bytes(wire, (wire.length - 2) / 2),
    network.chainId as Hex,
    network.payoutWireBytes,
  );
  if (
    !verifyPayoutSignature({
      ...move,
      ...payoutSigningPayload(network.genesisHash as Hex, move.id),
    })
  )
    throw Error("Invalid certified payout signature");
  return move;
}

export function submittedMove(
  chainId: Hex,
  wire: string,
  payoutWireBytes?: number,
) {
  if (payoutWireBytes && isPayoutHex(wire, payoutWireBytes)) {
    const move = parsePayout(
      bytes(wire, (wire.length - 2) / 2),
      chainId,
      payoutWireBytes,
    );
    return {
      id: move.id,
      input: move.inputId.slice(2),
      recipients: move.outputs.map((o) => o.commitment.slice(2)),
    };
  }
  return {
    id: nativeMoveId(chainId, wire),
    input: wire.slice(70, 198),
    recipients: [wire.slice(234, 362)],
  };
}
