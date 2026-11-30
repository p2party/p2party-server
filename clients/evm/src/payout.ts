import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { signatureSuites, type Suite } from "./suites.js";
import {
  bytes,
  heightTime,
  hex,
  lengths,
  normalizeOwner,
  quantity,
  receiveOwnerFromNonceHash,
  receiveOwnerV2FromNonceHash,
  sha512,
  tagged,
  type Hex,
  type LocalSigner,
  type Owner,
  type Unit,
} from "./wire.js";

/** PL/3 ordinary payout. All integers are unsigned and big-endian. */
export const MAX_PAYOUT_OUTPUTS = 1024;
/** Separately pinned networks can price an envelope by its encoded bytes. */
export const PAYOUT_BYTE_BUDGET = 128 * 1024;
const maxWeight = 1n << 63n;
const headerBytes = 58,
  keyOffset = headerBytes + 64 + 1 + 64,
  outputBytes = 74;
const context = "p2party/ledger/v3/payout";
const prefix = Uint8Array.of(80, 76, 3, 1);
const width = (suite: Suite, count: number) =>
  keyOffset +
  lengths(suite).key +
  count * outputBytes +
  lengths(suite).signature;
export const MAX_PAYOUT_WIRE_BYTES = Math.max(
  ...signatureSuites.map((s) => width(s.id, MAX_PAYOUT_OUTPUTS)),
);

export function payoutCapacity(suite: Suite, wireBudget?: number): number {
  const base = width(suite, 0);
  if (wireBudget === undefined) return MAX_PAYOUT_OUTPUTS;
  if (wireBudget !== PAYOUT_BYTE_BUDGET)
    throw new RangeError("Unsupported payout byte budget");
  return Math.floor((wireBudget - base) / outputBytes);
}

export type PayoutOutput = Owner & { weight: bigint };
export type PayoutNetwork = {
  chainId: Hex;
  genesisHash: Hex;
  payoutHeight: Hex;
  payoutWireBytes?: number;
};

export function isPayoutHex(raw: unknown, wireBudget?: number): boolean {
  if (
    typeof raw !== "string" ||
    raw.slice(0, 10).toLowerCase() !== "0x504c0301"
  )
    return false;
  const length = (raw.length - 2) / 2;
  return signatureSuites.some(({ id }) => {
    const count = (length - width(id, 0)) / outputBytes;
    return (
      Number.isInteger(count) &&
      count >= 1 &&
      count <= payoutCapacity(id, wireBudget)
    );
  });
}

export function payoutOutputId(id: Hex, index: number): Hex {
  if (!Number.isInteger(index) || index < 0 || index >= 0xffff)
    throw new RangeError("Invalid payout output index");
  return hex(
    tagged(
      "p2party/ledger/v3/output-id",
      concatBytes(bytes(id, 64), Uint8Array.of(index >>> 8, index & 255)),
    ),
  );
}

export function parsePayout(
  wire: Uint8Array,
  chainId: Hex,
  wireBudget?: number,
) {
  if (
    wire.length < keyOffset ||
    wire.length > (wireBudget ?? MAX_PAYOUT_WIRE_BYTES) ||
    !prefix.every((b, i) => wire[i] === b)
  )
    throw new Error("Invalid payout envelope");
  const view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
  const count = view.getUint16(54);
  const suite = wire[headerBytes + 64] as Suite;
  if (
    count < 1 ||
    count > payoutCapacity(suite, wireBudget) ||
    view.getUint16(52) !== 1 ||
    view.getUint16(56) !== 0 ||
    view.getBigUint64(44) !== 0n ||
    wire.length !== width(suite, count) ||
    hex(wire.subarray(4, 36)) !== chainId
  )
    throw new Error("Invalid payout header or width");
  const endKey = keyOffset + lengths(suite).key;
  const endBody = endKey + count * outputBytes;
  const seen = new Set<Hex>(),
    outputs: PayoutOutput[] = [];
  let total = 0n;
  for (let at = endKey; at < endBody; at += outputBytes) {
    const recipient = wire[at + 1] as Suite;
    lengths(recipient);
    const commitment = hex(wire.subarray(at + 2, at + 66));
    const weight = view.getBigUint64(at + 66);
    total += weight;
    if (
      wire[at] !== 1 ||
      weight === 0n ||
      total > maxWeight ||
      seen.has(commitment)
    )
      throw new Error(
        "Invalid amount, output kind or repeated payout commitment",
      );
    seen.add(commitment);
    outputs.push({ suite: recipient, commitment, weight });
  }
  return {
    chainId,
    id: hex(tagged("p2party/ledger/v3/payout-id", wire.subarray(0, endBody))),
    inputId: hex(wire.subarray(headerBytes, headerBytes + 64)),
    expiry: view.getBigUint64(36),
    suite,
    outputs,
    total,
    nonceHash: wire.subarray(keyOffset - 64, keyOffset),
    publicKey: wire.subarray(keyOffset, endKey),
    signature: wire.subarray(endBody),
  };
}

