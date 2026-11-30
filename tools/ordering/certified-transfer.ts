import { timed, timedAsync } from "./profile.ts";
import {
  checkPinnedGenesis,
  quantity,
  type LedgerConfig,
} from "../../src/ledger/config.ts";
import { transferIds, type Hex } from "../../clients/evm/src/wire.ts";
import { isPayoutHex, payoutOutputId } from "../../clients/evm/src/payout.ts";
import { readCertifiedPayout } from "./payout-witness.ts";
import { checkSignature, fields, fixed, hasQuorum } from "./committee.mjs";
import {
  collectExecution,
  executionSubject,
  verifyExecutionCertificate,
} from "./execution.mjs";
import type { Validator } from "./dag.mjs";
import type { buildStakeEpoch } from "./stake-epoch.ts";
import { verifyInclusion } from "./wallet-proof.ts";

type Ledger = Awaited<ReturnType<typeof buildStakeEpoch>>;
type Committee = Ledger["committee"];
type Certificate = ReturnType<typeof collectExecution>;
type PinnedCommittee = Pick<
  Committee,
  "committeeId" | "chainId" | "genesisHash" | "operators" | "payoutWireBytes"
> &
  ({ weights: readonly bigint[]; totalWeight: bigint } | { quorum: number });
export type ReceiptProof = {
  certificate: Certificate;
  receipt: {
    id: string;
    inputId: string;
    outputId: string;
    wire: Hex;
    outputCount?: number;
    index: string;
  };
  inclusion: string[];
};

/** Proves historical acceptance. The recipient pins the committee and payment
 * ID independently. Checking the present spendability of an output uses a fresh
 * checkpoint and verifyWalletUnit. */
export function verifyCertifiedTransfer(
  committee: PinnedCommittee,
  expectedId: string,
  proof: ReceiptProof,
) {
  fixed(expectedId, 64);
  fields(proof, ["certificate", "receipt", "inclusion"]);
  const { certificate, receipt, inclusion } = proof;
  const payout =
    committee.payoutWireBytes !== undefined &&
    isPayoutHex(receipt.wire, committee.payoutWireBytes);
  fields(receipt, [
    "id",
    "inputId",
    "outputId",
    "wire",
    "index",
    ...(payout ? ["outputCount"] : []),
  ]);
  const checkpoint = timed("wallet.verifyCertificate", () =>
    verifyExecutionCertificate(committee, certificate.checkpoint, certificate),
  );
  const move = payout
    ? readCertifiedPayout(receipt.wire, committee)
    : undefined;
  const ids = move
    ? {
        id: move.id,
        inputId: move.inputId,
        outputId: payoutOutputId(move.id, 0),
        outputCount: move.outputs.length,
      }
    : timed("wallet.checkPaymentId", () =>
        transferIds(receipt.wire, committee.chainId as Hex),
      );
  if (
    ids.id !== expectedId ||
    ids.id !== receipt.id ||
    ids.inputId !== receipt.inputId ||
    ids.outputId !== receipt.outputId ||
    (payout &&
      (!("outputCount" in ids) || ids.outputCount !== receipt.outputCount))
  )
    throw Error("Receipt differs from the requested signed transfer");
  timed("wallet.verifyInclusion", () =>
    verifyInclusion(
      checkpoint.logRoot,
      quantity(checkpoint.height),
      quantity(receipt.index),
      ids.id,
      inclusion,
    ),
  );
  return { ...ids, index: receipt.index, checkpoint };
}

type ReaderOptions = {
  config: LedgerConfig;
  committee: Committee;
  validator: Validator;
  snapshotFor: (anchor: string) => ReturnType<Ledger["snapshot"]>;
  currentAnchor: () => string | undefined;
  index: number;
  execution: (anchor: string) => ReturnType<Validator["attestExecution"]>;
  request: (
    i: number,
    route: string,
    body?: unknown,
    signal?: AbortSignal,
  ) => Promise<any>;
};

export function createCertifiedTransferReader({
  config,
  committee,
  validator,
  snapshotFor,
  currentAnchor,
  execution,
  request,
  index,
}: ReaderOptions) {
  checkPinnedGenesis(config, committee);
  const inFlight = new Map<string, Promise<Certificate>>();
  type Snapshot = Awaited<ReturnType<Ledger["snapshot"]>>;
  let lastVerified:
    | { anchor: string; snapshot: Snapshot; certificate: Certificate }
    | undefined;
  const expected = (anchorId: string, snapshot: Snapshot) => ({
    chainId: committee.chainId,
    genesisHash: committee.genesisHash,
    committeeId: committee.committeeId,
    anchorId,
    ...snapshot.roots,
  });

  // A second valid receipt request for the same anchor shares one collection.
  // One unavailable or dissenting peer cannot veto a sufficient matching quorum.
  async function collect(anchor: string, snapshot: Snapshot) {
    const subject = executionSubject(committee, expected(anchor, snapshot));
    const stop = new AbortController();
    try {
      const certificate = await new Promise<Certificate>((resolve, reject) => {
        const votes: Awaited<ReturnType<Validator["attestExecution"]>>[] = [];
        let remaining = committee.operators.length;
        for (let i = 0; i < committee.operators.length; i++) {
          const result =
            i === index
              ? execution(anchor)
              : request(i, "/execution/" + anchor, undefined, stop.signal);
          result
            .then((vote) => {
              fields(vote, ["checkpoint", "voter", "signature"]);
              if (
                vote.voter !== i ||
                executionSubject(committee, vote.checkpoint) !== subject
              )
                return;
              checkSignature(
                committee,
                "execution",
                subject,
                i,
                vote.signature,
              );
              votes.push(vote);
              if (
                hasQuorum(
                  committee,
                  votes.map((v) => v.voter),
                )
              )
                resolve(collectExecution(committee, votes));
            })
            .catch(() => {
              // An absent or invalid attestation contributes zero voting power.
            })
            .finally(() => {
              if (--remaining === 0)
                reject(
                  Object.assign(Error("Execution quorum unavailable"), {
                    code: "QUORUM_UNAVAILABLE",
                  }),
                );
            });
        }
      });
      validator.rememberExecutionCertificate(certificate);
      lastVerified = { anchor, snapshot, certificate };
      return certificate;
    } finally {
      stop.abort();
    }
  }

  return async function certifiedTransfer(
    id: string,
  ): Promise<ReceiptProof | null> {
    fixed(id, 64);
    const saved = timed("receipt.readCertificate", () =>
      validator.latestExecutionCertificate(),
    );
    if (saved) {
      const anchor = saved.checkpoint.anchorId;
      let cached = lastVerified;
      if (!cached || cached.anchor !== anchor) {
        const snapshot = await snapshotFor(anchor);
        verifyExecutionCertificate(
          committee,
          expected(anchor, snapshot),
          saved,
        );
        cached = { anchor, snapshot, certificate: saved };
        lastVerified = cached;
      }
      if (cached.snapshot.hasReceipt(id))
        return {
          certificate: cached.certificate,
          ...cached.snapshot.receipt(id)!,
        };
    }
    const anchor = currentAnchor();
    if (!anchor || anchor === saved?.checkpoint.anchorId) return null;
    const snapshot = await snapshotFor(anchor);
    if (!snapshot.hasReceipt(id)) return null;
    let pending = inFlight.get(anchor);
    if (!pending) {
      pending = timedAsync("execution.collectQuorum", () =>
        collect(anchor, snapshot),
      ).finally(() => inFlight.delete(anchor));
      inFlight.set(anchor, pending);
    }
    const certificate = await pending;
    return { certificate, ...snapshot.receipt(id)! };
  };
}
