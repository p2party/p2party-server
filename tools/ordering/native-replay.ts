import { timed, timedAsync, beginStage, endStage } from "./profile.ts";
import { verifyPayoutSignature } from "./payout-witness.ts";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { isAbsolute, join } from "node:path";
import {
  bytes,
  checkPinnedGenesis,
  hex,
  hexQuantity,
  RpcError,
  type LedgerConfig,
} from "../../src/ledger/config.ts";
import { validateTransfer, type StoredUnit } from "../../src/ledger/native.ts";
import { ReceiptTree } from "./receipt-tree.ts";
import { hasTransferHexLength } from "../../clients/evm/src/suites.ts";
import { isPayoutHex, parsePayout } from "../../clients/evm/src/payout.ts";
import { ledgerTransferIds } from "../../clients/evm/src/upgrade.ts";
import { validatePayout } from "../../src/ledger/payout.ts";
import { transferIds, type Hex } from "../../clients/evm/src/wire.ts";
import { stateClaimKinds, type WalletProof } from "./wallet-proof.ts";

export type ReplayRoots = {
  height: string;
  logRoot: string;
  stateRoot: string;
};
type Network = {
  chainId: string;
  genesisHash: string;
  payoutWireBytes?: number;
};

function readStateRoot(raw: Buffer) {
  // One lowercase 64-byte root with 0x and LF. Keep non-ASCII bytes invalid.
  if (raw.length !== 131 || raw[130] !== 10)
    throw Error("Malformed native state root");
  const root = raw.toString("latin1", 0, 130);
  bytes(root, 64);
  return root;
}

type ExecutionState = {
  units: Map<string, StoredUnit>;
  owners: Set<string>;
  receipts: { id: string; wire: string }[];
  moves: Map<string, number>;
  payoutIndices: Map<string, number>;
  seenWires: Set<string>;
  claims: { kind: keyof typeof stateClaimKinds; id: string }[];
};
type NativeState = {
  append(records: Buffer): Promise<Buffer>;
  proveAt?(expectedRoot: Buffer, kind: number, id: Buffer): Buffer | null;
};
type NativeBinding = ((request: Buffer) => Promise<Buffer | null> | null) & {
  createState?: () => NativeState;
};
type CheckedAuthorization = {
  source: StoredUnit;
  checked: ReturnType<typeof validateTransfer>;
};
const nativeLookahead = 4;
const maxCachedAuthorizations = 256;
const allowAll = () => true;

function encodeClaims(claims: ExecutionState["claims"], first: number) {
  const recordSize = 65;
  const records = Buffer.allocUnsafe((claims.length - first) * recordSize);
  for (let i = first; i < claims.length; i++) {
    const { kind, id } = claims[i]!;
    const offset = (i - first) * recordSize;
    records[offset] = stateClaimKinds[kind];
    bytes(id, 64).copy(records, offset + 1);
  }
  return records;
}

/** A cold replay starts at the pinned genesis. An exact extension can reuse
 * this validator's own completed prefix. Failed work never supplies state. */
