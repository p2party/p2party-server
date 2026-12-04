import { fixtureGenesisEnv } from "../fixtures/ledgerGenesis.ts";
// Operator commands for a privately owned, synthetic four-peer network.
import {
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { nodeSigner } from "../../clients/evm/src/node.ts";
import { receiveOwner, transferIds } from "../../clients/evm/src/wire.ts";
import { ledgerConfig } from "../../src/ledger/config.ts";
import { checkSignature, memberIndex } from "./committee.mjs";
import { Validator } from "./dag.mjs";
import { collectExecution, executionSubject } from "./execution.mjs";
import { buildStakeEpoch, signStakeBond } from "./stake-epoch.ts";
import { verifyStakeHandoff } from "./successor-epoch.ts";

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
function publish(path, value) {
  const temporary = path + "." + randomUUID();
  writeFileSync(temporary, JSON.stringify(value) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  try {
    try {
      linkSync(temporary, path);
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    return read(path);
  } finally {
    unlinkSync(temporary);
  }
}

export async function loadLocalEpoch(dir) {
  const pins = read(join(dir, "pins.json")),
    bin = resolve(process.env.P2PARTY_NATIVE_BIN);
  const genesis = join(dir, "genesis.json");
  const source = ledgerConfig({
    LEDGER_ENABLED: "true",
    ...fixtureGenesisEnv(genesis),
    LEDGER_GENESIS_FILE: genesis,
    LEDGER_CHAIN_ID: pins.chainId,
    LEDGER_VERIFIER: join(bin, "demos-ledger-verify"),
  });
  if ("0x" + source.genesisHash !== pins.genesisHash)
    throw Error("Genesis differs from pin");
  const bootstrapManifest = read(join(dir, "manifest.json"));
  const handoff = pins.activeRegistryId
    ? read(join(dir, "handoff.json"))
    : { version: 1, bootstrapManifest, steps: [] };
  const epoch = pins.activeRegistryId
    ? await verifyStakeHandoff(source, bin, pins.registryId, handoff)
    : await buildStakeEpoch(source, bin, bootstrapManifest, pins.registryId);
  if (epoch.registryId !== (pins.activeRegistryId ?? pins.registryId))
    throw Error("Active registry differs from pin");
  return { pins, bin, genesis, source, handoff, epoch };
}

async function get(port, route) {
  const response = await fetch("http://127.0.0.1:" + port + route, {
    redirect: "error",
    signal: AbortSignal.timeout(3500),
  });
  if (!response.ok) throw Error("Peer unavailable");
  return response.json();
}

async function closingRecord({ pins, epoch }) {
  const groups = new Map();
  const reports = await Promise.allSettled(
    pins.ports.map(async (port, i) => {
      const status = await get(port, "/status");
      if (!status.epochClosed || status.registryId !== epoch.registryId) return;
      const id = status.closingAnchor;
      const vote = await get(port, "/execution/" + id);
      const subject = executionSubject(epoch.committee, vote.checkpoint);
      if (vote.voter !== i || vote.checkpoint.anchorId !== id) return;
      checkSignature(epoch.committee, "execution", subject, i, vote.signature);
      return { subject, port, vote };
    }),
  );
  for (const item of reports) {
    if (item.status !== "fulfilled" || !item.value) continue;
    const row = item.value;
    if (!groups.has(row.subject)) groups.set(row.subject, []);
    groups.get(row.subject).push(row);
  }
  for (const group of groups.values()) {
    let certificate;
    try {
      certificate = collectExecution(
        epoch.committee,
        group.map((row) => row.vote),
      );
    } catch {
      continue;
    }
    const anchor = certificate.checkpoint.anchorId;
    for (const { port } of group) {
      try {
        const [vertex, ordered] = await Promise.all([
          get(port, "/certificate/" + anchor),
          get(port, "/closing-history/" + anchor),
        ]);
        if (
          !Array.isArray(ordered) ||
          ordered.length > 32 * 16 * epoch.committee.operators.length
        )
          continue;
        const header = vertex.proposal.header;
        await epoch.settle(header, certificate, ordered, []);
        return { header, ordered, certificate };
      } catch {
        /* A second source can supply the certified history. */
      }
    }
  }
  return null;
}

export async function localHandoff(command, dir, arg) {
  const ctx = await loadLocalEpoch(dir);
  const { pins, bin, epoch, handoff } = ctx;
  const stage = join(dir, "candidate"),
    next = join(dir, "successor");
  const at = (name) => join(stage, name);
  const numbered = (prefix, i) => at(prefix + "-" + i + ".json");
  if (command === "prepare") {
    mkdirSync(stage, { recursive: true, mode: 0o700 });
    const path = at("closing.json");
    const deadline = Date.now() + 34 * (pins.roundIntervalMs + 500) + 20000;
    while (!existsSync(path)) {
      const close = await closingRecord(ctx);
      if (close) {
        publish(path, close);
        break;
      }
      if (Date.now() >= deadline)
        throw Error(
          "Awaiting a verified closing quorum; start the old peers and retry",
        );
      await sleep(500);
    }
    const close = read(path);
    await epoch.settle(close.header, close.certificate, close.ordered, []);
    return {
      checkpoint: close.certificate.checkpoint,
      nextEpoch: epoch.committee.epoch + 1,
    };
  }
  const close = read(at("closing.json"));
  const terms = {
    epoch: epoch.committee.epoch + 1,
    activeThroughRound: epoch.committee.activeThroughRound,
    exitDelayRounds:
      epoch.committee.terminalRound - epoch.committee.activeThroughRound,
  };
  const count = epoch.committee.operators.length;
  const indices = Array.from({ length: count }, (_, i) => i);
  const index = Number(arg);
  if (command === "bond" || command === "endorse") {
    if (!indices.some((i) => String(i) === arg))
      throw Error(
        "Choose a local owner or validator index from 0 through " + (count - 1),
      );
  }
  if (command === "bond") {
    const secretPath = numbered("private", index);
    if (!existsSync(secretPath)) {
      const state = await epoch.settle(
        close.header,
        close.certificate,
        close.ordered,
        [],
      );
      const holder = read(join(dir, "stake-" + index + ".json"));
      const signer = nodeSigner(createPrivateKey(readFileSync(holder.keyFile)));
      const opening = randomBytes(32);
      const operator = generateKeyPairSync("ml-dsa-65");
      const previous = state.receipt(holder.moveId);
      if (
        !previous ||
        previous.receipt.outputId !== holder.unit.id ||
        !state.unspent(holder.unit.id)
      )
        throw Error("Owner bond is absent or spent");
      const input = {
        ...holder.unit,
        createdHeight:
          "0x" + (BigInt(previous.receipt.index) + 1n).toString(16),
        spentHeight: null,
      };
      const bond = await signStakeBond(
        pins,
        terms,
        operator.publicKey.export({ format: "pem", type: "spki" }),
        input,
        signer,
        Buffer.from(holder.nonce, "hex"),
        opening,
        executionSubject(epoch.committee, close.certificate.checkpoint),
      );
      const ids = transferIds(bond.wire, pins.chainId);
      const unit = {
        ...receiveOwner(signer, opening),
        id: ids.outputId,
        weight: holder.unit.weight,
      };
      publish(secretPath, {
        bond,
        operatorKey: operator.privateKey.export({
          format: "pem",
          type: "pkcs8",
        }),
        holder: {
          keyFile: holder.keyFile,
          unit,
          nonce: opening.toString("hex"),
          moveId: ids.id,
        },
      });
    }
    const { bond } = read(secretPath);
    const publicPath = numbered("bond", index);
    if (JSON.stringify(publish(publicPath, bond)) !== JSON.stringify(bond))
      throw Error("Different bond already contributed");
    return { epoch: terms.epoch, owner: index, publicBond: publicPath };
  }
  const manifest = {
    ...terms,
    bonds: indices.map((i) => read(numbered("bond", i))),
  };
  if (command === "endorse") {
    const cfg = read(join(dir, index + ".json"));
    const key = createPrivateKey(readFileSync(cfg.keyFile));
    const voter = new Validator(epoch.committee, key, cfg.journal);
    try {
      const vote = await voter.endorseSuccessor(close.certificate, manifest);
      const path = numbered("vote", index);
      if (JSON.stringify(publish(path, vote)) !== JSON.stringify(vote))
        throw Error("Different endorsement already exported");
      return { epoch: terms.epoch, voter: vote.voter, endorsement: path };
    } finally {
      voter.close();
    }
  }
  const votes = indices
    .filter((i) => existsSync(numbered("vote", i)))
    .map((i) => read(numbered("vote", i)));
  const proof = {
    ...handoff,
    steps: [...handoff.steps, { ...close, manifest, votes }],
  };
  const successor = await verifyStakeHandoff(
    ctx.source,
    bin,
    pins.registryId,
    proof,
  );
  const nextPins = {
    ...pins,
    activeRegistryId: successor.registryId,
    walletDirectory: pins.walletDirectory ?? dir,
  };
  if (existsSync(next)) {
    const prior = await loadLocalEpoch(next);
    if (prior.epoch.registryId !== successor.registryId)
      throw Error("Different successor already initialized");
    return { directory: next, registryId: successor.registryId };
  }
  const tmp = mkdtempSync(join(dir, ".successor-"));
  try {
    publish(join(tmp, "handoff.json"), proof);
    publish(join(tmp, "manifest.json"), handoff.bootstrapManifest);
    writeFileSync(join(tmp, "genesis.json"), readFileSync(ctx.genesis), {
      flag: "wx",
      mode: 0o600,
    });
    for (const i of indices) {
      const { bond, operatorKey, holder } = read(numbered("private", i));
      if (JSON.stringify(bond) !== JSON.stringify(manifest.bonds[i]))
        throw Error("Successor key or bond differs from manifest");
      const key = createPrivateKey(operatorKey),
        pos = memberIndex(successor.committee, key);
      writeFileSync(join(tmp, pos + ".pem"), operatorKey, {
        flag: "wx",
        mode: 0o600,
      });
      new Validator(successor.committee, key, join(tmp, pos + ".sqlite"), {
        create: true,
      }).close();
      publish(join(tmp, "stake-" + i + ".json"), holder);
      publish(join(tmp, pos + ".json"), {
        chainId: pins.chainId,
        registryId: pins.registryId,
        activeRegistryId: successor.registryId,
        handoff: join(next, "handoff.json"),
        genesis: join(next, "genesis.json"),
        nativeBin: bin,
        ports: pins.ports,
        roundLimit: 32,
        roundIntervalMs: pins.roundIntervalMs,
        journal: join(next, pos + ".sqlite"),
        keyFile: join(next, pos + ".pem"),
        create: false,
      });
    }
    publish(join(tmp, "pins.json"), nextPins);
    renameSync(tmp, next);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return {
    directory: next,
    epoch: terms.epoch,
    registryId: successor.registryId,
    historyHeight: close.certificate.checkpoint.height,
  };
}
