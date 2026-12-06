import {
  isSuite,
  signatureSuites,
  type SuiteRetirement,
} from "../../clients/evm/src/suites.ts";
import { PAYOUT_BYTE_BUDGET } from "../../clients/evm/src/payout";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { execFileSync } from "node:child_process";
import {
  testnet1Upgrade,
  type UpgradeNetwork,
} from "../../clients/evm/src/upgrade";

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}
export const invalidParams = () => new RpcError(-32602, "Invalid params");
export function bytes(value: unknown, length: number): Buffer {
  if (
    typeof value !== "string" ||
    value.length !== length * 2 + 2 ||
    !/^0x[0-9a-f]+$/.test(value)
  )
    throw invalidParams();
  return Buffer.from(value.slice(2), "hex");
}
export function quantity(value: unknown, maximum = (1n << 63n) - 1n): bigint {
  if (
    typeof value !== "string" ||
    value.length > 18 ||
    !/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(value)
  )
    throw invalidParams();
  const n = BigInt(value);
  if (n > maximum) throw invalidParams();
  return n;
}
export const hex = (buffer: Buffer) => "0x" + buffer.toString("hex");
export const hexQuantity = (n: string | number | bigint) =>
  `0x${BigInt(n).toString(16)}` as const;
export type GenesisUnit = {
  id: string;
  weight: string;
  suite: number;
  commitment: string;
};
export type LedgerConfig = {
  chainId: string;
  rpcChainId: number;
  spendMask: number;
  receiveMask: number;
  suiteRetirements?: readonly SuiteRetirement[];
  units: GenesisUnit[];
  payoutWireBytes?: number;
  genesisHash: string;
  publishedGenesis?: { configSha512: string; id: string };
  verifier: string;
  corsOrigins: string[];
  upgrade?: UpgradeNetwork & {
    executable: string;
    sha512: string;
    rulesDigest: string;
    payoutHeight?: `0x${string}`;
    payoutWireBytes?: number;
  };
};

// SHA-512 commits to the canonical inputs from the v1 published ledger.
export function genesisCommitment(
  config: Pick<
    LedgerConfig,
    | "chainId"
    | "rpcChainId"
    | "spendMask"
    | "receiveMask"
    | "units"
    | "payoutWireBytes"
  >,
) {
  const { chainId, rpcChainId, spendMask, receiveMask } = config;
  const units = config.units.map(({ id, weight, suite, commitment }) => ({
    id,
    weight,
    suite,
    commitment,
  }));
  return createHash("sha512")
    .update(
      JSON.stringify({
        chainId,
        rpcChainId,
        spendMask,
        receiveMask,
        units,
        payoutWireBytes: config.payoutWireBytes,
      }),
    )
    .digest("hex");
}

const publishedTestnetGenesis = {
  configSha512:
    "6dfa1b0d27901e19d47ed8c4c56cbaa0c7bbcdd9f2b52130345fafb81bdfff7f8c737f1b6b84e3bd9ef2cf7508a0c23dacd129d59a0d1fd2966acb3024c14205",
  id: testnet1Upgrade.genesisHash.slice(2),
};

export function genesisFingerprint(
  config: Parameters<typeof genesisCommitment>[0] &
    Pick<LedgerConfig, "publishedGenesis">,
) {
  const sha512 = genesisCommitment(config);
  const known = config.chainId === testnet1Upgrade.chainId;
  const anchor =
    config.publishedGenesis ?? (known ? publishedTestnetGenesis : undefined);
  if (!anchor)
    throw Error(
      "Set LEDGER_PUBLISHED_GENESIS_CONFIG_SHA512 and LEDGER_PUBLISHED_GENESIS_ID from the authenticated existing v1 ledger. Creating a new v1 chain is retired.",
    );
  if (
    !/^[0-9a-f]{64}$/.test(anchor.id) ||
    sha512 !== anchor.configSha512 ||
    (known
      ? anchor.id !== publishedTestnetGenesis.id ||
        sha512 !== publishedTestnetGenesis.configSha512
      : anchor.id === publishedTestnetGenesis.id)
  )
    throw Error(
      "Published v1 genesis configuration or ledger identifier differs from its trusted pin.",
    );
  return anchor.id;
}

export function checkPinnedGenesis(
  config: LedgerConfig,
  network: { chainId: string; genesisHash: string },
) {
  if (
    config.chainId !== network.chainId ||
    "0x" + config.genesisHash !== network.genesisHash ||
    config.genesisHash !== genesisFingerprint(config)
  )
    throw new Error("Local genesis differs from pinned checkpoint network");
}