export function createOrderedLedger(
  sourceConfig: LedgerConfig,
  committee: Network,
  nativeBin: string,
) {
  const config = {
    ...sourceConfig,
    units: sourceConfig.units.map((unit) => ({ ...unit })),
  };
  checkPinnedGenesis(config, committee);
  if (!isAbsolute(nativeBin))
    throw new Error("Supply an absolute native binary directory");
  const binding = join(nativeBin, "ordering-verify.node");
  // Operator-installed alongside the pinned CLIs. A broken binding fails closed.
  const verifyRequest: NativeBinding | undefined =
    sourceConfig.verifier === join(nativeBin, "demos-ledger-verify") &&
    existsSync(binding)
      ? createRequire(import.meta.url)(binding)
      : undefined;
  // A signature opens one immutable unit under this ledger's pinned policy.
  // The actual accepted height and all mutable state are checked on each use.
  // Object identity also separates fresh histories that recreate the same ID.
  const authorizations = new Map<string, CheckedAuthorization>();
  function verifySingle(
    candidate: string,
    wire: Buffer,
    source: StoredUnit,
    height: bigint,
  ) {
    if (!verifyRequest) return validateTransfer(config, height, source, wire);
    const cached = authorizations.get(candidate);
    if (cached?.source === source) return cached.checked;
    const checked = timedAsync("native.singleAuthorization", () =>
      validateTransfer(config, height, source, wire, undefined, verifyRequest),
    );
    // Rejections and provider failures are retryable on future requests.
    if (authorizations.size >= maxCachedAuthorizations) {
      const oldest = authorizations.keys().next();
      if (!oldest.done) authorizations.delete(oldest.value);
    }
    authorizations.set(candidate, { source, checked });
    void checked.catch(() => {
      if (authorizations.get(candidate)?.checked === checked)
        authorizations.delete(candidate);
    });
    return checked;
  }
  function stateTool(args: string[], input: string) {
    return execFileSync(join(nativeBin, "demos-ledger-state"), args, {
      input,
      env: {},
      timeout: 30_000,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024,
    });
  }
  function initialState(): ExecutionState {
    const state: ExecutionState = {
      units: new Map(),
      owners: new Set(),
      receipts: [],
      moves: new Map(),
      payoutIndices: new Map(),
      seenWires: new Set(),
      claims: [],
    };
    for (const unit of config.units) {
      state.units.set(unit.id, {
        id: bytes(unit.id, 64),
        suite: unit.suite,
        weight: BigInt(unit.weight).toString(),
        commitment: bytes(unit.commitment, 64),
        created: "0",
        spent: null,
      });
      state.owners.add(unit.commitment);
      state.claims.push({ kind: "owner", id: unit.commitment });
    }
    return state;
  }

  async function execute(
    orderedWires: readonly string[],
    allowsPending: (wire: string) => boolean,
    state: ExecutionState,
    tree: NativeState | undefined,
    firstClaim: number,
  ) {
    const { units, owners, receipts, moves, payoutIndices, seenWires, claims } =
      state;
    function nextInput(candidate: string, ordered: boolean) {
      const payout =
        committee.payoutWireBytes !== undefined &&
        isPayoutHex(candidate, committee.payoutWireBytes);
      if (
        typeof candidate !== "string" ||
        (!payout && !hasTransferHexLength(candidate.length)) ||
        !/^0x[0-9a-f]+$/.test(candidate)
      )
        return;
      if (seenWires.has(candidate)) return;
      if (ordered) seenWires.add(candidate);
      const wire = Buffer.from(candidate.slice(2), "hex");
      const offset = payout ? 58 : 34;
      const source = units.get(hex(wire.subarray(offset, offset + 64)));
      if (!source || source.spent !== null) return;
      const height = BigInt(receipts.length) + 1n;
      if (!payout) {
        const expiry = wire.readBigUInt64BE(106);
        if (expiry !== 0n && expiry < height) return;
      }
      if (!ordered) {
        if (payout) {
          let move;
          try {
            move = parsePayout(
              wire,
              config.chainId as Hex,
              committee.payoutWireBytes,
            );
          } catch {
            return;
          }
          if (
            move.expiry < height * 1000n ||
            move.outputs.some((o) => owners.has(o.commitment))
          )
            return;
        } else {
          if (owners.has(hex(wire.subarray(116, 180)))) return;
        }
      }
      return { wire, source, height, payout };
    }
    async function check(
      candidate: string,
      ordered: boolean,
      prepared?: CheckedAuthorization,
    ) {
      const next = timed("transfer.eligibility", () =>
        nextInput(candidate, ordered),
      );
      if (!next) return;
      const { wire, source, height } = next;
      let move;
      try {
        if (next.payout) {
          move = await timedAsync(
            ordered ? "execution.nativeCheck" : "admission.nativeCheck",
            () =>
              validatePayout(
                config,
                {
                  chainId: config.chainId as Hex,
                  genesisHash: committee.genesisHash as Hex,
                  payoutHeight: "0x1",
                  payoutWireBytes: committee.payoutWireBytes,
                },
                {
                  async verifySignature(check) {
                    return verifyPayoutSignature(check);
                  },
                },
                height,
                source,
                wire,
              ),
          );
        } else {
          const single = await timedAsync(
            ordered ? "execution.nativeCheck" : "admission.nativeCheck",
            () =>
              prepared?.source === source
                ? prepared.checked
                : verifySingle(candidate, wire, source, height),
          );
          const expected = timed("transfer.checkIds", () =>
            transferIds(candidate as Hex, config.chainId as Hex),
          );
          if (
            hex(single.id) !== expected.id ||
            hex(single.outputId) !== expected.outputId ||
            single.suite !== wire[115] ||
            !single.commitment.equals(wire.subarray(116, 180))
          )
            throw new Error(
              "Native verifier response disagrees with signed wire",
            );
          move = {
            id: single.id,
            outputs: [{ ...single, weight: source.weight }],
          };
        }
      } catch (err) {
        if (err instanceof RpcError && err.code === -32010) return;
        throw err;
      }
      const id = hex(move.id);
      if (
        moves.has(id) ||
        move.outputs.some(
          (o) => owners.has(hex(o.commitment)) || units.has(hex(o.outputId)),
        )
      )
        return;
      if (claims.length + 2 + move.outputs.length > 65536)
        throw new Error("Local state snapshot capacity exceeded");
      return { ...next, move, id };
    }
    // Start independent signatures in the native worker pool. Apply every
    // wire in exact DAG order. A dependent child takes the ordinary path
    // once its parent creates the input. No accepted height is predicted.
    function warmSingle(candidate: string) {
      const next = nextInput(candidate, false);
      if (!next || next.payout) return;
      return {
        source: next.source,
        checked: verifySingle(candidate, next.wire, next.source, next.height),
      };
    }
    let ahead: (CheckedAuthorization | undefined)[] = [];
    for (const [position, candidate] of orderedWires.entries()) {
      const slot = position % nativeLookahead;
      if (verifyRequest && slot === 0) {
        ahead = orderedWires
          .slice(position, position + nativeLookahead)
          .map((wire) => {
            const prepared = warmSingle(wire);
            // Keep the original result, including a provider failure, until
            // this position's state determines whether the wire is eligible.
            void prepared?.checked.catch(() => {});
            return prepared;
          });
      }
      const checked = await check(candidate, true, ahead[slot]);
      if (!checked) continue;
      const applying = beginStage();
      const { source, height, move, id, payout } = checked;
      // A previous checkpoint may still be serving a wallet proof.
      units.set(hex(source.id), { ...source, spent: height.toString() });
      moves.set(id, receipts.length);
      receipts.push({ id, wire: candidate });
      claims.push({ kind: "spent", id: hex(source.id) }, { kind: "move", id });
      for (const [index, item] of move.outputs.entries()) {
        const output = hex(item.outputId),
          owner = hex(item.commitment);
        units.set(output, {
          id: item.outputId,
          weight: item.weight,
          suite: item.suite,
          commitment: item.commitment,
          created: height.toString(),
          spent: null,
        });
        owners.add(owner);
        if (payout) payoutIndices.set(output, index);
        claims.push({ kind: "owner", id: owner });
      }
      endStage("execution.apply", applying);
    }
    let text: string | undefined;
    const exportClaims = () =>
      (text ??= claims.map(({ kind, id }) => kind + " " + id + "\n").join(""));
    let stateRoot: string;
    if (tree) {
      const records = timed("state.encodeClaims", () =>
        encodeClaims(claims, firstClaim),
      );
      const root = await timedAsync("state.merkleAppend", () =>
        tree.append(records),
      );
      if (root.length !== 64) throw Error("Expected one native state root");
      stateRoot = hex(root);
    } else {
      stateRoot = readStateRoot(stateTool(["root", "-"], exportClaims()));
    }
    const receiptTree = timed(
      "receipt.buildTree",
      () => new ReceiptTree(receipts.map((item) => bytes(item.id, 64))),
    );
    const roots: ReplayRoots = {
      height: hexQuantity(receipts.length),
      logRoot: hex(receiptTree.root()),
      stateRoot,
    };
    function inclusion(pos: number) {
      return receiptTree.inclusion(pos).map(hex);
    }
    function receipt(id: string) {
      const pos = moves.get(id);
      if (pos === undefined) return null;
      const wire = receipts[pos]!.wire as Hex;
      return {
        receipt: {
          ...ledgerTransferIds(wire, config.chainId as Hex),
          wire,
          index: hexQuantity(pos),
        },
        inclusion: inclusion(pos),
      };
    }
    const expectedStateRoot = tree?.proveAt ? bytes(stateRoot, 64) : undefined;
    function prove(unitId: string): WalletProof {
      const unit = units.get(unitId);
      if (!unit) throw new Error("Unknown unit");
      function proof(kind: keyof typeof stateClaimKinds, id: string) {
        if (tree?.proveAt && expectedStateRoot) {
          const current = timed("state.proveAtRoot", () =>
            tree.proveAt!(
              expectedStateRoot,
              stateClaimKinds[kind],
              bytes(id, 64),
            ),
          );
          if (current) return hex(current);
        }
        return timed("state.rebuildProof", () =>
          hex(stateTool(["prove", "-", kind, id], exportClaims())),
        );
      }
      const witnesses = {
        spent: proof("spent", unitId),
        owner: proof("owner", hex(unit.commitment)),
      };
      if (unit.created === "0") return { origin: "genesis", ...witnesses };
      const pos = Number(unit.created) - 1;
      const receipt = receipts[pos]!;
      return {
        origin: "transfer",
        index: hexQuantity(pos),
        wire: receipt.wire,
        ...(payoutIndices.has(unitId) && {
          outputIndex: payoutIndices.get(unitId)!,
        }),
        inclusion: inclusion(pos),
        move: proof("move", receipt.id),
        ...witnesses,
      };
    }
    // Only use stillEligible for immutable wires previously checked by the
    // native verifier. Admission and ordered execution share the full check.
    const stillEligible = (wire: string) =>
      allowsPending(wire) && Boolean(nextInput(wire, false));
    const canAccept = async (wire: string) =>
      allowsPending(wire) && Boolean(await check(wire, false));
    return Object.freeze({
      roots: Object.freeze(roots),
      acceptedWires: () => receipts.map((receipt) => receipt.wire),
      unspent(id: string) {
        const unit = units.get(id);
        return unit && unit.spent === null
          ? { suite: unit.suite, weight: unit.weight }
          : null;
      },
      prove,
      receipt: (id: string) => timed("receipt.buildProof", () => receipt(id)),
      hasReceipt: (id: string) => moves.has(id),
      async preverify(candidate: string) {
        if (!verifyRequest || !allowsPending(candidate)) return;
        try {
          await warmSingle(candidate)?.checked;
        } catch (error) {
          if (!(error instanceof RpcError && error.code === -32010))
            throw error;
        }
      },
      canAccept,
      stillEligible,
    });
  }

  // One entry per ledger, disposable across restarts. Exact readers coalesce.
  // A cut, reorder or different policy replays from genesis.
  type View = Awaited<ReturnType<typeof execute>>;
  let last:
    | {
        wires: readonly string[];
        allowsPending: (wire: string) => boolean;
        view: Promise<View>;
        completed?: { state: ExecutionState; tree: NativeState };
      }
    | undefined;
  function snapshot(
    orderedWires: readonly string[],
    allowsPending: (wire: string) => boolean = allowAll,
  ) {
    const comparing = beginStage();
    const prefix =
      last &&
      last.allowsPending === allowsPending &&
      last.wires.length <= orderedWires.length &&
      last.wires.every((wire, i) => wire === orderedWires[i])
        ? last
        : undefined;
    endStage("snapshot.compareHistory", comparing);
    if (prefix && prefix.wires.length === orderedWires.length)
      return prefix.view;
    const wires = [...orderedWires];
    const prior = prefix?.completed?.state;
    const state = timed("snapshot.prepareState", () =>
      prior
        ? {
            units: new Map(prior.units),
            owners: new Set(prior.owners),
            receipts: [...prior.receipts],
            moves: new Map(prior.moves),
            payoutIndices: new Map(prior.payoutIndices),
            seenWires: new Set(prior.seenWires),
            claims: [...prior.claims],
          }
        : initialState(),
    );
    // Only the current cache entry owns its native tree. Older views serve
    // proofs from their immutable claims and never read this mutable handle.
    const tree = prefix?.completed?.tree ?? verifyRequest?.createState?.();
    const view = execute(
      prior && prefix ? wires.slice(prefix.wires.length) : wires,
      allowsPending,
      state,
      tree,
      prior?.claims.length ?? 0,
    ).then(
      (completed) => {
        if (last?.wires === wires && tree) last.completed = { state, tree };
        return completed;
      },
      (error: unknown) => {
        if (last?.wires === wires) last = undefined;
        throw error;
      },
    );
    last = { wires, allowsPending, view };
    return view;
  }
  return {
    snapshot,
    replay: async (orderedWires: readonly string[]) => ({
      ...(await snapshot(orderedWires)).roots,
    }),
  };
}
