import { createHash, createPublicKey, verify } from "node:crypto";
import {
  signTransfer,
  receiveOwner,
  receiveOwnerFromNonceHash,
  transferIds,
  lengths,
  type Hex,
  type Unit,
  type LocalSigner,
} from "../../clients/evm/src/wire.ts";
import { isSuite } from "../../clients/evm/src/suites.ts";
import { PAYOUT_BYTE_BUDGET } from "../../clients/evm/src/payout.ts";
import {
  checkPinnedGenesis,
  type LedgerConfig,
} from "../../src/ledger/config.ts";
import { readOperator } from "../checkpoint-crypto.mjs";
import { digest, fields, fixed, hex, u32 } from "./committee.mjs";
import { anchorAuthor, signedWireId, vertexId } from "./dag.mjs";
import { executionSubject, verifyExecutionCertificate } from "./execution.mjs";
import { createOrderedLedger } from "./native-replay.ts";

type Terms = {
  epoch: number;
  activeThroughRound: number;
  exitDelayRounds: number;
  payoutWireBytes?: number;
};
type Network = { chainId: Hex; genesisHash: Hex };
type Bond = {
  validatorPublicKey: string;
  wire: Hex;
  nonceHash: Hex;
  signature: Hex;
};
export type StakeManifest = Terms & { bonds: Bond[] };
type Header = {
  committeeId: string;
  round: number;
  author: number;
  parents: string[];
  moves: string[];
};
export type Succession = {
  header: Header;
  ordered: string[];
  certificate: unknown;
  manifest: StakeManifest;
};
type Ledger = ReturnType<typeof createOrderedLedger>;
type ActiveSnapshot = (
  ordered: readonly string[],
) => ReturnType<Ledger["snapshot"]>;
type StakeEpoch = {
  registryId: string;
  replay: Ledger["replay"];
  snapshot: ActiveSnapshot;
  prepareSuccessor: (step: Succession) => Promise<StakeEpoch>;
  settle: (
    header: Header,
    certificate: unknown,
    ordered: readonly string[],
    withdrawals: readonly string[],
  ) => ReturnType<Ledger["snapshot"]>;
  committee: Readonly<
    Network & {
      registryId: string;
      committeeId: string;
      epoch: number;
      activeThroughRound: number;
      terminalRound: number;
      operators: readonly ReturnType<typeof readOperator>[];
      weights: readonly bigint[];
      totalWeight: bigint;
      payoutWireBytes?: number;
      bondedOutputs: readonly string[];
      replay: Ledger["replay"];
      successorRegistry: (step: Succession) => Promise<string>;
    }
  >;
};
type Predecessor = {
  accepted: string[];
  unspent: Awaited<ReturnType<Ledger["snapshot"]>>["unspent"];
  closingSubject: string;
  orderHash: string;
};