function suiteMask(suites: unknown): number {
  if (
    !Array.isArray(suites) ||
    !suites.length ||
    suites.length > signatureSuites.length ||
    new Set(suites).size !== suites.length ||
    !suites.every(isSuite)
  )
    throw new Error("Invalid ledger suite policy");
  return suites.reduce((mask, suite) => mask | (1 << (suite - 1)), 0);
}
function readLedgerFile(path: string, digest?: string) {
  const fd = openSync(path, "r");
  try {
    const limit = 1024 * 1024;
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit)
      throw new Error("Invalid ledger configuration file");
    const buffer = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const read = readSync(fd, buffer, used, buffer.length - used, null);
      if (!read) break;
      used += read;
    }
    if (used !== stat.size)
      throw new Error("Ledger configuration changed while reading");
    const raw = buffer.subarray(0, used);
    if (digest && createHash("sha512").update(raw).digest("hex") !== digest)
      throw new Error("Ledger suite policy file differs from its SHA-512 pin");
    return JSON.parse(raw.toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

function readSuiteRetirements(
  env: NodeJS.ProcessEnv,
  chainId: string,
  genesisHash: string,
  mask: number,
): SuiteRetirement[] {
  const path = env.LEDGER_SUITE_POLICY_FILE,
    digest = env.LEDGER_SUITE_POLICY_SHA512;
  if (path === undefined && digest === undefined) return [];
  if (!path || !isAbsolute(path) || !digest || !/^[a-f0-9]{128}$/.test(digest))
    throw new Error("Supply an absolute suite policy path and its SHA-512 pin");
  const doc = readLedgerFile(path, digest);
  if (
    doc?.version !== 1 ||
    doc.chainId !== chainId ||
    doc.genesisHash !== "0x" + genesisHash ||
    Object.keys(doc).length !== 4 ||
    !Array.isArray(doc.retirements) ||
    doc.retirements.length > signatureSuites.length
  )
    throw new Error("Invalid or foreign ledger suite policy");
  const seen = new Set<number>();
  return doc.retirements
    .map((rule: SuiteRetirement) => {
      if (
        !rule ||
        !isSuite(rule.suite) ||
        !(mask & (1 << (rule.suite - 1))) ||
        seen.has(rule.suite) ||
        Object.keys(rule).some(
          (key) =>
            !["suite", "stopReceivingAt", "stopSpendingAt"].includes(key),
        )
      )
        throw new Error("Invalid or duplicate ledger suite retirement");
      const receive = quantity(rule.stopReceivingAt);
      if (
        receive === 0n ||
        (rule.stopSpendingAt !== undefined &&
          quantity(rule.stopSpendingAt) < receive)
      )
        throw new Error(
          "Spending must retire at or after a positive receiving cutoff",
        );
      seen.add(rule.suite);
      return rule;
    })
    .sort((a: SuiteRetirement, b: SuiteRetirement) => a.suite - b.suite);
}
export function ledgerCorsOrigins(value: string | undefined): string[] {
  if (!value) return [];
  const origins = value.split(",");
  if (origins.length > 16 || value.length > 2048)
    throw new Error("Invalid LEDGER_CORS_ORIGINS");
  if (origins.length === 1 && origins[0] === "*") return origins;
  for (const origin of origins) {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw new Error("Invalid LEDGER_CORS_ORIGINS");
    }
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      url.origin !== origin ||
      (url.protocol !== "https:" && !(local && url.protocol === "http:"))
    )
      throw new Error("Invalid LEDGER_CORS_ORIGINS");
  }
  return [...new Set(origins)];
}
export function readGenesisConfiguration(file: string, chainId?: string) {
  const g = readLedgerFile(file);
  const keys = (v: object, allowed: string[]) =>
    Object.keys(v).every((k) => allowed.includes(k));
  if (
    !g ||
    typeof g !== "object" ||
    !keys(g, [
      "version",
      "chainId",
      "rpcChainId",
      "spendSuites",
      "receiveSuites",
      "units",
      "payoutWireBytes",
    ]) ||
    g.version !== 1 ||
    (chainId !== undefined && g.chainId !== chainId) ||
    (g.payoutWireBytes !== undefined &&
      g.payoutWireBytes !== PAYOUT_BYTE_BUDGET) ||
    !Number.isSafeInteger(g.rpcChainId) ||
    g.rpcChainId < 1 ||
    !Array.isArray(g.units) ||
    g.units.length > 4096
  )
    throw new Error("Invalid ledger genesis identity or units");
  const spendMask = suiteMask(g.spendSuites),
    receiveMask = suiteMask(g.receiveSuites);
  const ids = new Set<string>(),
    commitments = new Set<string>();
  const units: GenesisUnit[] = g.units.map((u: GenesisUnit) => {
    if (
      !u ||
      typeof u !== "object" ||
      !keys(u, ["id", "weight", "suite", "commitment"]) ||
      !isSuite(u.suite) ||
      !(spendMask & (1 << (u.suite - 1)))
    )
      throw new Error("Invalid genesis owner suite");
    bytes(u.id, 64);
    bytes(u.commitment, 64);
    const weight = quantity(u.weight, 1n << 63n);
    if (
      !weight ||
      weight & (weight - 1n) ||
      ids.has(u.id) ||
      commitments.has(u.commitment)
    )
      throw new Error("Invalid or duplicate genesis unit");
    ids.add(u.id);
    commitments.add(u.commitment);
    return {
      id: u.id,
      weight: u.weight,
      suite: u.suite,
      commitment: u.commitment,
    };
  });
  units.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  bytes(g.chainId, 32);
  return {
    chainId: g.chainId as string,
    rpcChainId: g.rpcChainId as number,
    spendMask,
    receiveMask,
    units,
    ...(g.payoutWireBytes !== undefined && {
      payoutWireBytes: PAYOUT_BYTE_BUDGET,
    }),
  };
}
export function ledgerConfig(env: NodeJS.ProcessEnv): LedgerConfig | undefined {
  if (env.LEDGER_ENABLED === undefined || env.LEDGER_ENABLED === "false")
    return;
  if (env.LEDGER_ENABLED !== "true")
    throw new Error("LEDGER_ENABLED must be true or false");
  const {
    LEDGER_CHAIN_ID: chainId,
    LEDGER_GENESIS_FILE: file,
    LEDGER_VERIFIER: verifier,
  } = env;
  if (!file || !verifier || !isAbsolute(file) || !isAbsolute(verifier))
    throw new Error(
      "Enabling the ledger requires absolute LEDGER_GENESIS_FILE and LEDGER_VERIFIER paths",
    );
  bytes(chainId, 32);
  const config = {
    ...readGenesisConfiguration(file, chainId),
    publishedGenesis:
      env.LEDGER_PUBLISHED_GENESIS_CONFIG_SHA512 === undefined &&
      env.LEDGER_PUBLISHED_GENESIS_ID === undefined
        ? undefined
        : {
            configSha512: env.LEDGER_PUBLISHED_GENESIS_CONFIG_SHA512 ?? "",
            id: env.LEDGER_PUBLISHED_GENESIS_ID ?? "",
          },
  };
  if (config.payoutWireBytes && !env.LEDGER_PAYOUT_GENESIS_ID)
    throw Error(
      "A funded v1 genesis requires its published LEDGER_PAYOUT_GENESIS_ID.",
    );
  const genesisHash = genesisFingerprint(config);
  const suiteRetirements = readSuiteRetirements(
    env,
    config.chainId,
    genesisHash,
    config.spendMask | config.receiveMask,
  );
  let upgrade: LedgerConfig["upgrade"];
  const payoutPin = env.LEDGER_PAYOUT_GENESIS_ID;
  if (
    payoutPin !== undefined ||
    env.LEDGER_V2_ACTIVATION_HEIGHT !== undefined
  ) {
    const funded = payoutPin !== undefined;
    const validNetwork = funded
      ? payoutPin === genesisHash &&
        chainId !== testnet1Upgrade.chainId &&
        env.LEDGER_V2_ACTIVATION_HEIGHT === "1"
      : env.LEDGER_V2_ACTIVATION_HEIGHT === "4" &&
        chainId === testnet1Upgrade.chainId &&
        "0x" + genesisHash === testnet1Upgrade.genesisHash;
    if (
      !validNetwork ||
      !env.LEDGER_V2_WORKER ||
      !isAbsolute(env.LEDGER_V2_WORKER) ||
      !/^[0-9a-f]{128}$/.test(env.LEDGER_V2_SHA512 ?? "")
    )
      throw new Error(
        funded
          ? "Invalid funded payout genesis, height or native worker pin"
          : "Invalid testnet upgrade identity, height or native worker pin",
      );
    upgrade = {
      ...testnet1Upgrade,
      ...(funded && {
        chainId: chainId as `0x${string}`,
        genesisHash: `0x${genesisHash}` as const,
        activationHeight: "0x1" as const,
        directSpendHeight: "0x1" as const,
        payoutHeight: "0x1" as const,
        ...(config.payoutWireBytes && {
          payoutWireBytes: config.payoutWireBytes,
        }),
      }),
      executable: env.LEDGER_V2_WORKER,
      sha512: env.LEDGER_V2_SHA512!,
    };
  }
  if (
    execFileSync(verifier, ["--version"], {
      timeout: 2000,
      killSignal: "SIGKILL",
      maxBuffer: 128,
      env: {},
      encoding: "utf8",
    }).trim() !== "demos-ledger-verify/1"
  )
    throw new Error("Unsupported native ledger verifier");
  return {
    ...config,
    genesisHash,
    suiteRetirements,
    verifier,
    ...(upgrade && { upgrade }),
    corsOrigins: ledgerCorsOrigins(env.LEDGER_CORS_ORIGINS),
  };
}
