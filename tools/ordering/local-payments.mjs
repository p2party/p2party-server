// Created networks use valueless, randomly generated inputs and loopback peers.
import { spawn } from "node:child_process";
import {
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { nodeSigner } from "../../clients/evm/src/node.ts";
import {
  receiveOwner,
  signTransfer,
  transferIds,
} from "../../clients/evm/src/wire.ts";
import { loadLocalEpoch, localHandoff } from "./local-handoff.mjs";
import { verifyCertifiedTransfer } from "./certified-transfer.ts";
import { Validator } from "./dag.mjs";
import { createLocalNetwork } from "./local-network.mjs";

const [command, directory, arg, ...extra] = process.argv.slice(2);
const dir = resolve(directory);
const file = (name) => join(dir, name);
const read = (name) => JSON.parse(readFileSync(file(name), "utf8"));
const write = (name, value) =>
  writeFileSync(file(name), JSON.stringify(value, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
const pem = (key) => key.export({ format: "pem", type: "pkcs8" });
const report = (value) => console.log(JSON.stringify(value, null, 2));

async function initialize() {
  const roundIntervalMs = Number(arg ?? 10000);
  if (
    !Number.isInteger(roundIntervalMs) ||
    roundIntervalMs < 70 ||
    roundIntervalMs > 60000
  )
    throw Error("Use a round interval from 70 to 60000 milliseconds");
  const bin = resolve(process.env.P2PARTY_NATIVE_BIN);
  mkdirSync(dir, { mode: 0o700 });
  const chainId = "0x" + randomBytes(32).toString("hex");
  const privateKey = generateKeyPairSync("ml-dsa-65").privateKey;
  const signer = nodeSigner(privateKey);
  const payments = Array.from({ length: 2 }, () => {
    const nonce = randomBytes(32),
      receiverNonce = randomBytes(32);
    const unit = {
      ...receiveOwner(signer, nonce),
      id: "0x" + randomBytes(64).toString("hex"),
      weight: "0x8",
    };
    return {
      unit,
      nonce: nonce.toString("hex"),
      recipient: receiveOwner(signer, receiverNonce),
      receiverNonce: receiverNonce.toString("hex"),
    };
  });
  const { genesis, network, epoch, ops, owners, manifest, ports } =
    await createLocalNetwork(
      dir,
      bin,
      chainId,
      payments.map((p) => p.unit),
      {
        epoch: 1,
        activeThroughRound: 28,
        exitDelayRounds: 2,
      },
    );
  writeFileSync(file("wallet.pem"), pem(privateKey), {
    mode: 0o600,
    flag: "wx",
  });
  write("payment-inputs.json", payments);
  write("manifest.json", manifest);
  for (const [index, key] of ops.entries()) {
    const holder = owners[index],
      holderKey = file("stake-" + index + ".pem");
    writeFileSync(holderKey, pem(holder.privateKey), {
      mode: 0o600,
      flag: "wx",
    });
    const bond = transferIds(manifest.bonds[index].wire, chainId);
    write("stake-" + index + ".json", {
      keyFile: holderKey,
      nonce: holder.reclaimNonce.toString("hex"),
      moveId: bond.id,
      unit: {
        ...receiveOwner(holder.key, holder.reclaimNonce),
        id: bond.outputId,
        weight: holder.unit.weight,
      },
    });
    const journal = file(index + ".sqlite"),
      keyFile = file(index + ".pem");
    writeFileSync(keyFile, pem(key.privateKey), { mode: 0o600, flag: "wx" });
    new Validator(epoch.committee, key.privateKey, journal, {
      create: true,
    }).close();
    write(index + ".json", {
      ...network,
      manifest,
      registryId: epoch.registryId,
      genesis,
      nativeBin: bin,
      journal,
      keyFile,
      ports,
      roundLimit: 32,
      roundIntervalMs,
      create: false,
    });
  }
  const pins = {
    ...network,
    registryId: epoch.registryId,
    ports,
    roundIntervalMs,
  };
  write("pins.json", pins);
  report(pins);
}

async function start() {
  const { ports } = read("pins.json");
  const children = ports.map((_, i) =>
    spawn(
      process.execPath,
      [join(import.meta.dirname, "peer.mjs"), file(i + ".json")],
      {
        stdio: ["ignore", "inherit", "inherit"],
      },
    ),
  );
  let stopping = false;
  function stop() {
    stopping = true;
    for (const child of children) child.kill("SIGTERM");
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const exits = children.map(async (child, i) => {
      const [code, signal] = await once(child, "exit");
      if (!stopping)
        throw Error("Validator " + i + " exited: " + (code ?? signal));
    });
    report({ rpc: ports.map((port) => "http://127.0.0.1:" + port + "/rpc") });
    try {
      await Promise.all(exits);
    } finally {
      stop();
      await Promise.allSettled(exits);
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

async function payment() {
  if (arg !== "1" && arg !== "2") throw Error("Choose payment input 1 or 2");
  const pins = read("pins.json");
  const signedName = "payment-" + arg + ".json",
    receiptName = "receipt-" + arg + ".json";
  if (command === "sign") {
    const wallet = pins.walletDirectory ?? dir;
    const signer = nodeSigner(
      createPrivateKey(readFileSync(join(wallet, "wallet.pem"))),
    );
    const { unit, nonce, recipient } = JSON.parse(
      readFileSync(join(wallet, "payment-inputs.json"), "utf8"),
    )[Number(arg) - 1];
    const wire = await signTransfer(
      {
        chainId: pins.chainId,
        input: { ...unit, createdHeight: "0x0", spentHeight: null },
        recipient,
        expiryHeight: 0n,
      },
      signer,
      Buffer.from(nonce, "hex"),
    );
    writeFileSync(join(wallet, signedName), JSON.stringify(wire), {
      flag: "wx",
      mode: 0o600,
    });
    return report({
      moveId: transferIds(wire, pins.chainId).id,
      signed: signedName,
    });
  }
  const wire = JSON.parse(
      readFileSync(join(pins.walletDirectory ?? dir, signedName), "utf8"),
    ),
    id = transferIds(wire, pins.chainId).id;
  async function rpc(method, ...params) {
    const response = await fetch("http://127.0.0.1:" + pins.ports[0] + "/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) throw Error("Validator HTTP " + response.status);
    const body = await response.json();
    if (body.id !== 1 || body.jsonrpc !== "2.0")
      throw Error("Unexpected RPC response");
    if (body.error)
      throw Object.assign(Error(body.error.message), { code: body.error.code });
    return body.result;
  }
  if (command === "submit") {
    if (
      (await rpc("demos_chainId")) !== pins.chainId ||
      (await rpc("demos_getGenesisHash")) !== pins.genesisHash
    )
      throw Error("Validator differs from pinned chain and genesis");
    const statusResponse = await fetch(
      "http://127.0.0.1:" + pins.ports[0] + "/status",
      { redirect: "error", signal: AbortSignal.timeout(6000) },
    );
    if (
      !statusResponse.ok ||
      (await statusResponse.json()).registryId !==
        (pins.activeRegistryId ?? pins.registryId)
    )
      throw Error("Validator differs from pinned active stake registry");
    return report(await rpc("demos_submitTransfer", wire));
  }
  // Independently reconstruct voting power from the pinned genesis and signed bonds.
  const { epoch } = await loadLocalEpoch(dir);
  if (command === "verify" || existsSync(file(receiptName)))
    return report(
      verifyCertifiedTransfer(epoch.committee, id, read(receiptName)),
    );
  const deadline = Date.now() + 8 * pins.roundIntervalMs + 20000;
  do {
    try {
      const proof = await rpc("demos_getCertifiedTransfer", id);
      if (proof) {
        const verified = verifyCertifiedTransfer(epoch.committee, id, proof);
        write(receiptName, proof);
        return report({ verified, file: receiptName });
      }
    } catch (error) {
      if (error.code !== -32005) throw error;
    }
    await sleep(400);
  } while (Date.now() < deadline);
  throw Error("No certified receipt yet; check the validators and retry");
}

try {
  if (extra.length) throw Error("Unexpected arguments");
  if (command === "init") await initialize();
  else if (command === "start" && arg === undefined) await start();
  else if (
    (["prepare", "handoff"].includes(command) && arg === undefined) ||
    ["bond", "endorse"].includes(command)
  )
    report(await localHandoff(command, dir, arg));
  else if (["sign", "submit", "receipt", "verify"].includes(command))
    await payment();
  else throw Error("Unknown local payment command");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
