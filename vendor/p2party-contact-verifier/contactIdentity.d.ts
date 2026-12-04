/** Native suite numbers and canonical byte widths from the p2party native signer. */
export declare const contactSuites: Readonly<{
    "ML-DSA-65": Readonly<{
        id: 1;
        seed: 32;
        publicKey: 1952;
        signature: 3309;
    }>;
    "SLH-DSA-SHA2-192s": Readonly<{
        id: 2;
        seed: 72;
        publicKey: 48;
        signature: 16224;
    }>;
}>;
export type ContactPqSuite = keyof typeof contactSuites;
export declare function isContactPqSuite(name: unknown): name is ContactPqSuite;
export interface ContactCredential {
    readonly suite: ContactPqSuite;
    /** Version 2 SHA-512 commitment to the suite and its complete public signing key. */
    readonly fingerprint: string;
}
export interface ContactSigningKey extends ContactCredential {
    /** Secret material. The owner wipes it on replacement, failure or lock. */
    readonly seed: Uint8Array;
}
export interface ContactSignatureProvider {
    openNativeKey(suite: number, seed: Uint8Array): {
        readonly publicKey: Uint8Array;
        sign(digest: Uint8Array, context: Uint8Array): Uint8Array;
        lock(): void;
    };
    verifyNativeSignature(suite: number, signature: Uint8Array, digest: Uint8Array, publicKey: Uint8Array, context: Uint8Array): boolean;
}
export interface SessionContactAuthentication {
    readonly local?: ContactSigningKey;
    /** Must be pinned or accepted through the application's authenticated invitation. */
    readonly peer?: ContactCredential;
    readonly provider: ContactSignatureProvider;
}
export declare function requireContactCredential(value: ContactCredential): void;
/** Distinct wire namespaces prevent a compact routing key from authorizing a
 * fingerprint that was pinned under a post-quantum signing suite. */
export declare function signingIdentityId(key: string | ContactCredential): string;
export declare function readSigningIdentityId(value: unknown): {
    publicKey: string;
    credential?: ContactCredential;
} | undefined;
export declare function contactProofBytes(suite: ContactPqSuite): number;
export declare function isContactProofHex(value: unknown): value is string;
export type IdentitySigningSuite = "Ed25519" | ContactPqSuite;
/** Apply an application policy to subsequent authentication attempts. An empty set suspends authentication. */
export declare function setAllowedIdentitySigningSuites(suites: readonly IdentitySigningSuite[]): void;
export declare function defaultSigningSuite(): IdentitySigningSuite;
export declare function requireAllowedSigningSuite(suite: IdentitySigningSuite): void;
export declare function signingSecretBytes(id: Uint8Array): number | undefined;
export declare function isSigningKeyPairHex(id: string, secret: string): boolean;
export declare function isSigningProofHex(proof: unknown): proof is string;
