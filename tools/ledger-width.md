# How many recipients can one payment reach?

The study paid 1,024 and 4,096 different disposable ML-DSA-65 keys using the existing native v2 transfer format. Each recipient then authorized an onward spend, consolidating the units back into one output of exactly the original value. The native worker verified every signed move. The study used a local in-memory set of unspent outputs, a disposable network and a zero-fee currency policy. The testnet’s public policy allows one input and one output of weight one. Its 128 indivisible genesis units cannot fund 1,024 positive outputs. [Study code](benchmark-ledger-width.ts) · [Native payout and consolidation](ledger-width-tree.ts) · [Public network rules](../src/ledger/v2/TESTNET1.md)

| Recipients | Payout moves in three levels | Total signed payout bytes | Consolidation moves in four levels | Total signed consolidation bytes |
| ---------: | ---------------------------: | ------------------------: | ---------------------------------: | -------------------------------: |
|      1,024 |                           69 |                   456,582 |                                147 |                        6,325,410 |
|      4,096 |                          273 |                 1,809,990 |                                585 |                       25,301,250 |

For 1,024 recipients, one funding input split four ways, each resulting unit split sixteen ways and each of those split sixteen ways again. For 4,096 recipients all three levels split sixteen ways. The consolidation grouped at most eight inputs per move. The worker verified the owners’ openings, signatures and value conservation at each step. The fixture consumed each input once, rejected previously used commitments, counted distinct recipient public keys, and checked the final supply. Each move has its own outcome. A payout split across many moves can stop partway and would need a durable progress record for retries. This run measured neither database commits nor consensus TPS.

#The 0.7.0 byte-budget profile and the four-validator certification measurements extend the original width studies below. [Payout series, checkpoints and transaction rates](ordering/payout-scale.md)

## What a single atomic transaction would cost

