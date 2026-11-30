import { nativeOwner, nativeStatement } from "../native/wallet.mjs";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  bytes,
  hex,
  lengths,
  normalizeOwner,
  quantity,
  receiveOwnerFromNonceHash,
  sha512,
  tagged,
  transferIds,
  type Hex,
  type LocalSigner,
  type Owner,
  type Suite,
  type Unit,
} from "./wire.js";
import { signatureSuites } from "./suites.js";

export const testnet1Upgrade = {
  chainId: "0x09a0ffa8e6af6aeb11d26671c6c76648965d60509cc3b7a1a4b454b6ec73c760",
  genesisHash:
    "0x6bd2366c1034c93827cb1a79118f3cd18d403a35865e4baed5f2d3b3f6adab21",
  activationHeight: "0x4",
  directSpendHeight: "0x4",
  rulesDigest:
    "0x8da203c0ec75da7f6279683f2449abe69affd8b4634855ec217d0a12989fef66fe8e38fac7930fd1942a49c3e95479ba41661da2962fb9a49b6802e80a322b1d",
} as const;
export type UpgradeNetwork = {
  chainId: Hex;
  genesisHash: Hex;
  activationHeight: Hex;
  directSpendHeight?: Hex;
};
const claimTag = "p2party/ledger/v2/claim";
const moveTag = "p2party/ledger/v2/move";
const maxHeight = 0xffffffffffffffffn / 1000n;
export function heightTime(height: bigint) {
  if (height < 0n || height > maxHeight)
    throw new RangeError("Height exceeds the Testnet 1 consensus clock");
  return height * 1000n;
}
function u64(value: bigint) {
  if (value < 0n || value > 0xffffffffffffffffn)
    throw new RangeError("Invalid uint64");
  const result = new Uint8Array(8);
  new DataView(result.buffer).setBigUint64(0, value);
  return result;
}
const hash = (tag: string, ...parts: Uint8Array[]) =>
  tagged(tag, concatBytes(...parts));
function upgradedOwner(
  chainId: Hex,
  signer: Pick<LocalSigner, "suite" | "publicKey">,
  nonceHash: Uint8Array,
): Owner {
  if (
    nonceHash.length !== 64 ||
    signer.publicKey.length !== lengths(signer.suite).key
  )
    throw new Error("Invalid ownership opening");
  return {
    suite: signer.suite,
    commitment: hex(
      nativeOwner(
        bytes(chainId, 32),
        signer.suite,
        nonceHash,
        sha512(signer.publicKey),
      ),
    ),
  };
}
export function receiveOwnerV2(
  chainId: Hex,
  signer: Pick<LocalSigner, "suite" | "publicKey">,
  nonce: Uint8Array,
): Owner {
  if (nonce.length !== 32) throw new Error("Invalid receive nonce");
  return upgradedOwner(chainId, signer, sha512(nonce));
}
// Profile sizes include the public-key and signature widths. Reject other native move kinds before allocating.
const upgradeHexLengths = new Set(
  signatureSuites.flatMap(({ key, signature }) =>
    [212, 259].map((fixed) => 2 + 2 * (fixed + key + signature)),
  ),
);
export const hasUpgradeHexLength = (length: number) =>
  upgradeHexLengths.has(length);
