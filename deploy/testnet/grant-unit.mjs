// An operator selects one genesis unit. Retrying recovers its confirmed payment.
import pilot from "../rendezvous/pilot.json" with { type: "json" };
import { createHash, createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  createLedgerTransport,
  receiveOwnerV2,
  signPaymentV2,
  testnet1Upgrade,
} from "../../clients/evm/dist/index.js";
import { nodeSigner } from "../../clients/evm/dist/node.js";

const genesisBytes = readFileSync(new URL("./genesis.json", import.meta.url));
const genesis = JSON.parse(genesisBytes);
// Existing signed payment requests carry the published testnet genesis ID.
if (
  createHash("sha512").update(genesisBytes).digest("hex") !==
  "a9443fab2e12ee5ab356836a96f554f87b958c6543314e1835150fa5fae8c9a1b8946228a1e6103c5dd32eb68deb59c2887d7b9c287eb5b8c52f85707b8f5f44"
)
  throw Error("Local genesis differs from the published testnet file.");
const genesisFileHash = pilot.genesisFileSha256;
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
    ![1, 2].includes(data.version) ||
    data.chainId !== testnet1Upgrade.chainId ||
    data.genesis !== genesisFileHash ||
    data.weight !== "0x1" ||
    ![1, 2].includes(data.recipient?.suite) ||
    typeof data.recipient.commitment !== "string" ||
    !fullId.test(data.recipient.commitment)
  ) {
    throw new Error(
      "Use a one-unit public request exported by the testnet wallet",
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
  const prior = await spendOf(input);
  if (prior && !prior.move.wire.startsWith("0x504302")) return result(prior);
  if (historicalOnly)
    throw new Error("Use a public payment request file for a new grant");
  const protocol = await rpc("demos_getProtocol");
  if (
    !Object.entries(testnet1Upgrade).every(
      ([name, value]) => protocol?.[name] === value,
    )
  )
    throw new Error(
      "The validator does not advertise the pinned testnet upgrade",
    );
  const { signer, nonce } = await loadKey(entry.id);
  // Older operators could have committed a self-claim before losing the reply.
  if (
    prior &&
    !sameUnitOwner(
      prior.output,
      receiveOwnerV2(testnet1Upgrade.chainId, signer, nonce),
    )
  )
    throw new Error("The existing claim output belongs to a different owner");
  const source = prior?.output ?? input;
  let payment = await spendOf(source);
  if (!payment) {
    const height = await nextHeight();
    const wire = await signPaymentV2(
      testnet1Upgrade,
      source,
      recipient,
      height,
      height + 128n,
      signer,
      nonce,
    );
    payment = await submit(source, wire);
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
