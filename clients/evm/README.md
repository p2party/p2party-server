# Native ledger client for ethers and viem

The public testnet supports native transfers in ethers and viem. From height 4, call `signPaymentV2` for an unspent input of any age and either generation of public receive request. The signature proves control of the stored input and authorizes the recipient in one transaction. [Consensus rules and upgrade references](https://p2party.com/protocol/#testnet-1-upgrade-at-height-4)

This testnet package connects an ethers `BrowserProvider` or a viem `custom` transport to the validator's HTTPS `/rpc` endpoint. A balance is the integer weight of a whole native unit. The owner supplies a signature suite and a full 64-byte commitment. Each receive commitment can hold one unit once over its lifetime.

## Install

Depend on the exact version from npm: `--save-exact` keeps npm from writing a range. npm records the tarball's SHA-512 integrity in your lockfile.

```sh
npm install @p2party/ledger-client@0.7.2-testnet.2 --save-exact
```

Each version is also a GitHub release of this repository, tagged `ledger-client-v<version>`. It carries the same tarball as npm and its SHA-512 checksum in the `sha512sum` format. GitHub Actions packs the tarball once from the tag and hands the same bytes to both. To check that npm serves GitHub's tarball, compare npm's integrity with the checksum file. The second command prints the file's SHA-512 in npm's form, and both lines must be equal.

```sh
v=0.7.2-testnet.2
npm view "@p2party/ledger-client@$v" dist.integrity
curl -fsSL "https://github.com/p2party/p2party-server/releases/download/ledger-client-v$v/p2party-ledger-client-$v.tgz.sha512" |
  node -p '"sha512-" + Uint8Array.fromHex(require("node:fs").readFileSync(0, "utf8").slice(0, 128)).toBase64()'
```

To install from GitHub instead, download both files, verify the tarball and install the local copy. Without `sha512sum`, use `shasum -a 512 -c` on the same file. 0.7.2-testnet.1 is on GitHub only. npm 12 installs from a tarball URL only under `allow-remote=root`, or `allow-remote=all` when another package installed by URL depends on it.

```sh
curl -fsSLO https://github.com/p2party/p2party-server/releases/download/ledger-client-v0.7.2-testnet.2/p2party-ledger-client-0.7.2-testnet.2.tgz
curl -fsSLO https://github.com/p2party/p2party-server/releases/download/ledger-client-v0.7.2-testnet.2/p2party-ledger-client-0.7.2-testnet.2.tgz.sha512
sha512sum --check --strict p2party-ledger-client-0.7.2-testnet.2.tgz.sha512
npm install ./p2party-ledger-client-0.7.2-testnet.2.tgz
```

| Import                           | Contents                                                                      |
| -------------------------------- | ----------------------------------------------------------------------------- |
| `@p2party/ledger-client`         | Transport, wire codecs and signing for ethers and viem, in browsers and Node. |
| `@p2party/ledger-client/node`    | `nodeSigner` for a Node 26 post-quantum signing key.                          |
| `@p2party/ledger-client/receipt` | `verifyLogInclusion`, the compiled SHA-512 receipt verifier.                  |
| `@p2party/ledger-client/crypto`  | The compiled wallet primitives: hashes, keys and signatures.                  |

Install `ethers` or `viem` in the consuming application. The tested versions are ethers 6.17.0 and viem 2.58.8. The `/node` signer needs OpenSSL support in Node 26 for the selected post-quantum algorithm. The source of a release is this directory at its tag. To rebuild one, check out the tag and run `npm run release:pack` here with Node 26 and npm 12. Then `gzip -dc p2party-ledger-client-<version>.tgz | sha512sum` prints the same digest for the release and your rebuild. The compressed bytes can differ, because they depend on the zlib in your Node build: Homebrew's Node uses the system zlib, while the official builds bundle their own. Versions up to 0.7.0-testnet.1 were downloads on p2party.com. [Changes in each version](CHANGELOG.md)

## Connect

For a funded network that advertises `payoutHeight` and `maxPayoutOutputs`, use `signPayout` with the independently pinned chain ID and genesis hash. Supply an unspent input, one fresh receive commitment and positive integer weight per recipient, the anticipated inclusion height, expiry height, signer and receive nonce. The signed list can include a change output. Submit the result through `demos_sendRawTransfer`. A recipient can use `demos_listUnspent` with their own commitment, or recover their unit ID from the verified receipt and its zero-based index with `payoutOutputId`. The public testnet uses `signPaymentV2`. [Wire format, byte sizes and database tests](https://p2party.com/protocol/#paying-a-thousand-recipients)

A new funded genesis may advertise `payoutWireBytes`. Pin the profile with the network's genesis fingerprint and pass it to `payoutCapacity(signer.suite, payoutWireBytes)` and `signPayout`. For a larger list use the async generator `signPayoutSeries`. It checks the recipient commitments, amounts, funding and earliest feasible expiry, then carries the balance between payments. A transaction settles every credit in that envelope together. Earlier envelopes stay settled if a later one expires.

```ts
const series = signPayoutSeries(
  network,
  input,
  recipients,
  nextHeight,
  expiryHeight,
  signer,
  receiveNonce,
  () => crypto.getRandomValues(new Uint8Array(32)),
);
for await (const part of series) {
  // Keep the signed bytes, recipient range and private change opening in the wallet.
  await wallet.savePending(part);
  await transport.request({
    method: "demos_sendRawTransfer",
    params: [part.wire],
  });
  await wallet.recordReceipt(part.id);
}
```

Here `wallet.savePending` and `wallet.recordReceipt` are application storage callbacks. After a lost reply, recover the receipt by ID or resubmit the saved signed bytes. Use a fresh commitment for each recipient and keep change nonces inside the wallet. [Benchmarks and proof verification](../../tools/ordering/payout-scale.md)

```ts
const wire = await signPayout(
  { chainId, genesisHash, payoutHeight },
  input,
  [
    { ...aliceReceive, weight: 9n },
    { ...changeReceive, weight: 3n },
  ],
  nextHeight,
  nextHeight + 32n,
  signer,
  receiveNonce,
);
const id = await provider.send("demos_sendRawTransfer", [wire]);
const aliceUnit = await provider.send("demos_getUnit", [payoutOutputId(id, 0)]);
```

Applications with an authenticated log root can import the same compiled SHA-512 inclusion verifier used by the validator wallet tests. Pass the certified log size, the zero-based receipt index, the 64-byte root, the 64-byte native move ID and the ordered sibling hashes. Authenticate the checkpoint under the expected chain and committee first. Check the recipient and amount against the signed payment before crediting it. The public testnet still serves single-operator transfer history. [Quorum receipt methods and example](https://github.com/p2party/p2party-server/blob/3cb12ba06ba3f57ecccab78a9615ae6e192c99c8/tools/ordering/peer-network.md)

```js
import { verifyLogInclusion } from "@p2party/ledger-client/receipt";

if (!verifyLogInclusion(logSize, index, certifiedRoot, moveId, siblings)) {
  throw new Error("The requested payment is missing from this certified log");
}
```

The public, valueless testnet manifest is [genesis.json](https://p2party.com/downloads/testnet-1/genesis.json) ([SHA-512](https://p2party.com/downloads/testnet-1/genesis.json.sha512)). Its RPC URL is `https://signaling.p2party.com/rpc`, native chain ID is `0x09a0ffa8e6af6aeb11d26671c6c76648965d60509cc3b7a1a4b454b6ec73c760`, and numeric provider ID is `1345474644` (`0x50325054`). Wallets should pin this pair before signing. Request a valueless unit from the public testnet operator using the steps below.

```ts
import { JsonRpcProvider } from "ethers";
import { createPublicClient, http, rpcSchema } from "viem";
import { readHandle, type NativeRpcSchema } from "@p2party/ledger-client";

const url = "https://signaling.p2party.com/rpc";
const chainId =
  "0x09a0ffa8e6af6aeb11d26671c6c76648965d60509cc3b7a1a4b454b6ec73c760";
const rpcChainId = 1345474644;
const ethers = new JsonRpcProvider(url, undefined, {
  cacheTimeout: -1,
  batchMaxCount: 8,
});
const viem = createPublicClient({
  transport: http(url),
  rpcSchema: rpcSchema<NativeRpcSchema>(),
  cacheTime: 0,
});
if (
  (await ethers.getNetwork()).chainId !== BigInt(rpcChainId) ||
  (await ethers.send("demos_chainId", [])) !== chainId
)
  throw new Error("Wrong ledger");
const address = readHandle(recipientDescriptor);
const balance = await ethers.getBalance(address);
const sameBalance = await viem.getBalance({ address });
const genesisBalance = await ethers.getBalance(address, 0);
const latestHeight = await viem.getBlockNumber();
```

Any client can read a public handle directly over HTTP. No wallet connection or owner registration is required. The handle is the final 20 bytes of `Keccak-256(uint8(suite) || commitment[64])`. It identifies a single native receive commitment and gives no signing authority. A missing, unfunded or spent handle returns zero. A handle with multiple full commitments at the requested height returns `-32004`; use `demos_getUnit` or `demos_listUnspent` to disambiguate. Historical lookup uses the unit's creation and spend heights. A future height returns `-32001`. The server accepts batches of up to eight requests.

Applications that prefer a pinned EIP-1193 transport can call `await createLedgerTransport({url, chainId, rpcChainId})`, pass the result to ethers `BrowserProvider` or viem `custom`, and use the same methods. The transport verifies both network identifiers and recomputes native IDs when submitting a transfer or looking up its receipt.

## Receive a test unit

Run the following once in a Node ESM file from your wallet project. It creates a local owner-only directory and prints the public receive descriptor. The key and nonce files are local plaintext testnet credentials. Use a new directory for each run and keep both files private.

```js
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { receiveOwnerV2, testnet1Upgrade } from "@p2party/ledger-client";
import { nodeSigner } from "@p2party/ledger-client/node";

const dir = "./testnet-wallet";
mkdirSync(dir, { mode: 0o700 });
const { privateKey } = generateKeyPairSync("ml-dsa-65");
const nonce = randomBytes(32);
const recipient = receiveOwnerV2(
  testnet1Upgrade.chainId,
  nodeSigner(privateKey),
  nonce,
);
writeFileSync(
  `${dir}/key.pk8`,
  privateKey.export({ type: "pkcs8", format: "der" }),
  { mode: 0o600, flag: "wx" },
);
writeFileSync(`${dir}/nonce`, nonce, { mode: 0o600, flag: "wx" });
console.log(
  JSON.stringify({
    type: "p2party.payment-request",
    version: 2,
    chainId: testnet1Upgrade.chainId,
    genesis:
      "0x38d42d50a5a6d5ceb43fd6f63235e542716b1df5ccff59161c5fd7810aed17c6",
    weight: "0x1",
    recipient,
  }),
);
```

Give the payer the public JSON request. Its `genesis` field is the SHA-256 of the published genesis file. The RPC's `genesisHash` is the distinct fingerprint of its canonical contents. For an operator grant, attach only the public request to a testnet unit request. Keep the key and nonce on your device. [Request a test unit](https://github.com/p2party/p2party-js/issues/new?title=Testnet%20unit%20request) · [Open the browser wallet](https://p2party.com/wallet/)

## Upgrade or spend a unit

The owner uses the private key and original 32-byte receive nonce. Read the public rules and compare every field with the pins in the package. Read the selected input and next height from the same network. The following examples use the ethers and viem clients above.

```ts
import {
  ledgerTransferIds,
  signPaymentV2,
  testnet1Upgrade,
  type Unit,
} from "@p2party/ledger-client";
import { nodeSigner } from "@p2party/ledger-client/node";

const policy = await ethers.send("demos_getProtocol", []);
if (!Object.entries(testnet1Upgrade).every(([k, v]) => policy?.[k] === v))
  throw new Error("Unexpected testnet upgrade rules");
const input: Unit | null = await ethers.send("demos_getUnit", [myUnitId]);
if (!input || input.spentHeight !== null)
  throw new Error("Choose an unspent unit");
const signer = nodeSigner(myPrivateKey);
const height = BigInt((await ethers.send("demos_getHead", [])).height) + 1n;
```

Use the recipient’s unused public request, including one created before activation. Review its network, one-unit amount and recipient commitment. Read the current head when preparing each payment. This example allows 128 further accepted records before expiry. The permitted window is the accepting height through 86,400 subsequent heights.

```ts
const wire = await signPaymentV2(
  testnet1Upgrade,
  input,
  recipientDescriptor,
  height,
  height + 128n,
  signer,
  originalReceiveNonce,
);
```

After approval, submit the chosen signed record and compare its receipt with the identifiers computed locally. A browser or hardware signer must apply the supplied signature context as well as the digest. The Node adapter forwards both to OpenSSL.

```ts
const ids = ledgerTransferIds(wire, testnet1Upgrade.chainId);
const moveId = await ethers.send("demos_sendRawTransfer", [wire]);
const receipt = await viem.request({
  method: "demos_getTransfer",
  params: [moveId],
});
if (
  moveId !== ids.id ||
  !receipt ||
  receipt.inputId !== ids.inputId ||
  receipt.outputId !== ids.outputId
)
  throw new Error("Unexpected transfer receipt");
```

Only an accepted post-quantum signature spends a native unit. The Ethereum `Wallet`, `signer.sendTransaction`, `broadcastTransaction`, gas, contracts and conventional 32-byte EVM receipts have no mapping in this transport. A local wallet can query units and construct post-quantum transactions using either client's normal JSON-RPC extension mechanism.

## Methods and receipts

| Request                                          | Meaning                                                                                        |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `eth_chainId`, `eth_blockNumber`                 | Configured numeric network ID and latest committed native log height.                          |
| `eth_getBalance`                                 | Native unit weight for a public read handle at `latest`, `earliest` or a committed hex height. |
| `demos_chainId`, `demos_getHead`                 | Native signed chain ID, or ID and committed height.                                            |
| `demos_getProtocol`                              | Pinned chain ID, canonical genesis fingerprint, activation heights and native rules digest.    |
| `demos_getUnit`, `demos_listUnspent`             | A unit by its full ID, or live units for a full descriptor.                                    |
| `demos_sendRawTransfer`                          | Submit exact signed native bytes and return the 64-byte native move ID after commit.           |
| `demos_getTransfer`, `demos_getTransferByHeight` | Native receipt `{id, height, inputId, outputId, wire}`, or `null` for an unknown transfer.     |

The transport recomputes move and output IDs from the signed bytes. The height comes from the selected validator's committed log. The receipt carries no consensus or finality proof. To recover from a timed-out submission, keep the original signed bytes. `ledgerTransferIds(wire, chainId).id` gives the full lookup ID before submission. Query that ID or submit the exact same bytes again, including after reconnecting. Signing again can produce different bytes and a competing spend of the same input.

## Verify

Run `npm test`. Before a release, `npm run release:pack` runs the same tests on a clean copy of the committed client and checks the package it builds. [Releasing the client](RELEASING.md)

To exercise both real client libraries against the full local validator, install the server's dependencies, generate its Prisma client, set `P2PARTY_TEST_POSTGRES_URL` to the repository's isolated loopback PostgreSQL fixture and set `P2PARTY_TEST_LEDGER_VERIFIER` to the built `demos-ledger-verify` executable. Run `npm run test:validator` with Bun 1.4.5 and Node 26 on `PATH`. The test creates a fresh database and a valueless synthetic genesis, generates ephemeral PQ key pairs, submits both suites over `/rpc`, verifies receipts and balances, and removes the temporary database and public genesis.

## Outcomes and roadmap

The integration test uses an actual PostgreSQL-backed validator, a C verifier and two independent JavaScript libraries. Ethers submits an ML-DSA-65 transfer. Viem spends that output using SLH-DSA-SHA2-192s. Both read the same current and historical balances and receipts. A fresh connection can recover the full move from its ID. The test also checks corrupted signatures, unsigned or classical transactions, reused commitments, wrong networks, absent handles and exact-byte retries.

The current validator provides a committed local transfer log and one-unit transfers. The browser wallet backs up signing keys and receive nonces and can sign native transfers. Independently verifiable finality remains on the roadmap. The public testnet carries no monetary value. [Open the P2PARTY wallet](https://p2party.com/wallet/) · [Wallet help](https://p2party.com/wallet/help/)

### Currency and signing suites

The **P2PARTY** ticker denotes whole native units (zero decimal places). The wallet exports `nativeCurrency` for chain configuration. The [coin icon](https://p2party.com/logo-cat.svg) is also the web client favicon. Testnet units have no monetary value.

| Suite ID | Signing key        | Legacy / v2 payment size | Network availability             |
| -------- | ------------------ | -----------------------: | -------------------------------- |
| 1        | ML-DSA-65          |      5,505 / 5,520 bytes | Public testnet                   |
| 2        | SLH-DSA-SHA2-192s  |    16,516 / 16,531 bytes | Public testnet                   |
| 3        | ML-DSA-87          |      7,463 / 7,478 bytes | Explicitly enabled local genesis |
| 4        | SLH-DSA-SHAKE-256s |    30,100 / 30,115 bytes | Explicitly enabled local genesis |

Select the algorithm when generating a key, then pass that key to `nodeSigner`. A transfer that changes suites uses a fresh recipient commitment. The current owner must still sign using the suite that owns the input.

Call `provider.request({ method: "demos_getSuitePolicy", params: [] })` before preparing a new receive request or submitting an offline transfer. The response applies to `forHeight`; an intervening commit can advance the height. The package exports `signatureSuites` for canonical algorithm names, IDs and wire sizes. [Consensus rules](../../src/ledger/README.md#signature-suite-retirement)
