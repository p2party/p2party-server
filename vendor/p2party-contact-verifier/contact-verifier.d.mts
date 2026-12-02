import { type ContactCredential, type ContactPqSuite, type ContactSignatureProvider } from "./contactIdentity";
export { contactSuites, contactProofBytes, isContactPqSuite, isContactProofHex, isSigningProofHex, readSigningIdentityId, signingIdentityId, type ContactCredential, type ContactPqSuite, type IdentitySigningSuite, } from "./contactIdentity";
declare const proofContexts: {
    readonly session: "p2party/session/contact-proof/v1";
    readonly login: "p2party/signaling/login-proof/v1";
    readonly group: "p2party/private-group/record-proof/v1";
};
export type ProofUse = keyof typeof proofContexts;
export declare function proofContext(use: ProofUse): Uint8Array;
export declare function fingerprint(suite: ContactPqSuite, pub: Uint8Array): Promise<string>;
type NativeVerify = (...args: Parameters<ContactSignatureProvider["verifyNativeSignature"]>) => boolean | Promise<boolean>;
/** Verify the suite, the pinned full-key commitment and the purpose-bound signature.
 * Native verifier failures propagate separately from a negative cryptographic verdict. */
export declare function checkContactProof(use: ProofUse, received: Uint8Array, peer: ContactCredential, digest: Uint8Array, verify: NativeVerify): Promise<boolean>;
