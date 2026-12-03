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
  verifyEd25519: VerifySignature = ondemos.verify,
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
    : await verifyEd25519(
        message,
        proof,
        Uint8Array.fromHex(identity.publicKey),
      );
}