The two v2 count fields are one byte each. A new encoding using two 16-bit counts would add two bytes to the 56-byte header. With ordinary unit outputs and otherwise identical fields, its raw signed size would be 58 bytes plus 74 per output plus the input costs below. These are layout calculations checked against the byte lengths of signed v2 vectors. Existing validators cannot decode these wider counts. [Native wire specification](https://github.com/p2party/libdemos/blob/44a0687b7290b6d658888d6b5a771a11ffde67fe/include/demos_ledger.h)

| Input signature suite | Bytes per input, including key and signature | 1 input → 1,024 outputs | 1,024 inputs → 1 output | 1 input → 4,096 outputs |
| --------------------- | -------------------------------------------: | ----------------------: | ----------------------: | ----------------------: |
| ML-DSA-65             |                                        5,390 |                81,224 B |             5,519,492 B |               308,552 B |
| SLH-DSA-SHA2-192s     |                                       16,401 |                92,235 B |            16,794,756 B |               319,563 B |

The current raw wire ceiling is 131,072 bytes. One payer and 1,024 ordinary outputs fit that byte budget under either spending suite. One payer and 4,096 outputs exceed it. Eight SLH-DSA-SHA2-192s inputs and one output already exceed the ceiling in today's format, so seven is the effective maximum for that configuration. RPC hex, gossip, indexes and proofs add further costs.

On an Apple M2 Max, Node 26.13.1 and the native OpenSSL 3 worker, 1,024 sequential checks of a warmed one-input, two-output reference payment took a median of **159 ms** with ML-DSA-65 and **366 ms** with SLH-DSA-SHA2-192s across five trials. Each check crossed the worker boundary. This repeated a valid signed vector for each suite. Real traffic also requires independent authenticated state reads, writes, consensus, publication and wallet verification. [Raw measurements](ledger-width-results.jsonl)

### One signed payout on a funded network

Server 0.6.0 and ledger client 0.4.0-testnet.1 implement a one-input payout to 1–1,024 ordinary outputs. One ML-DSA-65 signature paid 1,024 different recipient keys in 81,224 signed bytes over the usual HTTP RPC. The fixture verified every ID, commitment and amount in PostgreSQL. The last recipient recovered its credit by commitment and spent it. A competing spend lost. A separately initialized database fetched the receipt and verified the transaction from genesis. [Wallet codec](../clients/evm/src/payout.ts) · [PostgreSQL exercise](../tests/ledgerPayoutPostgres.ts)

| At 1,024 recipients | Signed bytes |
| ------------------- | -----------: |
| ML-DSA-65           |       81,224 |
| SLH-DSA-SHA2-192s   |       92,235 |
| ML-DSA-87           |       83,182 |
| SLH-DSA-SHAKE-256s  |      105,819 |

All four encodings were signed by the compiled wallet and verified against an independent SHA-512 transcript and the native signature worker. A network's genesis selects the permitted spend and receive suites. NIST specifies the signature algorithms and their context strings in FIPS 204 and 205. [NIST, _Module-Lattice-Based Digital Signature Standard_ (2024), doi:10.6028/NIST.FIPS.204](https://doi.org/10.6028/NIST.FIPS.204) · [NIST, _Stateless Hash-Based Digital Signature Standard_ (2024), doi:10.6028/NIST.FIPS.205](https://doi.org/10.6028/NIST.FIPS.205)

**Wire and ownership.** The 58-byte big-endian header contains `PL`, version 3, kind 1, a 32-byte chain ID, uint64 expiry in the ledger's height clock, zero uint64 fee, uint16 input count 1, uint16 output count and zero uint16 extension length. Next come the 64-byte input ID, one-byte suite, 64-byte nonce hash and suite-width public key. Every ordered output contains kind 1, a suite, a 64-byte commitment and a positive uint64 weight. The final field is one suite-width signature. All outputs together must equal the stored input weight, up to 2^63. Each commitment must be fresh across the entire history.

The ID hashes the body through the last output with the tag `p2party/ledger/v3/payout-id`. The signer authorizes the SHA-512 tagged hash of the 32-byte genesis fingerprint followed by the 64-byte ID, under tag `p2party/ledger/v3/authorize` and signing context `p2party/ledger/v3/payout`. Tagged hashes prefix the ASCII tag with its one-byte length. A recipient derives its unit ID with tag `p2party/ledger/v3/output-id`, the payout ID and the zero-based uint16 output index. A receipt carries the signed bytes, output count and first output ID. Wallets verify the receipt, derive their ID or look up their receive commitment. Values and recipient commitments are visible in the wire.

**Commit and recovery.** One PostgreSQL transaction advances the head, consumes the input, inserts every recipient and records the signed receipt. A collision with a previously funded commitment at index 1,023 rolled back every credit and left the payer able to retry. Repeating accepted bytes returned the original ID even after a recipient spent its credit. A replica refused a receipt with a misreported output count before committing it. [PostgreSQL 18, _Transactions_](https://www.postgresql.org/docs/18/tutorial-transactions.html)

**Local timing.** Across ten runs on one Apple M2 Max with Bun 1.4.5 and PostgreSQL 18.7, an already signed ML-DSA-65 payout took a median 16.2 ms from loopback submission to receipt ID (range 13.8–18.7 ms). Replaying the receipt into a second local database took a median 16.3 ms (14.8–29.5 ms). Each trial used fresh keys and a fresh writer/replica pair. Key generation and signing precede the submission timer. Both databases ran under one operator. Multi-validator finality and sustained throughput need a separate measurement. [Ten observations](payout-timings.jsonl)

**Activation.** An existing development genesis can fund a 1,024-weight input, for example. Supply its canonical fingerprint in `LEDGER_PAYOUT_GENESIS_ID`, set `LEDGER_V2_ACTIVATION_HEIGHT=1`, and configure the existing pinned worker, chain ID, genesis file and verifier. The validator checks these at startup and persists the activation height in PostgreSQL. `demos_getProtocol` advertises `payoutHeight` and `maxPayoutOutputs` on this profile. The testnet's chain ID is reserved for its existing rules. With the throwaway PostgreSQL and verifier variables used by the server's native CI job, the following command repeats the timing run.

```sh
P2PARTY_REPORT_PAYOUT=1 bun --no-env-file test --rerun-each=10 tests/ledgerUpgrade.throwaway.test.ts -t 'one signed HTTP payout'
```

### Larger distributions

The funded profile caps signatures, signed bytes and output writes separately. Its fee is zero. A public design still needs per-output pricing, certified checkpoints covering the full write set and wallet recovery tested across separately administered validators.

For larger lists, test resumable trees or separately funded shards. An alternative is a funded Merkle distribution where recipients prove inclusion and claim individually. Its published manifest must stay available. Funding must cover the authenticated allocations, and a spent-index record must prevent duplicate claims. The chain credits wallets as claims are executed. Uniswap’s published distributor demonstrates the Merkle proof and claimed-index pattern. Sui’s programmable blocks demonstrate atomic composition and document up to 1,024 operations, which is a different unit of work from 1,024 independently signed inputs. [Uniswap, _MerkleDistributor_ implementation](https://github.com/Uniswap/merkle-distributor/blob/master/contracts/MerkleDistributor.sol) · [Sui, _What is a PTB?_](https://docs.sui.io/develop/transactions/ptbs/prog-txn-blocks)

### Repeat the study

Use the pinned v2 worker, its independently checked executable SHA-512 and the corresponding published native vectors. Run from the server checkout. Node supplies signing through the native crypto provider and the worker verifies the resulting transfers.

```sh
study_dir=$(mktemp -d)
bun build tools/benchmark-ledger-width.ts --target=node --format=esm --outfile="$study_dir/width.mjs"
node "$study_dir/width.mjs" "$WORKER" "$WORKER_SHA512" "$VECTORS"
```
