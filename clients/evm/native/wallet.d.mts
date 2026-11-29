export function nativeHash(tag: string, data: Uint8Array): Uint8Array;
export function nativeKeccak(data: Uint8Array): Uint8Array;
export function nativePaymentBody(wire: Uint8Array): number;
export function nativeOwner(
  chain: Uint8Array,
  suite: number,
  nonceHash: Uint8Array,
  keyHash: Uint8Array,
): Uint8Array;
export function nativeStatement(
  chain: Uint8Array,
  suite: number,
  current: Uint8Array,
  previous: Uint8Array,
  action: Uint8Array,
  expiry: bigint,
): Uint8Array;
export function verifyNativeSignature(
  suite: number,
  signature: Uint8Array,
  digest: Uint8Array,
  publicKey: Uint8Array,
  context?: Uint8Array,
): boolean;
export function openNativeKey(
  suite: number,
  material: Uint8Array,
  expanded?: boolean,
): {
  suite: number;
  publicKey: Uint8Array;
  expanded(): Uint8Array;
  sign(digest: Uint8Array, context?: Uint8Array): Uint8Array;
  lock(): void;
};
