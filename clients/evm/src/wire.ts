import { hasTransferHexLength, signatureSuites, type Suite } from "./suites.js";
import { nativeHash, nativeKeccak, nativeOwner } from "../native/wallet.mjs";

export type Hex = `0x${string}`;
export type { Suite } from "./suites.js";
export type Owner = { suite: Suite; commitment: Hex };
export type Unit = Owner & {
  id: Hex;
  weight: Hex;
  createdHeight: Hex;
  spentHeight: Hex | null;
};
export type TransferReceipt = {
  id: Hex;
  height: Hex;
  inputId: Hex;
  outputId: Hex;
  /** Present on atomic payouts. outputId is the ID at index zero. */
  outputCount?: number;
  wire: Hex;
};
export type LocalSigner = {
  suite: Suite;
  publicKey: Uint8Array;
  sign: (
    digest: Uint8Array,
    context?: Uint8Array,
  ) => Uint8Array | Promise<Uint8Array>;
};

function requireBytes(data: Uint8Array) {
  // A browser wallet can supply a typed array created in another realm.
  if (
    !ArrayBuffer.isView(data) ||
    Object.prototype.toString.call(data) !== "[object Uint8Array]"
  )
    throw new TypeError("expected Uint8Array, got type=" + typeof data);
}
export function concatBytes(...arrays: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const array of arrays) {
    requireBytes(array);
    total += array.length;
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const array of arrays) {
    result.set(array, offset);
    offset += array.length;
  }
  return result;
}
export function hex(data: Uint8Array): Hex {
  requireBytes(data);
  if (typeof Uint8Array.prototype.toHex === "function")
    return `0x${Uint8Array.prototype.toHex.call(data)}`;
  let result = "0x";
  for (const byte of data) result += byte.toString(16).padStart(2, "0");
  return result as Hex;
}
export function bytes(value: unknown, length: number): Uint8Array {
  if (
    typeof value !== "string" ||
    value.length !== 2 + length * 2 ||
    !/^0x[0-9a-fA-F]+$/.test(value)
  )
    throw new Error(`Expected ${length} hex bytes`);
  const digits = value.slice(2);
  if (typeof Uint8Array.fromHex === "function")
    return Uint8Array.fromHex(digits);
  const result = new Uint8Array(length);
  for (let i = 0; i < length; i++)
    result[i] = Number.parseInt(digits.slice(i * 2, i * 2 + 2), 16);
  return result;
}
export function quantity(value: unknown): bigint {
  if (
    typeof value !== "string" ||
    !/^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/.test(value)
  )
    throw new Error("Expected a canonical unsigned 64-bit quantity");
  return BigInt(value);
}
export function lengths(suite: Suite) {
  const entry = signatureSuites.find((entry) => entry.id === suite);
  if (!entry) throw new Error("Unknown post-quantum suite");
  return entry;
}
export function tagged(tag: string, data: Uint8Array) {
  return nativeHash(tag, data);
}
export const sha512 = (data: Uint8Array) => nativeHash("", data);
export function heightTime(height: bigint) {
  if (height < 0n || height > 0xffffffffffffffffn / 1000n)
    throw new RangeError("Height exceeds the ledger's consensus clock");
  return height * 1000n;
}
export function receiveOwnerV2FromNonceHash(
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
export function normalizeOwner(owner: Owner): Owner {
  lengths(owner.suite);
  return { suite: owner.suite, commitment: hex(bytes(owner.commitment, 64)) };
}
export function readHandle(owner: Owner): Hex {
  const { suite, commitment } = normalizeOwner(owner);
  return hex(
    nativeKeccak(
      concatBytes(Uint8Array.of(suite), bytes(commitment, 64)),
    ).subarray(12),
  );
}
export function receiveOwner(
  signer: Pick<LocalSigner, "suite" | "publicKey">,
  nonce: Uint8Array,
): Owner {
  if (nonce.length !== 32)
    throw new Error("Invalid receive nonce or public key length");
  return receiveOwnerFromNonceHash(signer, sha512(nonce));
}
/** Reconstruct a revealed owner commitment without disclosing the receive nonce. */
export function receiveOwnerFromNonceHash(
  { suite, publicKey }: Pick<LocalSigner, "suite" | "publicKey">,
  nonceHash: Uint8Array,
): Owner {
  if (nonceHash.length !== 64 || publicKey.length !== lengths(suite).key)
    throw new Error("Invalid receive nonce or public key length");
  return {
    suite,
    commitment: hex(
      tagged(
        "unit/owner",
        concatBytes(Uint8Array.of(suite), nonceHash, sha512(publicKey)),
      ),
    ),
  };
}
/** Uses the version-1 native transfer format. The wallet controls the signing key and the 32-byte receive nonce. */
export async function signTransfer(
  {
    chainId,
    input,
    recipient,
    expiryHeight,
  }: { chainId: Hex; input: Unit; recipient: Owner; expiryHeight: bigint },
  signer: LocalSigner,
  nonce: Uint8Array,
): Promise<Hex> {
  const { key, signature } = lengths(signer.suite);
  const source = receiveOwner(signer, nonce);
  const to = normalizeOwner(recipient);
  const weight = quantity(input.weight);
  if (
    source.suite !== input.suite ||
    source.commitment !== normalizeOwner(input).commitment ||
    input.spentHeight !== null
  )
    throw new Error(
      "Signing key and nonce must open the unspent input commitment",
    );
  if (source.commitment === to.commitment)
    throw new Error("The recipient needs a fresh commitment");
  if (
    weight === 0n ||
    (weight & (weight - 1n)) !== 0n ||
    expiryHeight < 0n ||
    expiryHeight > 0xffffffffffffffffn
  )
    throw new Error("Invalid unit weight or expiry height");
  const body = new Uint8Array(244 + key);
  const view = new DataView(body.buffer);
  body.set([1, 1]);
  body.set(bytes(chainId, 32), 2);
  body.set(bytes(input.id, 64), 34);
  view.setBigUint64(98, weight);
  view.setBigUint64(106, expiryHeight);
  body.set([source.suite, to.suite], 114);
  body.set(bytes(to.commitment, 64), 116);
  body.set(sha512(nonce), 180);
  body.set(signer.publicKey, 244);
  const signed = await signer.sign(tagged("move/body", body));
  if (signed.length !== signature)
    throw new Error("Signer returned an invalid post-quantum signature length");
  return hex(concatBytes(body, signed));
}
export function transferIds(wire: Hex, chainId: Hex) {
  if (typeof wire !== "string" || !hasTransferHexLength(wire.length))
    throw new Error("Expected a complete native signed transfer");
  const data = bytes(wire, (wire.length - 2) / 2);
  const { key, signature } = lengths(data[114] as Suite);
  lengths(data[115] as Suite);
  if (
    data[0] !== 1 ||
    data[1] !== 1 ||
    data.length !== 244 + key + signature ||
    hex(data.subarray(2, 34)) !== chainId
  )
    throw new Error("Wrong native transfer format or chain");
  const move = tagged("move/id", data);
  return {
    id: hex(move),
    inputId: hex(data.subarray(34, 98)),
    outputId: hex(tagged("unit/id", concatBytes(move, new Uint8Array(4)))),
  };
}
