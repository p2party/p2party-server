// An operator selects one genesis unit. Its claim and payment are individually resumable.
import { createHash, createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  createLedgerTransport,
  receiveOwnerV2,
  signOwnershipClaim,
  signPaymentV2,
  testnet1Upgrade,
} from "../../clients/evm/dist/index.js";
import { nodeSigner } from "../../clients/evm/dist/node.js";

const genesisBytes = readFileSync(new URL("./genesis.json", import.meta.url));
const genesis = JSON.parse(genesisBytes);
const genesisFileHash =
  "0x" + createHash("sha256").update(genesisBytes).digest("hex");
const fullId = /^0x[0-9a-f]{128}$/;

export function readPaymentRequest(text) {
  if (text.length > 2048)
    throw new Error("Payment request exceeds 2048 characters");
  const data = JSON.parse(text);
  const names = Array.from(text.matchAll(/("(?:[^"\\]|\\.)*")\s*:/g), (m) =>
    JSON.parse(m[1]),
  );
  if (
    names.length !== 8 ||
    new Set(names).size !== 8 ||
    Object.keys(data ?? {}).length !== 6 ||
    Object.keys(data.recipient ?? {}).length !== 2 ||
    data.type !== "p2party.payment-request" ||
    data.version !== 2 ||
    data.chainId !== testnet1Upgrade.chainId ||
    data.genesis !== genesisFileHash ||
    data.weight !== "0x1" ||
    ![1, 2].includes(data.recipient?.suite) ||
    typeof data.recipient.commitment !== "string" ||
    !fullId.test(data.recipient.commitment)
  ) {
    throw new Error(
      "Use the format-2 one-unit public request exported by the Testnet 1 wallet",
    );
  }
  return data.recipient;
}

async function readGrantKey(inputId) {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw new Error("Unexpected custody file size");
    chunks.push(chunk);
  }
  let custody;
  try {
    custody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("Invalid custody JSON");
  }
  if (custody.chainId !== genesis.chainId)
    throw new Error("Wrong operator vault");
  const selected = custody.keys.find((k) => k.id === inputId);
  if (!selected) throw new Error("Missing key for the selected input");
  const key = createPrivateKey({
    key: Buffer.from(selected.pkcs8, "base64"),
    format: "der",
    type: "pkcs8",
  });
  return { signer: nodeSigner(key), nonce: Buffer.from(selected.nonce, "hex") };
}

function sameUnitOwner(unit, owner) {
  return (
    unit?.weight === "0x1" &&
    unit.suite === owner.suite &&
    unit.commitment === owner.commitment
  );
}

// The RPC transport independently recomputes receipt identifiers from their signed bytes.
export async function grantTestUnit({
  rpc,
  entry,
  recipient,
  loadKey,
  historicalOnly = false,
}) {
  const input = await rpc("demos_getUnit", entry.id);
  if (
    !sameUnitOwner(input, entry) ||
    input.id !== entry.id ||
    input.createdHeight !== "0x0"
  )
    throw new Error("The live input differs from the published genesis");

  async function spendOf(unit) {
    if (unit.spentHeight === null) return null;
    const move = await rpc("demos_getTransferByHeight", unit.spentHeight);
    if (!move || move.inputId !== unit.id || move.height !== unit.spentHeight)
      throw new Error("The spend receipt does not match the selected unit");
    const output = await rpc("demos_getUnit", move.outputId);
    if (
      !output ||
      output.id !== move.outputId ||
      output.createdHeight !== move.height
    )
      throw new Error("The spend receipt has no matching output");
    return { move, output };
  }
  function result(spend) {
    if (!sameUnitOwner(spend.output, recipient))
      throw new Error(
        "This genesis unit has already funded a different recipient",
      );
    return {
      moveId: spend.move.id,
      outputId: spend.output.id,
      height: spend.move.height,
    };
  }
  async function submit(unit, wire) {
    try {
      await rpc("demos_sendRawTransfer", wire);
    } catch (error) {
      const raced = await spendOf(await rpc("demos_getUnit", unit.id));
      if (raced) return raced;
      throw error;
    }
    const accepted = await spendOf(await rpc("demos_getUnit", unit.id));
    if (!accepted) throw new Error("Grant receipt has not been confirmed");
    return accepted;
  }
  const nextHeight = async () =>
    BigInt((await rpc("demos_getHead")).height) + 1n;
  let claim = await spendOf(input);
  if (claim && !claim.move.wire.startsWith("0x504302")) return result(claim);
  if (historicalOnly)
    throw new Error("Use a format-2 payment request file for a new grant");
  const protocol = await rpc("demos_getProtocol");
  if (
    !Object.entries(testnet1Upgrade).every(
      ([name, value]) => protocol?.[name] === value,
    )
  )
    throw new Error(
      "The validator does not advertise the pinned Testnet 1 upgrade",
    );
  const { signer, nonce } = await loadKey(entry.id);
  const owner = receiveOwnerV2(testnet1Upgrade.chainId, signer, nonce);
  if (!claim) {
    const wire = await signOwnershipClaim(
      testnet1Upgrade,
      input,
      await nextHeight(),
      signer,
      nonce,
    );
    claim = await submit(input, wire);
  }
  if (
    !claim.move.wire.startsWith("0x504302") ||
    !sameUnitOwner(claim.output, owner)
  )
    throw new Error(
      "The signed ownership upgrade does not return this unit to its genesis owner",
    );
  let payment = await spendOf(claim.output);
  if (!payment) {
    const height = await nextHeight();
    const wire = await signPaymentV2(
      testnet1Upgrade,
      claim.output,
      recipient,
      height,
      height + 128n,
      signer,
      nonce,
    );
    payment = await submit(claim.output, wire);
  }
  return result(payment);
}

if (import.meta.main) {
  const [inputId, requestFileOrSuite, commitment] = process.argv.slice(2);
  const historicalOnly = process.argv.length === 5;
  if (
    !fullId.test(inputId ?? "") ||
    (historicalOnly
      ? !["1", "2"].includes(requestFileOrSuite) ||
        !fullId.test(commitment ?? "")
      : process.argv.length !== 4) ||
    process.stdin.isTTY
  )
    throw new Error(
      "Pipe the operator vault to grant-unit.mjs GENESIS_UNIT_ID PUBLIC_REQUEST.json",
    );
  const entry = genesis.units.find((unit) => unit.id === inputId);
  if (!entry)
    throw new Error("Selected input is outside the published testnet genesis");
  const recipient = historicalOnly
    ? { suite: Number(requestFileOrSuite), commitment }
    : readPaymentRequest(readFileSync(requestFileOrSuite, "utf8"));
  const transport = await createLedgerTransport({
    url: "https://signaling.p2party.com/rpc",
    chainId: genesis.chainId,
    rpcChainId: genesis.rpcChainId,
  });
  const rpc = (method, ...params) => transport.request({ method, params });
  const receipt = await grantTestUnit({
    rpc,
    entry,
    recipient,
    historicalOnly,
    loadKey: readGrantKey,
  });
  process.stdout.write(JSON.stringify(receipt) + "\n");
}
