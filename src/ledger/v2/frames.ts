import { outputId } from "./commitments";

/** The public fields match libdemos ledger/vectors/v2.json. Amounts and times
 * are decimal strings so reading JSON never rounds a 64-bit integer. */
export type MoveCheck = {
  policy: {
    chain_id: string;
    spend_suites: number;
    receive_suites: number;
    consensus_suites: number;
    kinds: number;
    amount_rule: number;
    max_expiry_ms: string;
  };
  now_ms: string;
  auths: {
    kind: number;
    id: string;
    amount: string;
    suite: number;
    commitment: string;
    public_key: string;
    consensus_suite: number;
    consensus_public_key: string;
  }[];
  wire: string | Uint8Array;
};

export type MoveVerdict =
  | {
      status: "accepted";
      moveId: string;
      witnessHash: string;
      outputIds: string[];
    }
  | { status: "rejected"; code: number };

export type SignatureCheck = {
  suite: number;
  context: Uint8Array;
  message: Uint8Array;
  publicKey: Uint8Array;
  signature: Uint8Array;
};

export function encodeSignatureCheck({
  suite,
  context,
  message,
  publicKey,
  signature,
}: SignatureCheck): Buffer {
  if (
    !Number.isInteger(suite) ||
    suite < 0 ||
    suite > 255 ||
    !(context instanceof Uint8Array) ||
    context.length > 255 ||
    !(message instanceof Uint8Array) ||
    message.length !== 64 ||
    !(publicKey instanceof Uint8Array) ||
    publicKey.length > 65535 ||
    !(signature instanceof Uint8Array) ||
    signature.length > 65535
  )
    throw new RangeError("Invalid signature request field");
  const body = Buffer.alloc(
    4 + 3 + context.length + 64 + 2 + publicKey.length + 2 + signature.length,
  );
  body.writeUInt32BE(body.length - 4);
  body[4] = 2;
  body[5] = suite;
  body[6] = context.length;
  let at = 7;
  body.set(context, at);
  at += context.length;
  body.set(message, at);
  at += message.length;
  at = body.writeUInt16BE(publicKey.length, at);
  body.set(publicKey, at);
  at += publicKey.length;
  at = body.writeUInt16BE(signature.length, at);
  body.set(signature, at);
  return body;
}

export function decodeSignatureVerdict(body: Buffer): boolean {
  if (body.length === 1 && body[0] === 1) return true;
  if (
    body.length === 3 &&
    body[0] === 0 &&
    [1, 4, 10].includes(body.readUInt16BE(1))
  )
    return false;
  if (body.length === 1 && body[0] === 2)
    throw new Error("Native verifier reported a local fault");
  throw new Error("Invalid native signature reply");
}

export const RULES_REQUEST = Buffer.from([0, 0, 0, 1, 5]);
const FRAME_LIMIT = 262144;
const MAX_OUTPUTS = 16;
export const MAX_REPLY = 1 + 64 + 64 + 1 + MAX_OUTPUTS * 64;

export function isHex(value: unknown, bytes: number): value is string {
  return (
    typeof value === "string" &&
    value.length === bytes * 2 &&
    !/[^0-9a-f]/.test(value)
  );
}

// This writes the IPC envelope. The signed move itself reaches C byte for byte.
export function encodeCheckMove(check: MoveCheck): Buffer {
  const { policy, auths, wire } = check;
  if (!Array.isArray(auths) || auths.length > 16)
    throw new RangeError("Expected at most 16 authorizer records");
  if (typeof wire !== "string" && !(wire instanceof Uint8Array))
    throw new TypeError("Invalid native transfer bytes");
  const wireLength =
    typeof wire === "string" ? wire.length / 2 : wire.byteLength;
  // Header (67), wire length (4), and 143 fixed bytes per authorizer.
  const size =
    71 +
    wireLength +
    auths.reduce(
      (n, a) =>
        n + 143 + (a.public_key.length + a.consensus_public_key.length) / 2,
      0,
    );
  if (!Number.isSafeInteger(size) || size > FRAME_LIMIT)
    throw new RangeError("Invalid worker frame length");
  const buf = Buffer.allocUnsafe(4 + size);
  let offset = 4;
  function integer(value: number, bytes: number) {
    if (!Number.isSafeInteger(value) || value < 0 || value >= 2 ** (8 * bytes))
      throw new RangeError("Unsigned worker field exceeds its width");
    offset = buf.writeUIntBE(value, offset, bytes);
  }
  function u64(value: string) {
    if (
      typeof value !== "string" ||
      value.length > 20 ||
      !/^(0|[1-9][0-9]*)$/.test(value)
    )
      throw new TypeError("Expected a decimal uint64 string");
    offset = buf.writeBigUInt64BE(BigInt(value), offset);
  }
  function hex(value: string, bytes: number) {
    if (offset + bytes > buf.length || !isHex(value, bytes))
      throw new RangeError("Invalid hex field or worker frame length");
    offset += buf.write(value, offset, bytes, "hex");
  }
  function field(value: string, width: number) {
    if (typeof value !== "string") throw new TypeError("Expected a hex string");
    const bytes = value.length / 2;
    integer(bytes, width);
    hex(value, bytes);
  }

  integer(1, 1);
  hex(policy.chain_id, 32);
  integer(policy.spend_suites, 4);
  integer(policy.receive_suites, 4);
  integer(policy.consensus_suites, 4);
  integer(policy.kinds, 4);
  integer(policy.amount_rule, 1);
  u64(policy.max_expiry_ms);
  u64(check.now_ms);
  integer(auths.length, 1);
  for (const auth of auths) {
    integer(auth.kind, 1);
    hex(auth.id, 64);
    u64(auth.amount);
    integer(auth.suite, 1);
    hex(auth.commitment, 64);
    field(auth.public_key, 2);
    integer(auth.consensus_suite, 1);
    field(auth.consensus_public_key, 2);
  }
  if (typeof wire === "string") field(wire, 4);
  else {
    integer(wireLength, 4);
    buf.set(wire, offset);
    offset += wireLength;
  }
  if (offset !== buf.length)
    throw new Error("Incomplete native verifier frame");
  buf.writeUInt32BE(offset - 4);
  return buf.subarray(0, offset);
}

export function decodeMoveVerdict(body: Buffer): MoveVerdict {
  if (body[0] === 0 && body.length === 3) {
    const code = body.readUInt16BE(1);
    if (code >= 1 && code <= 12) return { status: "rejected", code };
  }
  if (body[0] === 2 && body.length === 1)
    throw new Error("Native verifier reported a local fault");
  const outputs = body[129];
  if (
    body[0] !== 1 ||
    outputs === undefined ||
    outputs > MAX_OUTPUTS ||
    body.length !== 130 + 64 * outputs
  )
    throw new Error("Invalid native move reply");
  const outputIds: string[] = [];
  const move = body.subarray(1, 65);
  for (let offset = 130; offset < body.length; offset += 64) {
    const reported = body.subarray(offset, offset + 64);
    if (!outputId(move, outputIds.length).equals(reported))
      throw new Error("Inconsistent native output identifier");
    outputIds.push(reported.toString("hex"));
  }
  return {
    status: "accepted",
    moveId: body.toString("hex", 1, 65),
    witnessHash: body.toString("hex", 65, 129),
    outputIds,
  };
}