function checkedTerms({
  epoch,
  activeThroughRound,
  exitDelayRounds,
  payoutWireBytes,
}: Terms) {
  const encoded = [u32(epoch), u32(activeThroughRound), u32(exitDelayRounds)];
  if (
    activeThroughRound < 2 ||
    activeThroughRound % 2 ||
    exitDelayRounds < 2 ||
    exitDelayRounds % 2 ||
    activeThroughRound + exitDelayRounds + 2 > 0xffffffff
  )
    throw Error(
      "Stake epoch requires even active and delay rounds of at least two",
    );
  if (payoutWireBytes !== undefined) {
    if (payoutWireBytes !== PAYOUT_BYTE_BUDGET)
      throw Error("Unsupported stake payout byte budget");
    encoded.push(Buffer.from("PL3", "ascii"), u32(payoutWireBytes));
  }
  return encoded;
}
function bondIntent(
  network: Network,
  terms: Terms,
  validatorId: string,
  moveId: Hex,
  nonceHash: Hex,
  closingSubject?: string,
) {
  return digest(
    closingSubject === undefined ? "stake-bond" : "successor-stake-bond",
    fixed(network.chainId, 32),
    fixed(network.genesisHash, 32),
    ...(closingSubject === undefined ? [] : [fixed(closingSubject, 64)]),
    ...checkedTerms(terms),
    fixed(validatorId, 64),
    fixed(moveId, 64),
    fixed(nonceHash, 64),
  );
}
/** Both signatures belong to the funding owner. Keep the fresh reclaim nonce. */
export async function signStakeBond(
  network: Network,
  terms: Terms,
  validatorPublicKey: string,
  input: Unit,
  owner: LocalSigner,
  inputNonce: Uint8Array,
  reclaimNonce: Uint8Array,
  closingSubject?: string,
): Promise<Bond> {
  const target = readOperator(validatorPublicKey);
  const nonceHash = hex(
    createHash("sha512").update(reclaimNonce).digest(),
  ) as Hex;
  const recipient = receiveOwner(owner, reclaimNonce);
  const wire = await signTransfer(
    { chainId: network.chainId, input, recipient, expiryHeight: 0n },
    owner,
    inputNonce,
  );
  const moveId = transferIds(wire, network.chainId).id;
  const signature = hex(
    Buffer.from(
      await owner.sign(
        bondIntent(
          network,
          terms,
          target.keyId,
          moveId,
          nonceHash,
          closingSubject,
        ),
      ),
    ),
  ) as Hex;
  return { validatorPublicKey, wire, nonceHash, signature };
}

/** Only local, genesis-funded fixtures use this bootstrap registry. Pin its ID
 * independently on each validator before voting. No network-facing stake RPC. */