export function parseUpgrade(wire: Uint8Array, chainId: Hex) {
  if (
    !hasUpgradeHexLength(2 + wire.length * 2) ||
    wire[0] !== 80 ||
    wire[2] !== 2
  )
    throw new Error("Unknown upgraded transfer");
  const view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
  const claim = wire[1] === 67;
  if (
    !claim &&
    (wire[1] !== 76 ||
      wire[3] !== 1 ||
      view.getBigUint64(44) !== 0n ||
      view.getUint32(52) !== 0x01010000)
  )
    throw new Error("Unsupported Testnet 1 move");
  const chainAt = claim ? 3 : 4;
  if (hex(wire.subarray(chainAt, chainAt + 32)) !== chainId)
    throw new Error("Wrong chain");
  const inputAt = claim ? 75 : 56;
  const suite = wire[inputAt + 64] as Suite;
  const { key, signature: size } = lengths(suite);
  const keyAt = claim ? 212 : 185;
  const end = keyAt + key;
  const bodyEnd = claim ? end : end + 74;
  if (wire.length !== bodyEnd + size)
    throw new Error("Invalid upgraded transfer width");
  const publicKey = wire.subarray(keyAt, end);
  const nonceHash = wire.subarray(keyAt - 64, keyAt);
  const source = claim
    ? receiveOwnerFromNonceHash({ suite, publicKey }, nonceHash)
    : upgradedOwner(chainId, { suite, publicKey }, nonceHash);
  const destination = claim
    ? upgradedOwner(chainId, { suite, publicKey }, nonceHash)
    : normalizeOwner({
        suite: wire[end + 1] as Suite,
        commitment: hex(wire.subarray(end + 2, end + 66)),
      });
  if (!claim && wire[end] !== 1)
    throw new Error("Expected one ordinary output");
  const body = wire.subarray(0, bodyEnd);
  const idBytes = hash(
    claim ? "p2party/ledger/v2/claim-id" : "p2party/ledger/v2/move-id",
    body,
  );
  const input = wire.subarray(inputAt, inputAt + 64);
  const expiry = claim ? 0n : view.getBigUint64(36);
  const message = claim
    ? hash(claimTag, body)
    : nativeStatement(
        bytes(chainId, 32),
        suite,
        bytes(source.commitment, 64),
        input,
        idBytes,
        expiry,
      );
  return {
    kind: claim ? ("claim" as const) : ("payment" as const),
    id: hex(idBytes),
    inputId: hex(input),
    outputId: hex(
      hash("p2party/ledger/v2/output-id", idBytes, Uint8Array.of(0, 0)),
    ),
    source,
    destination,
    weight: view.getBigUint64(claim ? 140 : end + 66),
    expiry,
    publicKey,
    nonceHash,
    signature: wire.subarray(bodyEnd),
    message,
    context: utf8ToBytes(claim ? claimTag : moveTag),
    genesisHash: claim ? hex(wire.subarray(35, 67)) : undefined,
    activationHeight: claim ? view.getBigUint64(67) : undefined,
  };
}
export function checkUpgradeInput(
  move: ReturnType<typeof parseUpgrade>,
  network: UpgradeNetwork,
  input: Pick<
    Unit,
    "id" | "suite" | "commitment" | "weight" | "createdHeight" | "spentHeight"
  >,
  height: bigint,
) {
  const fork = quantity(network.activationHeight);
  const legacy = quantity(input.createdHeight) < fork;
  const direct =
    network.directSpendHeight !== undefined &&
    height >= quantity(network.directSpendHeight);
  if (
    height < fork ||
    (move.kind === "claim" && !legacy) ||
    (move.kind === "payment" && legacy && !direct) ||
    input.spentHeight !== null ||
    move.inputId !== input.id ||
    move.source.suite !== input.suite ||
    move.weight !== quantity(input.weight) ||
    move.weight !== 1n ||
    move.destination.commitment === input.commitment
  )
    throw new Error("Move does not open this unspent unit");
  // The stored commitment is authoritative. Earlier receive requests can also
  // be funded after activation, so their format cannot be inferred from height.
  if (
    move.kind === "payment" &&
    direct &&
    (legacy || move.source.commitment !== input.commitment)
  ) {
    const opening = receiveOwnerFromNonceHash(
      { suite: move.source.suite, publicKey: move.publicKey },
      move.nonceHash,
    );
    if (opening.commitment !== input.commitment)
      throw new Error("Payment does not open the stored owner commitment");
  } else if (move.source.commitment !== input.commitment) {
    throw new Error("Move does not open this unspent unit");
  }
  if (move.kind === "claim") {
    if (
      move.genesisHash !== network.genesisHash ||
      move.activationHeight !== fork
    )
      throw new Error("Claim does not name this upgrade");
  } else {
    const now = heightTime(height);
    if (
      move.destination.commitment === move.source.commitment ||
      move.expiry < now ||
      move.expiry - now > 86400000n ||
      move.expiry % 1000n !== 0n
    )
      throw new Error("Payment expiry is outside the Testnet 1 window");
  }
}
export function ledgerTransferIds(wire: Hex, chainId: Hex) {
  if (!wire?.startsWith("0x50")) return transferIds(wire, chainId);
  if (!hasUpgradeHexLength(wire.length))
    throw new Error("Invalid upgraded transfer width");
  const { id, inputId, outputId } = parseUpgrade(
    bytes(wire, (wire.length - 2) / 2),
    chainId,
  );
  return { id, inputId, outputId };
}
async function signBody(
  body: Uint8Array,
  network: UpgradeNetwork,
  input: Unit,
  height: bigint,
  signer: LocalSigner,
): Promise<Hex> {
  const wire = new Uint8Array(body.length + lengths(signer.suite).signature);
  wire.set(body);
  const move = parseUpgrade(wire, network.chainId);
  checkUpgradeInput(move, network, input, height);
  const signature = await signer.sign(move.message, move.context);
  if (signature.length !== move.signature.length)
    throw new Error("Incorrect signature length");
  wire.set(signature, body.length);
  return hex(wire);
}
export function signOwnershipClaim(
  network: UpgradeNetwork,
  input: Unit,
  height: bigint,
  signer: LocalSigner,
  nonce: Uint8Array,
) {
  if (
    nonce.length !== 32 ||
    signer.publicKey.length !== lengths(signer.suite).key
  )
    throw new Error("Invalid ownership opening");
  return signBody(
    concatBytes(
      Uint8Array.of(80, 67, 2),
      bytes(network.chainId, 32),
      bytes(network.genesisHash, 32),
      u64(quantity(network.activationHeight)),
      bytes(input.id, 64),
      Uint8Array.of(signer.suite),
      u64(quantity(input.weight)),
      sha512(nonce),
      signer.publicKey,
    ),
    network,
    input,
    height,
    signer,
  );
}
export function signPaymentV2(
  network: UpgradeNetwork,
  input: Unit,
  recipient: Owner,
  height: bigint,
  expiryHeight: bigint,
  signer: LocalSigner,
  nonce: Uint8Array,
) {
  if (
    nonce.length !== 32 ||
    signer.publicKey.length !== lengths(signer.suite).key
  )
    throw new Error("Invalid ownership opening");
  const to = normalizeOwner(recipient);
  return signBody(
    concatBytes(
      Uint8Array.of(80, 76, 2, 1),
      bytes(network.chainId, 32),
      u64(heightTime(expiryHeight)),
      u64(0n),
      Uint8Array.of(1, 1, 0, 0),
      bytes(input.id, 64),
      Uint8Array.of(signer.suite),
      sha512(nonce),
      signer.publicKey,
      Uint8Array.of(1, to.suite),
      bytes(to.commitment, 64),
      u64(quantity(input.weight)),
    ),
    network,
    input,
    height,
    signer,
  );
}
