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
export const isSigningIdentity = (value: unknown) =>
  !!readSigningIdentityId(value);

export function signalingIdentityConfig(env: NodeJS.ProcessEnv) {
  const executable = env.LEDGER_V2_WORKER;
  const sha256 = env.LEDGER_V2_SHA256;
  if (
    (executable !== undefined || sha256 !== undefined) &&
    (!executable ||
      !isAbsolute(executable) ||
      !sha256 ||
      !/^[0-9a-f]{64}$/.test(sha256))
  )
    throw new Error(
      "Identity verification needs an absolute LEDGER_V2_WORKER and its LEDGER_V2_SHA256 digest",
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
  if (requiresWorker && (!executable || !sha256))
    throw new Error(
      "Post-quantum signaling identities require a pinned native verifier",
    );
  return {
    suites: new Set(names as IdentitySigningSuite[]),
    worker:
      requiresWorker && executable && sha256
        ? {
            executable,
            sha256,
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
