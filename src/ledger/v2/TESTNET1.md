# The testnet at height 4

The chain keeps its genesis, chain IDs, 128 indivisible valueless units and all previous receipts. The native and Ethereum transport IDs stay embedded in the public genesis. A node will refuse to install the upgrade after a legacy record already occupies its activation height. [Genesis](../../../deploy/testnet/genesis.json) · [Public announcement](https://p2party.com/protocol/#testnet-1-upgrade-at-height-4)

The first accepted record at or above height 4 must be an ownership claim or a v2 payment. The head can remain at height 3 until an owner submits a signed record. New records have one input, one ordinary output, a weight of one and zero fees. The signer can use ML-DSA-65 or SLH-DSA-SHA2-192s. A single writer orders this testnet. Independent administration, transaction-order consensus and proof-of-stake voting are subsequent milestones.

## Automatic activation

The public testnet was first released as Testnet 1. At height 4 the validator can spend any existing unit in one ordinary libdemos payment. An offline owner keeps the same backup, balance and original input ID. An unused receive request from before activation can still receive funds afterward. Users authorize their payment once, when they choose to send it.

Both the validator and the wallet open the full stored owner commitment with the suite, public key and nonce hash carried by the payment. A pre-activation input must match the original derivation. An output created later can match either supported receive-request derivation. After this check the native verifier checks the chain-bound signing statement, input, amount, output, expiry and signature. PostgreSQL commits the spend and receipt atomically. There is no balance conversion, bulk rewrite or second signing format for ordinary payments.

The database pins the activation heights. Installation fails if it would reinterpret a height already committed. Replay applies the rules for the historical height, and receipt IDs and bytes at heights 1–3 remain reproducible. The RPC publishes both `activationHeight` and `directSpendHeight`. The separate `rulesDigest` identifies libdemos’s native verification rules.

Sui coordinates protocol versions at epoch boundaries after validators signal sufficient stake-weighted support. Cosmos SDK specifies a named upgrade at an agreed block height. The testnet uses the height approach with its existing single writer. Mainnet still needs an independently administered validator set and a certified decision about which version takes effect. See S. Blackshear et al. (2024), _Sui Lutris_. [Sui epochs and reconfiguration](https://docs.sui.io/develop/sui-architecture/epochs) · [Cosmos SDK, x/upgrade](https://docs.cosmos.network/sdk/latest/modules/upgrade/README) · [arXiv:2310.18042v5](https://arxiv.org/abs/2310.18042v5)

## Ownership and replay

Older clients can still submit an explicit self-claim. All integers are unsigned big-endian. A claim body consists of `PC`, byte 2, the 32-byte chain ID, the 32-byte canonical genesis fingerprint, the 8-byte activation height, the 64-byte input ID, the 1-byte suite, the 8-byte weight, the 64-byte SHA-512 of the receive nonce and the fixed-width public key. The witness is that suite's signature. The message is the length-prefixed tagged SHA-512 of the body under `p2party/ledger/v2/claim`, signed under the same FIPS context. The claim ID uses `p2party/ledger/v2/claim-id` over the body. The new output uses libdemos's v2 output-ID function at index zero.

The validator opens the unspent v1 commitment with the supplied public key and nonce hash, verifies the signature, and derives the new chain-bound commitment from the same opening. An intercepted claim can only assign the unit back to its owner. A signed transfer under a different context cannot claim it. PostgreSQL records the consumed input, new unit and receipt in one transaction. A retry of the same accepted bytes returns the same ID. A restored wallet derives both commitments from its existing key and nonce.

V2 payments use libdemos's `PL` wire format and the `p2party/ledger/v2/move` signature context. The testnet retains a height-based expiry. For the native verifier, the consensus clock advances exactly 1,000 milliseconds per accepted record, with no advancement while the ledger is idle. Valid expiry heights run from the accepting height through 86,400 heights later. A replica can therefore reproduce the result entirely from the ordered public records. [Native format and statement](https://github.com/p2party/libdemos/blob/44a0687b7290b6d658888d6b5a771a11ffde67fe/include/demos_ledger.h)

Call `demos_getProtocol` to read both activation heights, the genesis fingerprint and the native rules digest. Submit signed bytes through `demos_sendRawTransfer`. The existing height and ID receipt lookups work across the boundary. Each read handle identifies one public commitment. The wallet adds up its individual commitments locally.

## Check both wallet transports

A loopback validator with PostgreSQL accepted a direct ML-DSA-65 payment through viem at height 4 to an older receive request. The SLH-DSA-SHA2-192s recipient spent it through ethers at height 5. Both clients read the same output balances. Resubmitting the last payment through viem returned its original ID. The test uses fresh keys and a disposable genesis. To reproduce it, build the client with `npm --prefix clients/evm ci` and `npm --prefix clients/evm run build`. Set `P2PARTY_TEST_POSTGRES_URL` to the isolated loopback fixture and supply `P2PARTY_TEST_LEDGER_VERIFIER`, `P2PARTY_TEST_V2_WORKER` and `P2PARTY_TEST_V2_SHA512` for the native executables. Run `bun --no-env-file test clients/evm/tests/upgrade.test.ts`. [Executable cross-client test](../../../clients/evm/tests/upgrade.test.ts)

## Crypto providers

Bun supplies SHA-512. Node uses its built-in crypto provider. The browser uses Web Crypto for AES-GCM, randomness, asynchronous SHA-512 and ML-DSA operations supported by its runtime. The portable wallet carries the libdemos C implementation and OpenSSL 3.5.9 compiled to WebAssembly for missing primitives and synchronous operations. Ethereum read handles require original Keccak-256. The published worker includes OpenSSL and verifies signatures as an unprivileged process. [Bun, CryptoHasher](https://bun.com/docs/runtime/hashing) · [Node.js, Web Crypto API](https://nodejs.org/api/webcrypto.html) · [Portable native worker](https://github.com/p2party/libdemos/releases/tag/ledger-worker-v2-preview.2)

NIST (2024), _Module-Lattice-Based Digital Signature Standard_, FIPS 204. [doi:10.6028/NIST.FIPS.204](https://doi.org/10.6028/NIST.FIPS.204). NIST (2024), _Stateless Hash-Based Digital Signature Standard_, FIPS 205. [doi:10.6028/NIST.FIPS.205](https://doi.org/10.6028/NIST.FIPS.205)

## Codec measurements

Nine warmed batches on Apple M2 Max, macOS arm64, Bun 1.4.5. Times are median microseconds per operation for a signed, one-unit payment. They exclude signature verification, hashing of payment identifiers, network latency and database commits. Run `bun --no-env-file tools/benchmark-ledger-codecs.ts` to measure another machine. [Benchmark source](../../../tools/benchmark-ledger-codecs.ts)

| Operation                                                                 | ML-DSA-65, 5,520 B | SLH-DSA-SHA2-192s, 16,531 B |
| ------------------------------------------------------------------------- | -----------------: | --------------------------: |
| Hex decode, previous per-byte parser                                      |             234.15 |                      695.66 |
| Hex decode, runtime                                                       |               0.88 |                        2.51 |
| Hex encode, previous per-byte formatter                                   |             162.84 |                      480.52 |
| Hex encode, runtime                                                       |               1.00 |                        1.33 |
| Native worker frame via an intermediate hex string                        |               8.94 |                       23.40 |
| Native worker frame from the original bytes                               |               1.33 |                        1.65 |
| Inspect the supported payment header with DataView                        |              0.040 |                       0.039 |
| Decode the complete payment layout with libdemos WASM, including the copy |              0.283 |                       0.465 |

The two layout rows do different work. The wallet can read fixed fields by borrowing a view of the input buffer. Libdemos walks and bounds-checks the native structure, including the witness, before the validator can accept it.

Until 6 December 2026 the testnet was called Hazel, after the rabbit who leads the group in Richard Adams’s _Watership Down_ (1972), and the name Fiver was kept for a future network with its own genesis. It is now simply the testnet. [Public roadmap](https://p2party.com/roadmap/#after-the-height-four-upgrade) · [Publisher’s synopsis](https://www.penguin.co.uk/books/5749/watership-down-by-adams-richard/9780241953235)

The independent signature-suite schedule applies at the candidate receipt height across claim, direct spend and payout formats. Read `demos_getSuitePolicy` to see which keys a new output may use and which inputs may still be spent. [Operator settings and historical replay](../README.md#signature-suite-retirement)