export function payoutSigningPayload(genesisHash: Hex, id: Hex) {
  return {
    message: tagged(
      "p2party/ledger/v3/authorize",
      concatBytes(bytes(genesisHash, 32), bytes(id, 64)),
    ),
    context: utf8ToBytes(context),
  };
}

/** The signature binds the canonical ordered body and the pinned genesis. */
export function payoutAuthorization(
  move: ReturnType<typeof parsePayout>,
  network: PayoutNetwork,
  input: Unit,
  height: bigint,
) {
  const now = heightTime(height);
  if (
    move.chainId !== network.chainId ||
    move.outputs.length > payoutCapacity(move.suite, network.payoutWireBytes) ||
    height < quantity(network.payoutHeight) ||
    move.expiry < now ||
    move.expiry - now > 86400000n ||
    move.expiry % 1000n !== 0n ||
    move.inputId !== input.id ||
    move.suite !== input.suite ||
    input.spentHeight !== null ||
    move.total !== quantity(input.weight) ||
    move.outputs.some((o) => o.commitment === input.commitment)
  )
    throw new Error(
      "Payout does not conserve this unspent input or is outside its height window",
    );
  const owner = receiveOwnerV2FromNonceHash(
    network.chainId,
    move,
    move.nonceHash,
  );
  if (
    owner.commitment !== input.commitment &&
    receiveOwnerFromNonceHash(move, move.nonceHash).commitment !==
      input.commitment
  )
    throw new Error("Payout does not open the stored owner");
  return payoutSigningPayload(network.genesisHash, move.id);
}

export async function signPayout(
  network: PayoutNetwork,
  input: Unit,
  recipients: readonly PayoutOutput[],
  height: bigint,
  expiryHeight: bigint,
  signer: LocalSigner,
  nonce: Uint8Array,
): Promise<Hex> {
  const count = recipients.length;
  if (
    count < 1 ||
    count > payoutCapacity(signer.suite, network.payoutWireBytes) ||
    nonce.length !== 32 ||
    signer.publicKey.length !== lengths(signer.suite).key
  )
    throw new Error("Invalid payout recipients or ownership opening");
  const wire = new Uint8Array(width(signer.suite, count));
  const view = new DataView(wire.buffer);
  wire.set(prefix);
  wire.set(bytes(network.chainId, 32), 4);
  view.setBigUint64(36, heightTime(expiryHeight));
  view.setUint16(52, 1);
  view.setUint16(54, count);
  wire.set(bytes(input.id, 64), headerBytes);
  wire[headerBytes + 64] = signer.suite;
  wire.set(sha512(nonce), keyOffset - 64);
  wire.set(signer.publicKey, keyOffset);
  let at = keyOffset + signer.publicKey.length;
  for (const output of recipients) {
    const owner = normalizeOwner(output);
    if (
      typeof output.weight !== "bigint" ||
      output.weight <= 0n ||
      output.weight > maxWeight
    )
      throw new RangeError("Invalid payout weight");
    wire.set([1, owner.suite], at);
    wire.set(bytes(owner.commitment, 64), at + 2);
    view.setBigUint64(at + 66, output.weight);
    at += outputBytes;
  }
  const move = parsePayout(wire, network.chainId, network.payoutWireBytes);
  const { message, context } = payoutAuthorization(
    move,
    network,
    input,
    height,
  );
  const signature = await signer.sign(message, context);
  if (signature.length !== move.signature.length)
    throw new Error("Incorrect payout signature width");
  wire.set(signature, at);
  return hex(wire);
}

