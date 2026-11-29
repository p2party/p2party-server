import { createHash } from "node:crypto";

function fixed(bytes: Uint8Array, width: number): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== width)
    throw new RangeError("Unexpected ledger field width");
  return bytes;
}

function unsigned(value: number, width: number): Buffer {
  if (!Number.isInteger(value) || value < 0 || value >= 2 ** (8 * width))
    throw new RangeError("Invalid unsigned ledger field");
  const bytes = Buffer.alloc(width);
  bytes.writeUIntBE(value, 0, width);
  return bytes;
}

function tagged(tag: string, ...fields: Uint8Array[]): Buffer {
  const label = Buffer.from(tag, "ascii");
  const hash = createHash("sha512")
    .update(unsigned(label.length, 1))
    .update(label);
  for (const field of fields) hash.update(field);
  return hash.digest();
}

export function ownerCommitment(
  chain: Uint8Array,
  suite: number,
  nonceHash: Uint8Array,
  publicKeyHash: Uint8Array,
): Buffer {
  if (suite < 1 || suite > 4) throw new RangeError("Unknown owner suite");
  return tagged(
    "p2party/ledger/v2/owner",
    fixed(chain, 32),
    unsigned(suite, 1),
    fixed(nonceHash, 64),
    fixed(publicKeyHash, 64),
  );
}

export const moveId = (body: Uint8Array): Buffer =>
  tagged("p2party/ledger/v2/move-id", body);
export const witnessHash = (witness: Uint8Array): Buffer =>
  tagged("p2party/ledger/v2/witness", witness);
export const outputId = (move: Uint8Array, index: number): Buffer =>
  tagged("p2party/ledger/v2/output-id", fixed(move, 64), unsigned(index, 2));

// The same ownership statement binds the current owner to this input, move,
// network and expiry. Native verification checks the signing context too.
export function authorizationStatement(
  chain: Uint8Array,
  suite: number,
  current: Uint8Array,
  previous: Uint8Array,
  move: Uint8Array,
  expiryMs: bigint,
): Buffer {
  if (suite < 1 || suite > 4 || typeof expiryMs !== "bigint")
    throw new RangeError("Invalid authorization suite or expiry");
  const expiry = Buffer.alloc(8);
  expiry.writeBigUInt64BE(expiryMs);
  return tagged(
    "demos/proof/v2",
    Buffer.from([2]),
    fixed(chain, 32),
    unsigned(suite, 1),
    fixed(current, 64),
    fixed(previous, 64),
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]),
    fixed(move, 64),
    expiry,
  );
}
