import encoded from "./receipt-bytes.mjs";

let verifier;

/** Verify an RFC 9162 inclusion path with the ledger's SHA-512 tree.
 * The caller supplies a checkpoint authenticated independently of this proof. */
export function verifyLogInclusion(size, index, root, id, path) {
  if (
    typeof size !== "bigint" ||
    size < 1n ||
    size > 0x7fffffffffffffffn ||
    typeof index !== "bigint" ||
    index < 0n ||
    index >= size ||
    !Array.isArray(path) ||
    path.length > 63
  )
    return false;
  const hashes = [root, id, ...path];
  if (!hashes.every((hash) => hash instanceof Uint8Array && hash.length === 64))
    return false;
  if (!verifier) {
    const wasm =
      typeof Uint8Array.fromBase64 === "function"
        ? Uint8Array.fromBase64(encoded)
        : Uint8Array.from(atob(encoded), (character) =>
            character.charCodeAt(0),
          );
    const instance = new WebAssembly.Instance(new WebAssembly.Module(wasm));
    instance.exports._initialize();
    verifier = instance.exports;
  }
  const pointer = verifier.receipt_buffer();
  const inputs = new Uint8Array(
    verifier.memory.buffer,
    pointer,
    hashes.length * 64,
  );
  for (let i = 0; i < hashes.length; i++) inputs.set(hashes[i], i * 64);
  return verifier.receipt_verify(size, index, path.length) === 1;
}
