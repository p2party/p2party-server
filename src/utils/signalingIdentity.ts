import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import {
  contactSuites,
  readSigningIdentityId,
  type IdentitySigningSuite,
} from "../../vendor/p2party-contact-verifier/contact-verifier.mjs";
import { testnet1Upgrade } from "../../clients/evm/src/upgrade";
import {
  createVerifierPool,
  type VerifierPool,
} from "../ledger/v2/verifierPool";

export interface SignalingIdentityPolicy {
  readonly suites: ReadonlySet<IdentitySigningSuite>;
  readonly verifyPostQuantum?: VerifierPool["verifySignature"];
}
export const ed25519Only: SignalingIdentityPolicy = {
  suites: new Set(["Ed25519"]),
};
const isSigningIdentity = (value: unknown) => !!readSigningIdentityId(value);

/**
 * The peer id of an identity public key, derived from the key alone: a UUIDv4
 * wire shape over 122 domain-separated hash bits, not an authenticator. The
 * login answer names it and `pong` and the relay frames carry it back.
 */
export const provisionalPeerId = (publicKey: string): string => {
  if (!isSigningIdentity(publicKey))
    throw new Error("Invalid identity public key");
  const bytes = createHash("sha512")
    .update("p2party/signaling/peer-id/v2\0")
    .update(publicKey, "hex")
    .digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export function signalingIdentityConfig(env: NodeJS.ProcessEnv) {
  const executable = env.LEDGER_V2_WORKER;
  const sha512 = env.LEDGER_V2_SHA512;
  if (
    (executable !== undefined || sha512 !== undefined) &&
    (!executable ||
      !isAbsolute(executable) ||
      !sha512 ||
      !/^[0-9a-f]{128}$/.test(sha512))
  )
    throw new Error(
      "Identity verification needs an absolute LEDGER_V2_WORKER and its LEDGER_V2_SHA512 digest",
    );

  const available = ["Ed25519", ...Object.keys(contactSuites)];
  const names =
    env.SIGNALING_IDENTITY_SUITES === undefined
      ? executable
        ? available
        : ["Ed25519"]
      : env.SIGNALING_IDENTITY_SUITES.split(",").map((name) => name.trim());
  if (
    new Set(names).size !== names.length ||
    names.some((name) => !available.includes(name))
  )
    throw new Error(
      "SIGNALING_IDENTITY_SUITES must list distinct supported signing suites",
    );
  const requiresWorker = names.some((name) => name !== "Ed25519");
  if (requiresWorker && (!executable || !sha512))
    throw new Error(
      "Post-quantum signaling identities require a pinned native verifier",
    );
  return {
    suites: new Set(names as IdentitySigningSuite[]),
    worker:
      requiresWorker && executable && sha512
        ? {
            executable,
            sha512,
            rulesDigest: testnet1Upgrade.rulesDigest.slice(2),
            size: 2,
          }
        : undefined,
  };
}

export async function openSignalingIdentityPolicy(
  config: ReturnType<typeof signalingIdentityConfig>,
) {
  // Unauthenticated logins never occupy the workers that validate payments.
  const worker = config.worker && (await createVerifierPool(config.worker));
  return {
    suites: config.suites,
    verifyPostQuantum: worker?.verifySignature,
    close: () => worker?.close(),
  };
}
