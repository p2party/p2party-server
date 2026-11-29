import createProvider from "./provider.mjs";

let provider;
const utf8 = new TextEncoder();
const sizes = [
  null,
  [1952, 4032, 3309],
  [48, 96, 16224],
  [2592, 4896, 4627],
  [64, 128, 29792],
];
function widths(suite) {
  if (!Number.isInteger(suite) || !sizes[suite])
    throw new Error("Unknown wallet suite");
  return sizes[suite];
}
function field(bytes, size) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== size)
    throw new Error("Unexpected native wallet field size");
  return bytes;
}
function scope(work) {
  if (!provider) {
    // Emscripten returns a promise even in synchronous compilation mode.
    // The exports are installed on the supplied module before the factory returns.
    const instance = {};
    createProvider(instance).catch(() => {});
    if (!instance.HEAPU8 || typeof instance._malloc !== "function")
      throw new Error("Compiled wallet crypto unavailable");
    provider = instance;
  }
  const mod = provider;
  const allocations = [];
  function alloc(length) {
    if (!Number.isSafeInteger(length) || length < 0 || length > 262144)
      throw new RangeError("Invalid native buffer size");
    const pointer = mod._malloc(Math.max(length, 1));
    if (!pointer) throw new Error("Native wallet memory unavailable");
    allocations.push([pointer, length]);
    return pointer;
  }
  function put(data) {
    if (!(data instanceof Uint8Array))
      throw new TypeError("Expected native bytes");
    const pointer = alloc(data.length);
    mod.HEAPU8.set(data, pointer);
    return pointer;
  }
  function get(length, fill) {
    const pointer = alloc(length);
    if (fill(pointer) !== 1) throw new Error("Native wallet operation failed");
    return mod.HEAPU8.slice(pointer, pointer + length);
  }
  try {
    return work(mod, put, get);
  } finally {
    for (const [pointer, length] of allocations)
      mod._wallet_release(pointer, length);
  }
}
function string(value) {
  if (
    typeof value !== "string" ||
    value.length > 255 ||
    /[^\x20-\x7e]/.test(value)
  )
    throw new Error("Invalid signing context");
  return Uint8Array.from([...utf8.encode(value), 0]);
}
export function nativeHash(tag, data) {
  const header = tag ? string(tag) : null;
  const hash = globalThis.Bun?.CryptoHasher
    ? new globalThis.Bun.CryptoHasher("sha512")
    : globalThis.process
        ?.getBuiltinModule?.("node:crypto")
        ?.createHash("sha512");
  if (hash) {
    if (header)
      hash
        .update(Uint8Array.of(header.length - 1))
        .update(header.subarray(0, -1));
    return new Uint8Array(hash.update(data).digest());
  }
  return scope((m, put, get) =>
    get(64, (out) =>
      m._wallet_hash(put(string(tag)), put(data), data.length, out),
    ),
  );
}
let keccakName;
export function nativeKeccak(data) {
  const crypto = globalThis.process?.getBuiltinModule?.("node:crypto");
  if (crypto) {
    keccakName ??=
      crypto.getHashes().find((name) => /^keccak-?256$/i.test(name)) ?? false;
    if (keccakName)
      return new Uint8Array(
        crypto.createHash(keccakName).update(data).digest(),
      );
  }
  return scope((m, put, get) =>
    get(32, (out) => m._wallet_keccak(put(data), data.length, out)),
  );
}
export function nativeOwner(chain, suite, nonceHash, keyHash) {
  widths(suite);
  return scope((m, put, get) =>
    get(64, (out) =>
      m._demos_ledger_owner_v2(
        put(field(chain, 32)),
        suite,
        put(field(nonceHash, 64)),
        put(field(keyHash, 64)),
        out,
      ) === 0
        ? 1
        : 0,
    ),
  );
}
export function nativeStatement(
  chain,
  suite,
  current,
  previous,
  action,
  expiry,
) {
  widths(suite);
  if (typeof expiry !== "bigint" || expiry < 0n || expiry > 0xffffffffffffffffn)
    throw new Error("Invalid proof expiry");
  return scope((m, put, get) =>
    get(64, (out) => {
      m._demos_ledger_statement(
        put(field(chain, 32)),
        suite,
        put(field(current, 64)),
        put(field(previous, 64)),
        put(field(action, 64)),
        expiry,
        out,
      );
      return 1;
    }),
  );
}
export function verifyNativeSignature(
  suite,
  signature,
  digest,
  publicKey,
  context = new Uint8Array(),
) {
  const [pk, , sig] = widths(suite);
  if (!(context instanceof Uint8Array) || context.length > 255)
    throw new Error("Invalid signing context");
  const status = scope((m, put) =>
    m._wallet_verify(
      suite,
      put(field(publicKey, pk)),
      pk,
      put(context),
      context.length,
      put(field(digest, 64)),
      put(field(signature, sig)),
      sig,
    ),
  );
  if (status === -36) throw new Error("Native signature provider unavailable");
  return status === 0;
}
export function nativePaymentBody(wire) {
  if (!(wire instanceof Uint8Array) || wire.length > 32768) return 0;
  return scope((m, put) => m._wallet_payment_body(put(wire), wire.length));
}
export function openNativeKey(suite, material, expanded = false) {
  const [pk, sk, sig] = widths(suite);
  field(material, expanded ? sk : suite === 2 ? 72 : suite === 4 ? 96 : 32);
  let key = scope((m, put) =>
    m._wallet_key(suite, put(material), material.length, expanded ? 1 : 0),
  );
  if (!key) throw new Error("Invalid native signing key");
  const read = (size, secret) =>
    scope((m, _put, get) =>
      get(size, (out) => m._wallet_export(key, out, size, secret)),
    );
  try {
    const publicKey = read(pk, 0);
    return {
      suite,
      publicKey,
      expanded: () => read(sk, 1),
      sign(digest, context = new Uint8Array()) {
        if (
          !key ||
          context.length > 255 ||
          context.some((b) => b < 32 || b > 126)
        )
          throw new Error("Locked key or invalid context");
        const signature = scope((m, put, get) =>
          get(sig, (out) =>
            m._wallet_sign(
              key,
              suite,
              put(Uint8Array.from([...context, 0])),
              put(field(digest, 64)),
              out,
              sig,
            ),
          ),
        );
        if (
          !verifyNativeSignature(suite, signature, digest, publicKey, context)
        )
          throw new Error("Native signature self-check failed");
        return signature;
      },
      lock() {
        if (key) provider._wallet_lock(key);
        key = 0;
      },
    };
  } catch (error) {
    provider._wallet_lock(key);
    throw error;
  }
}
