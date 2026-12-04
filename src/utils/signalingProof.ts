import ondemos from "@ondemos/core";
import {
  checkContactProof,
  isContactProofHex,
  type readSigningIdentityId,
} from "../../vendor/p2party-contact-verifier/contact-verifier.mjs";
import type { SignalingIdentityPolicy } from "./signalingIdentity";

export type VerifySignature = (
  message: Uint8Array,
  signature: Uint8Array,
  publicKey: Uint8Array,
) => Promise<boolean>;

type LibdemosModule = NonNullable<Parameters<typeof ondemos.verify>[3]>;

/**
 * The longest message the shared verifier module takes. A login proof is
 * under 300 bytes and a relay grant proof under 1 KiB; anything longer is
 * verified on a module of its own, as before.
 */
export const SHARED_VERIFIER_MESSAGE_BYTES = 16 * 1024;

let sharedModule: Promise<LibdemosModule> | undefined;

/** One libdemos instance for the process, built on first use. */
const sharedVerifierModule = (): Promise<LibdemosModule> => {
  const loading = (sharedModule ??= ondemos
    .loadWasmModule({
      wasmMemory: ondemos.loadWasmMemory.verify(SHARED_VERIFIER_MESSAGE_BYTES),
    })
    .catch((error: unknown) => {
      if (sharedModule === loading) sharedModule = undefined;
      throw error;
    }));
  return loading;
};

/**
 * Ed25519 verification by libsodium's crypto_sign_verify_detached, as
 * `ondemos.verify` runs it, on one WebAssembly instance kept for the process.
 *
 * `ondemos.verify` without a module builds a fresh WebAssembly.Memory (512
 * KiB) and instantiates the whole libdemos module for every call: 3 ms of CPU
 * and half a megabyte per verification in flight, which stalled the event
 * loop for seconds in a reconnect storm. Given a module, it runs the same
 * libsodium code without awaiting anything, so concurrent calls cannot
 * interleave inside one instance, and it frees what it allocates. The
 * verdicts are libsodium's in both cases (tests/utils/signalingProof.test.ts
 * checks them against the per-call path, small-order and non-canonical
 * inputs included). A message longer than the shared memory takes, or a
 * failure inside the shared instance, goes to the per-call path; the instance
 * that failed is not used again.
 */
export const verifyEd25519: VerifySignature = async (
  message,
  signature,
  publicKey,
) => {
  if (message.length > SHARED_VERIFIER_MESSAGE_BYTES)
    return ondemos.verify(message, signature, publicKey);
  const loading = sharedVerifierModule();
  const module = await loading;
  try {
    return await ondemos.verify(message, signature, publicKey, module);
  } catch {
    if (sharedModule === loading) sharedModule = undefined;
    return ondemos.verify(message, signature, publicKey);
  }
};

export function signingProofFits(
  identity: NonNullable<ReturnType<typeof readSigningIdentityId>>,
  publicKey: string,
  signature: unknown,
): signature is string {
  return (
    typeof signature === "string" &&
    (identity.credential
      ? isContactProofHex(signature) &&
        signature.startsWith(publicKey.slice(0, 2))
      : /^[0-9a-f]{128}$/.test(signature))
  );
}

export async function verifySignalingProof(
  identity: NonNullable<ReturnType<typeof readSigningIdentityId>>,
  signature: string,
  message: Uint8Array<ArrayBuffer>,
  policy: SignalingIdentityPolicy,
  verifyEd25519Signature: VerifySignature = verifyEd25519,
) {
  const credential = identity.credential;
  const proof = Uint8Array.fromHex(signature);
  return credential
    ? await checkContactProof(
        "login",
        proof,
        credential,
        new Uint8Array(await crypto.subtle.digest("SHA-512", message)),
        (suite, signature, digest, publicKey, context) => {
          if (!policy.verifyPostQuantum)
            throw new Error("Native signing verifier unavailable");
          return policy.verifyPostQuantum({
            suite,
            signature,
            message: digest,
            publicKey,
            context,
          });
        },
      )
    : await verifyEd25519Signature(
        message,
        proof,
        Uint8Array.fromHex(identity.publicKey),
      );
}