/** Each yielded wire settles atomically. Save the wire and its private change
 * opening before broadcasting, then wait for acceptance before sending the next. */
export async function* signPayoutSeries(
  network: PayoutNetwork,
  input: Unit,
  recipients: readonly PayoutOutput[],
  height: bigint,
  expiryHeight: bigint,
  signer: LocalSigner,
  nonce: Uint8Array,
  nextChangeNonce: () => Uint8Array,
) {
  network = { ...network };
  const capacity = payoutCapacity(signer.suite, network.payoutWireBytes);
  const owners = new Set<Hex>([input.commitment]);
  const planned = recipients.map((recipient) => {
    const owner = normalizeOwner(recipient);
    if (
      typeof recipient.weight !== "bigint" ||
      recipient.weight <= 0n ||
      owners.has(owner.commitment)
    )
      throw new Error("Invalid amount or reused payout recipient");
    owners.add(owner.commitment);
    return { ...owner, weight: recipient.weight };
  });
  let balance = quantity(input.weight);
  const total = planned.reduce((sum, output) => sum + output.weight, 0n);
  if (!planned.length || total > balance)
    throw new Error("Insufficient input for the requested payout");
  const retainsChange = total < balance;
  const envelopes = Math.max(
    1,
    Math.ceil((planned.length - (retainsChange ? 0 : 1)) / (capacity - 1)),
  );
  if (height + BigInt(envelopes - 1) > expiryHeight)
    throw new Error("Payout series extends beyond expiry");
  let source = { ...input },
    opening = Uint8Array.from(nonce);
  for (let first = 0; first < planned.length;) {
    const remaining = planned.length - first;
    const needsChange = retainsChange || remaining > capacity;
    const count = Math.min(remaining, capacity - Number(needsChange));
    const outputs = planned.slice(first, first + count);
    balance -= outputs.reduce((sum, o) => sum + o.weight, 0n);
    let changeOwner: Owner | undefined, changeNonce: Uint8Array | undefined;
    if (balance > 0n) {
      changeNonce = Uint8Array.from(nextChangeNonce());
      if (changeNonce.length !== 32)
        throw new RangeError("Invalid change opening");
      changeOwner = receiveOwnerV2FromNonceHash(
        network.chainId,
        signer,
        sha512(changeNonce),
      );
      if (owners.has(changeOwner.commitment))
        throw new Error("Reused payout change commitment");
      owners.add(changeOwner.commitment);
      outputs.push({ ...changeOwner, weight: balance });
    }
    const wire = await signPayout(
      network,
      source,
      outputs,
      height,
      expiryHeight,
      signer,
      opening,
    );
    const { id } = parsePayout(
      bytes(wire, (wire.length - 2) / 2),
      network.chainId,
      network.payoutWireBytes,
    );
    const change =
      changeOwner && changeNonce
        ? {
            unit: {
              ...changeOwner,
              id: payoutOutputId(id, count),
              weight: `0x${balance.toString(16)}` as Hex,
            },
            nonce: changeNonce,
          }
        : undefined;
    if (change) {
      source = {
        ...change.unit,
        createdHeight: `0x${height.toString(16)}`,
        spentHeight: null,
      };
      opening = Uint8Array.from(change.nonce);
    }
    yield { wire, id, firstRecipient: first, recipientCount: count, change };
    first += count;
    height++;
  }
}
