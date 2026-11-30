# How many recipients can one payment reach?

The study paid 1,024 and 4,096 different disposable ML-DSA-65 keys using the existing native v2 transfer format. Each recipient then authorized an onward spend, consolidating the units back into one output of exactly the original value. The native worker verified every signed move. The study used a local in-memory set of unspent outputs, a disposable network and a zero-fee currency policy. Hazel’s public policy allows one input and one output of weight one. Its 128 indivisible genesis units cannot fund 1,024 positive outputs. [Study code](benchmark-ledger-width.ts) · [Native payout and consolidation](ledger-width-tree.ts) · [Public network rules](../src/ledger/v2/TESTNET1.md)

| Recipients | Payout moves in three levels | Total signed payout bytes | Consolidation moves in four levels | Total signed consolidation bytes |
| ---------: | ---------------------------: | ------------------------: | ---------------------------------: | -------------------------------: |
|      1,024 |                           69 |                   456,582 |                                147 |                        6,325,410 |
|      4,096 |                          273 |                 1,809,990 |                                585 |                       25,301,250 |

For 1,024 recipients, one funding input split four ways, each resulting unit split sixteen ways and each of those split sixteen ways again. For 4,096 recipients all three levels split sixteen ways. The consolidation grouped at most eight inputs per move. The worker verified the owners’ openings, signatures and value conservation at each step. The fixture consumed each input once, rejected previously used commitments, counted distinct recipient public keys, and checked the final supply. Each move has its own outcome. A payout split across many moves can stop partway and would need a durable progress record for retries. This run measured neither database commits nor consensus TPS.

### What a single atomic transaction would cost

The two v2 count fields are one byte each. A new encoding using two 16-bit counts would add two bytes to the 56-byte header. With ordinary unit outputs and otherwise identical fields, its raw signed size would be 58 bytes plus 74 per output plus the input costs below. These are layout calculations checked against the byte lengths of signed v2 vectors. Existing validators cannot decode these wider counts. [Native wire specification](https://github.com/p2party/libdemos/blob/44a0687b7290b6d658888d6b5a771a11ffde67fe/include/demos_ledger.h)

| Input signature suite | Bytes per input, including key and signature | 1 input → 1,024 outputs | 1,024 inputs → 1 output | 1 input → 4,096 outputs |
| --------------------- | -------------------------------------------: | ----------------------: | ----------------------: | ----------------------: |
| ML-DSA-65             |                                        5,390 |                81,224 B |             5,519,492 B |               308,552 B |
| SLH-DSA-SHA2-192s     |                                       16,401 |                92,235 B |            16,794,756 B |               319,563 B |

The current raw wire ceiling is 131,072 bytes. One payer and 1,024 ordinary outputs fit that byte budget under either spending suite. One payer and 4,096 outputs exceed it. Eight SLH-DSA-SHA2-192s inputs and one output already exceed the ceiling in today's format, so seven is the effective maximum for that configuration. RPC hex, gossip, indexes and proofs add further costs.

On an Apple M2 Max, Node 26.13.1 and the native OpenSSL 3 worker, 1,024 sequential checks of a warmed one-input, two-output reference payment took a median of **159 ms** with ML-DSA-65 and **366 ms** with SLH-DSA-SHA2-192s across five trials. Each check crossed the worker boundary. This repeated a valid signed vector for each suite. Real traffic also requires independent authenticated state reads, writes, consensus, publication and wallet verification. [Raw measurements](ledger-width-results.jsonl)

### Proposed limits

Target an atomic payout of **1,024 ordinary recipients** as a versioned operation. Keep independent budgets for signed bytes, cryptographic verifications and state writes. Charge for each created output and bound the work of detecting duplicate commitments. Updating the counter fields alone would leave the worker reply, proof generation, RPC limits, database transaction, wallet and replay paths incompatible. Exercise overlapping spends, late failure and atomic rollback, recovery, fees and the published limits across independent validators before activation.

For larger lists, test resumable trees or separately funded shards. An alternative is a funded Merkle distribution where recipients prove inclusion and claim individually. Its published manifest must stay available. Funding must cover the authenticated allocations, and a spent-index record must prevent duplicate claims. The chain credits wallets as claims are executed. Uniswap’s published distributor demonstrates the Merkle proof and claimed-index pattern. Sui’s programmable blocks demonstrate atomic composition and document up to 1,024 operations, which is a different unit of work from 1,024 independently signed inputs. [Uniswap, _MerkleDistributor_ implementation](https://github.com/Uniswap/merkle-distributor/blob/master/contracts/MerkleDistributor.sol) · [Sui, _What is a PTB?_](https://docs.sui.io/develop/transactions/ptbs/prog-txn-blocks)

### Repeat the study

Use the pinned v2 worker, its independently checked executable SHA-256 and the corresponding published native vectors. Run from the server checkout. Node supplies signing through the native crypto provider and the worker verifies the resulting transfers.

```sh
study_dir=$(mktemp -d)
bun build tools/benchmark-ledger-width.ts --target=node --format=esm --outfile="$study_dir/width.mjs"
node "$study_dir/width.mjs" "$WORKER" "$WORKER_SHA256" "$VECTORS"
```
