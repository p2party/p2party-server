import type { LedgerConfig } from "../../src/ledger/config.ts";
import { checkVotes, fields, fixed } from "./committee.mjs";
import {
  buildStakeEpoch,
  type StakeManifest,
  type Succession,
} from "./stake-epoch.ts";

export type StakeHandoff = {
  version: 1;
  bootstrapManifest: StakeManifest;
  steps: (Succession & { votes: { voter: number; signature: string }[] })[];
};

/** The bootstrap registry pin is operator configuration, independent of this
 * transcript. Every subsequent registry needs the previous stake quorum. */
export async function verifyStakeHandoff(
  config: LedgerConfig,
  nativeBin: string,
  pinnedBootstrapRegistryId: string,
  source: StakeHandoff,
) {
  fixed(pinnedBootstrapRegistryId, 64);
  fields(source, ["version", "bootstrapManifest", "steps"]);
  if (
    source.version !== 1 ||
    !Array.isArray(source.steps) ||
    source.steps.length < 1 ||
    source.steps.length > 32
  )
    throw Error("Expected one to 32 successor epochs in a version 1 handoff");
  const { bootstrapManifest, steps } = structuredClone(source);
  let epoch = await buildStakeEpoch(
    config,
    nativeBin,
    bootstrapManifest,
    pinnedBootstrapRegistryId,
  );
  for (const step of steps) {
    fields(step, ["header", "ordered", "certificate", "manifest", "votes"]);
    const { votes, ...candidate } = step;
    const successor = await epoch.prepareSuccessor(candidate);
    checkVotes(epoch.committee, "stake-successor", successor.registryId, votes);
    epoch = successor;
  }
  return epoch;
}