export async function buildStakeEpoch(
  sourceConfig: LedgerConfig,
  nativeBin: string,
  sourceManifest: StakeManifest,
  expectedRegistryId?: string,
): Promise<StakeEpoch> {
  return makeEpoch(sourceConfig, nativeBin, sourceManifest, expectedRegistryId);
}
async function makeEpoch(
  sourceConfig: LedgerConfig,
  nativeBin: string,
  sourceManifest: StakeManifest,
  expectedRegistryId?: string,
  previous?: Predecessor,
): Promise<StakeEpoch> {
  const config = structuredClone(sourceConfig);
  const network: Network = {
    chainId: config.chainId as Hex,
    genesisHash: ("0x" + config.genesisHash) as Hex,
  };
  checkPinnedGenesis(config, network);
  const manifest = structuredClone(sourceManifest);
  fields(manifest, [
    "epoch",
    "activeThroughRound",
    "exitDelayRounds",
    "bonds",
    ...(manifest.payoutWireBytes === undefined ? [] : ["payoutWireBytes"]),
  ]);
  const encodedTerms = checkedTerms(manifest);
  if (
    !Array.isArray(manifest.bonds) ||
    manifest.bonds.length < 2 ||
    manifest.bonds.length > config.units.length
  )
    throw Error("Invalid stake bond count");
  const funding = new Map(config.units.map((unit) => [unit.id, unit]));
  const inputs = new Set<string>(),
    locked = new Set<string>();
  const keys = new Map<string, ReturnType<typeof readOperator>>();
  const byOperator = new Map<string, bigint>();
  const deposits = manifest.bonds
    .map((bond) => {
      fields(bond, ["validatorPublicKey", "wire", "nonceHash", "signature"]);
      const validator = readOperator(bond.validatorPublicKey);
      const ids = transferIds(bond.wire, network.chainId);
      const source = previous
        ? previous.unspent(ids.inputId)
        : funding.get(ids.inputId);
      if (!source || inputs.has(ids.inputId) || locked.has(ids.outputId))
        throw Error("Absent or duplicate funding unit");
      const raw = fixed(bond.wire, (bond.wire.length - 2) / 2);
      const suite = raw[114];
      if (
        !isSuite(suite) ||
        suite !== source.suite ||
        suite !== raw[115] ||
        !(config.spendMask & (1 << (suite - 1))) ||
        !(config.receiveMask & (1 << (suite - 1)))
      )
        throw Error("Bond requires a spendable reclaim suite");
      const { key, algorithm, signature } = lengths(suite);
      const rawKey = raw.subarray(244, 244 + key);
      const reclaim = receiveOwnerFromNonceHash(
        { suite, publicKey: rawKey },
        fixed(bond.nonceHash, 64),
      );
      if (reclaim.commitment !== hex(raw.subarray(116, 180)))
        throw Error("Reclaim commitment must belong to the funding key");
      const publicKey = createPublicKey({
        key: rawKey,
        format: "raw-public",
        asymmetricKeyType: algorithm,
      });
      if (
        !verify(
          null,
          bondIntent(
            network,
            manifest,
            validator.keyId,
            ids.id,
            bond.nonceHash,
            previous?.closingSubject,
          ),
          publicKey,
          fixed(bond.signature, signature),
        )
      )
        throw Error("Invalid owner stake authorization");
      const weight = BigInt(source.weight);
      if (weight !== raw.readBigUInt64BE(98))
        throw Error("Incorrect bond weight");
      inputs.add(ids.inputId);
      locked.add(ids.outputId);
      keys.set(validator.keyId, validator);
      byOperator.set(
        validator.keyId,
        (byOperator.get(validator.keyId) ?? 0n) + weight,
      );
      return { ...ids, wire: bond.wire, keyId: validator.keyId, weight };
    })
    .sort((a, b) => (a.inputId < b.inputId ? -1 : 1));
  if (keys.size < 2 || keys.size > 16)
    throw Error("Expected 2 to 16 stake targets");
  const operators = Object.freeze(
    [...keys.values()].sort((a, b) => (a.keyId < b.keyId ? -1 : 1)),
  );
  const weights = Object.freeze(
    operators.map((key) => byOperator.get(key.keyId)!),
  );
  const totalWeight = weights.reduce((a, b) => a + b, 0n);
  const prefix = [
    ...(previous?.accepted ?? []),
    ...deposits.map((deposit) => deposit.wire),
  ];
  const ledger = createOrderedLedger(
    config,
    { ...network, payoutWireBytes: manifest.payoutWireBytes },
    nativeBin,
  );
  const registryId = hex(
    digest(
      previous ? "successor-stake-registry" : "stake-registry",
      fixed(network.chainId, 32),
      fixed(network.genesisHash, 32),
      ...(previous
        ? [fixed(previous.closingSubject, 64), fixed(previous.orderHash, 64)]
        : []),
      ...encodedTerms,
      u32(deposits.length),
      ...deposits.map((d) =>
        Buffer.concat([
          fixed(d.outputId, 64),
          fixed(d.keyId, 64),
          fixed("0x" + d.weight.toString(16).padStart(16, "0"), 8),
        ]),
      ),
    ),
  );
  if (expectedRegistryId !== undefined && expectedRegistryId !== registryId)
    throw Error("Stake registry differs from local pin");
  const initial = await ledger.replay(prefix);
  if (BigInt(initial.height) !== BigInt(prefix.length))
    throw Error("Native replay rejected a funding transfer");
  const isLockedSpend = (wire: string) => {
    if (typeof wire !== "string") return false;
    const start = wire.startsWith("0x504c0301") ? 118 : 70;
    return locked.has("0x" + wire.slice(start, start + 128));
  };
  const epochPrefix = (ordered: readonly string[]) => [
    ...prefix,
    ...ordered.filter((wire) => !isLockedSpend(wire)),
  ];
  // Empty DAG rounds and simultaneous wallet reads often request exactly the
  // same finalized history. Reuse one local replay, including work in flight.
  let lastView:
    { wires: string[]; view: ReturnType<Ledger["snapshot"]> } | undefined;
  const snapshot = (ordered: readonly string[]) => {
    if (
      lastView &&
      ordered.length === lastView.wires.length &&
      ordered.every((wire, index) => wire === lastView!.wires[index])
    )
      return lastView.view;
    const wires = [...ordered];
    const view = ledger
      .snapshot(epochPrefix(wires), (wire) => !isLockedSpend(wire))
      .then((result) => {
        Object.freeze(result.roots);
        return Object.freeze(result);
      });
    lastView = { wires, view };
    view.catch(() => {
      if (lastView?.view === view) lastView = undefined;
    });
    return view;
  };
  const replay = async (ordered: readonly string[]) => ({
    ...(await snapshot(ordered)).roots,
  });

  const committee = Object.freeze({
    ...network,
    ...(manifest.payoutWireBytes && {
      payoutWireBytes: manifest.payoutWireBytes,
    }),
    epoch: manifest.epoch,
    activeThroughRound: manifest.activeThroughRound,
    terminalRound: manifest.activeThroughRound + manifest.exitDelayRounds,
    operators,
    weights,
    totalWeight,
    registryId,
    replay,
    successorRegistry: async (step: Succession) =>
      (await prepareSuccessor(step)).registryId,
    bondedOutputs: Object.freeze([...locked].sort()),
    committeeId: hex(digest("stake-committee", fixed(registryId, 64))),
  });
  // Replay on a successor verifies that the final anchor has the designated
  // round/leader, a weighted execution certificate, and identical local roots.
  // Only then are fresh owner-signed whole-unit withdrawals eligible.
  async function verifiedClose(
    terminalHeader: Header,
    certificate: unknown,
    ordered: readonly string[],
  ) {
    const header = structuredClone(terminalHeader),
      cert = structuredClone(certificate);
    const history = epochPrefix(ordered);
    if (
      header.round < committee.terminalRound ||
      header.author !== anchorAuthor(committee, header.round)
    )
      throw Error("Expected terminal stake anchor after the exit delay");
    const anchorId = vertexId(committee, header);
    const view = await ledger.snapshot(history);
    const checkpoint = verifyExecutionCertificate(
      committee,
      {
        ...network,
        committeeId: committee.committeeId,
        anchorId,
        ...view.roots,
      },
      cert,
    );
    return { view, checkpoint, history };
  }
  async function settle(
    terminalHeader: Header,
    certificate: unknown,
    ordered: readonly string[],
    withdrawals: readonly string[],
  ) {
    const exits = [...withdrawals];
    const { history } = await verifiedClose(
      terminalHeader,
      certificate,
      ordered,
    );
    if (
      !exits.every(
        (wire) => isLockedSpend(wire) && !wire.startsWith("0x504c0301"),
      )
    )
      throw Error("Settlement accepts only bonded inputs");
    // An early spend is discarded from the active prefix. Release requires
    // an explicit submission after the certified close.
    return ledger.snapshot([...history, ...exits]);
  }
  async function prepareSuccessor(input: Succession): Promise<StakeEpoch> {
    fields(input, ["header", "ordered", "certificate", "manifest"]);
    // A local peer runs up to 32 rounds with at most 16 moves per member per round.
    if (
      !Array.isArray(input.ordered) ||
      input.ordered.length > 32 * 16 * operators.length
    )
      throw Error("Invalid successor history size");
    const {
      header,
      ordered,
      certificate,
      manifest: next,
    } = structuredClone(input);
    if (next.epoch !== manifest.epoch + 1)
      throw Error("Expected the next stake epoch");
    if (next.payoutWireBytes !== manifest.payoutWireBytes)
      throw Error("Successor replay requires the same payout profile");
    const moveIds = ordered.map((wire) =>
      signedWireId(network.chainId, wire, manifest.payoutWireBytes),
    );
    if (new Set(moveIds).size !== moveIds.length)
      throw Error("Repeated move in ordered prefix");
    const orderHash = hex(
      digest(
        "stake-ordered-prefix",
        u32(moveIds.length),
        ...moveIds.map((id) => fixed(id, 64)),
      ),
    );
    const { view, checkpoint } = await verifiedClose(
      header,
      certificate,
      ordered,
    );
    return makeEpoch(config, nativeBin, next, undefined, {
      accepted: view.acceptedWires(),
      unspent: view.unspent,
      closingSubject: executionSubject(committee, checkpoint),
      orderHash,
    });
  }
  return Object.freeze({
    committee,
    registryId,
    replay,
    snapshot,
    settle,
    prepareSuccessor,
  });
}
