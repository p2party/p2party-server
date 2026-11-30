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
import type { WalletProof } from "./wallet-proof.ts";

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

function readHashRecords(raw: Buffer) {
  // The native log and root CLIs promise exactly 0x + 128 lowercase hex + LF
  // per record. Decode byte-for-byte without masking non-ASCII high bits.
  if (raw.length % 131 !== 0) throw new Error("Malformed native hash record");
  const records: string[] = [];
  for (let at = 0; at < raw.length; at += 131) {
    if (raw[at + 130] !== 10)
      throw new Error("Malformed native hash terminator");
    const id = raw.toString("latin1", at, at + 130);
    bytes(id, 64);
    records.push(id);
  }
  return records;
}

/** Replay starts at the locally validated genesis on every call. A verifier error
 * aborts the whole call, so no partial checkpoint or witness can escape. */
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
  const verifyRequest:
    ((request: Buffer) => Promise<Buffer | null> | null) | undefined =
    sourceConfig.verifier === join(nativeBin, "demos-ledger-verify") &&
    existsSync(binding)
      ? createRequire(import.meta.url)(binding)
      : undefined;
  function stateTool(args: string[], input: string) {
    return execFileSync(join(nativeBin, "demos-ledger-state"), args, {
      input,
      env: {},
      timeout: 30_000,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024,
    });
  }
  async function snapshot(
    orderedWires: readonly string[],
    allowsPending: (wire: string) => boolean = () => true,
  ) {
    const units = new Map<string, StoredUnit>();
    const owners = new Set<string>();
    const receipts: { id: string; wire: string }[] = [];
    const moves = new Map<string, number>();
    const payoutIndices = new Map<string, number>();
    const seenWires = new Set<string>();
    const claims = [];
    for (const unit of config.units) {
      units.set(unit.id, {
        id: bytes(unit.id, 64),
        suite: unit.suite,
        weight: BigInt(unit.weight).toString(),
        commitment: bytes(unit.commitment, 64),
        created: "0",
        spent: null,
      });
      owners.add(unit.commitment);
      claims.push("owner " + unit.commitment + "\n");
    }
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
          const expiry = wire.readBigUInt64BE(106);
          if (
            (expiry !== 0n && expiry < height) ||
            owners.has(hex(wire.subarray(116, 180)))
          )
            return;
        }
      }
      return { wire, source, height, payout };
    }
    async function check(candidate: string, ordered: boolean) {
      const next = nextInput(candidate, ordered);
      if (!next) return;
      const { wire, source, height } = next;
      let move;
      try {
        if (next.payout) {
          move = await validatePayout(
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
          );
        } else {
          const single = await validateTransfer(
            config,
            height,
            source,
            wire,
            undefined,
            verifyRequest,
          );
          const expected = transferIds(candidate as Hex, config.chainId as Hex);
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
    for (const candidate of orderedWires) {
      const checked = await check(candidate, true);
      if (!checked) continue;
      const { source, height, move, id, payout } = checked;
      source.spent = height.toString();
      moves.set(id, receipts.length);
      receipts.push({ id, wire: candidate });
      claims.push("spent " + hex(source.id) + "\n", "move " + id + "\n");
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
        claims.push("owner " + owner + "\n");
      }
    }
    const exported = claims.join("");
    const hashes = readHashRecords(stateTool(["root", "-"], exported));
    if (hashes.length !== 1) throw new Error("Expected one native state root");
    const stateRoot = hashes[0]!;
    const receiptTree = new ReceiptTree(
      receipts.map((item) => bytes(item.id, 64)),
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
    function prove(unitId: string): WalletProof {
      const unit = units.get(unitId);
      if (!unit) throw new Error("Unknown unit");
      const proof = (kind: string, id: string) =>
        hex(stateTool(["prove", "-", kind, id], exported));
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
    return {
      roots,
      acceptedWires: () => receipts.map((receipt) => receipt.wire),
      unspent(id: string) {
        const unit = units.get(id);
        return unit && unit.spent === null
          ? { suite: unit.suite, weight: unit.weight }
          : null;
      },
      prove,
      receipt,
      hasReceipt: (id: string) => moves.has(id),
      canAccept,
      stillEligible,
    };
  }
  return {
    snapshot,
    replay: async (orderedWires: readonly string[]) =>
      (await snapshot(orderedWires)).roots,
  };
}
