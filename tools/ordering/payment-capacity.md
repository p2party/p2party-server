# How close are we to 1,000 wallet-verified payments per second?

## Native admission and ordered verification

With 2,048 independently signed ML-DSA-65 transfers scheduled at 1,000/s, four validators on one M2 Max delivered **521.53 wallet-verified payments/s** at the median of three runs. The preceding revision delivered **468.19/s** in three matched runs. Each run started from a fresh genesis. The client checked all 2,048 inclusion paths, outputs and quorum certificates. The 1,000/s offered workload created a backlog on both revisions. The public testnet has a single operator. [Matched per-payment timings, profiles and exploratory runs](admission-timing.jsonl)

| Workload and build      | Individual run rates, payments/s | Median rate | Median time to last receipt | Pooled p95 latency |
| ----------------------- | -------------------------------- | ----------: | --------------------------: | -----------------: |
| 2,048 offered, previous | 468.19, 461.43, 475.14           |      468.19 |                     4.374 s |            2.450 s |
| 2,048 offered, current  | 521.77, 519.68, 521.53           |      521.53 |                     3.927 s |            2.012 s |
| 1,024 burst, previous   | 444.86, 455.49, 441.56           |      444.86 |                     2.302 s |            2.018 s |
| 1,024 burst, current    | 223.77, 458.96, 511.54           |      458.96 |                     2.231 s |            1.379 s |

The validator can start opening an independently signed transfer against the last executed input while the next committed anchor is replayed. A bounded cache binds the native result to the complete wire and the exact immutable input object under the ledger’s pinned policy. Four eligible signature checks can run on native workers. The state machine applies the ordered wires sequentially, checking the actual accepted height, ownership, prior spends, recipient reuse and output collisions. A child whose input is created in the same group takes the ordinary verification path. Payouts use their existing full verifier. The queue still checks the current anchor and epoch before a durable acknowledgement. A restart can discard every cached result and replay from the journal.

One instrumented 1,024-payment run recorded 5.16 s awaiting admission snapshots, 1.79 s appending sparse state claims, and 2.9 ms walking the DAG across all four processes. These intervals overlap. The earlier reference profile appears below. An exploratory run of the preceding revision still had 150 unverified receipts at the 55 s deadline. All twelve matched runs completed. The slowest candidate burst delivered 223.77/s. The next measurements are sustained load over a longer epoch, parallel construction of independent sparse leaf paths and trials across different operators’ machines. Pilotfish describes a versioned queue for distributing execution and a recovery protocol for workers. [Kniep, Kokoris-Kogias, Sonnino, Zablotchi and Zhang, _Pilotfish: Distributed Execution for Scalable Blockchains_, arXiv:2401.16292v3 (2025)](https://arxiv.org/abs/2401.16292v3)

A second profile timed the native request itself. Across the four validators, 5,132 native authorization jobs for a 1,024-payment burst spent 8.21 s in the worker queue and verifier combined. Ordered execution spent 0.80 s waiting on those results. Admission and peer replication can verify a wire before its ordered position, so timing just the final await understates the cryptographic work. In that run, admission snapshots accounted for 4.91 s, sparse-tree appends 1.82 s and graph ordering 3.2 ms. These are elapsed stage totals across concurrent processes.

## Earlier grouped-receipt measurements

Four local stake-weighted validators on one Apple M2 Max completed a median **496.51 payments/s** for bursts of 1,024. With **2,048 arrivals scheduled at 1,000/s** and the wallet checking receipts while submissions continued, the median was **463.38/s**. Each payment had its own funded input, destination commitment, ML-DSA-65 signature and verified receipt. The public testnet has one operator. [Complete timing records, including rejected experiments](payment-capacity.jsonl)

| Four validators, three fresh runs per workload | Wallet-verified payments/s | All queued, median | Last receipt, median | Individual latency, pooled p95 |
| ---------------------------------------------- | -------------------------: | -----------------: | -------------------: | -----------------------------: |
| 256-payment burst                              |                     265.23 |             109 ms |               965 ms |                         964 ms |
| 1,024-payment burst                            |                     496.51 |            1.440 s |              2.062 s |                        1.624 s |
| 2,048 arrivals offered at 1,000/s              |                     463.38 |            3.674 s |              4.420 s |                        3.301 s |

The burst timer runs from first submission until the wallet checks the last receipt. Individual burst latency starts with submission to the local queue. The offered-load timer uses each payment’s scheduled arrival, including time spent waiting for backpressure. All three offered-load runs completed, at 217.67, 486.12 and 463.38/s. One machine hosted the four validators and wallet. Genesis setup and wallet signing precede the timer. The wallet contacts one endpoint, trusts its own committee pin and recomputes every payment ID, expected output and inclusion path. The benchmark keeps 70 ms proposal pacing and SQLite FULL durability. Large workloads use a longer local epoch to keep it open during admission.

## What changed

- A wallet can request sixteen receipts under one execution certificate. It verifies the stake quorum once, then checks each requested ID and its position against that same signed root. Missing receipts occupy their requested positions. The individual-receipt RPC is available throughout.
- Up to eight independent payments can share one local journal commit. The validator verifies every authorization against its anchored view, then rechecks reservations, capacity and the head before acknowledging. A new conflict rolls back the whole group. The queue can hold up to 256 small wires within the previous worst-case wire byte budget. A 64-entry queue with grouped writes reached just 96.31/s at 1,024 because batches waited for space.
- Long sparse-tree paths reuse an OpenSSL SHA-512 context. Across six matched pairs, 1,024 new claims took 95.80 ms, down from 143.44 ms. Every intermediate root agreed with the previous executable. The wallet inclusion verifier compiles the native C verifier into a standalone 6,969-byte WASM module. In twelve paired Node trials, 1,024 ten-sibling paths took 9.26 ms in WASM and 7.87 ms with CPU-native hashing in the test reference. The portable verifier uses the same checked C source as the native CLI. [Native source](https://github.com/p2party/libdemos/tree/859a8a47bced96b64dda94e86a68cbcd523c19a2/ledger) · [Laurie, Messeri and Stradling, _RFC 9162_, §2.1.3, 2021](https://www.rfc-editor.org/rfc/rfc9162.html#section-2.1.3)

## What takes the remaining time

One instrumented 1,024-payment run recorded the following times. Validator totals sum work or waiting across four processes. Calls overlap and contain other stages.

| Stage                                      | Calls |    Total |
| ------------------------------------------ | ----: | -------: |
| Admission waiting for an executed snapshot |   311 | 6,185 ms |
| Native admission verification              | 1,222 | 3,698 ms |
| Computing the sparse commitment            |    44 | 1,759 ms |
| Native checks during ordered execution     | 4,112 | 1,306 ms |
| DAG ordering walk                          |   457 |     4 ms |
| Wallet receipt requests, including waiting |   208 |   935 ms |
| Wallet quorum signature checks             |    78 |    32 ms |
| Wallet inclusion checks                    | 1,024 |    16 ms |

To sustain 1,000/s, the wallet must keep up with **70 unique payments per 70 ms** and the backlog must stop growing. Each 5,505-byte signed payment already costs 5.505 MB/s per complete payload copy at that rate. The next implementation to test is a pipeline that validates against versioned inputs while the last checkpoint is being built. Recheck the input, expiry, suite policy and conflicts at the final ordered position. Parallelize the independent 480-level leaf paths before merging them into the canonical tree. A wallet stream keyed by certified anchors could then replace repeated polling for currently missing receipts. Test the complete path at a fixed arrival rate over minutes and on separate hosts, including a late validator and conflicting inputs. The graph walk took four milliseconds across the whole instrumented burst.

Two experiments illustrate the constraints. Four-way speculative native checks at predicted heights reached a median 472/s at 1,024 and did extra work whenever a height prediction missed. Holding back already-proposed wires for two rounds produced fast small bursts, but **18 receipts were still missing at the deadline** in the third large burst. Both experiments were removed from the selected implementation. Kniep and colleagues describe a versioned execution queue and recovery protocol in Pilotfish. Its independent-worker design is a candidate for testing with our state roots and receipt semantics. [Kniep, Kokoris-Kogias, Sonnino, Zablotchi and Zhang, _Pilotfish: Distributed Execution for Scalable Blockchains_, arXiv:2401.16292v3, 2025](https://arxiv.org/abs/2401.16292v3)

## Reproduce

Build the native CLI and addon using the pinned [native replay instructions](native-replay.md). Set `P2PARTY_NATIVE_BIN` to their directory. The final optional benchmark arguments are receipt group size, submission group size and scheduled payments/s. A zero offered rate selects the burst workload.

```sh
bun build tools/ordering/peer.mjs --target=node --outfile=/tmp/p2party-peer.mjs
bun build tools/ordering/benchmark-payments.mjs --target=node --outfile=/tmp/p2party-pay.mjs
export P2PARTY_PEER_BUNDLE=/tmp/p2party-peer.mjs
node /tmp/p2party-pay.mjs 256,1024 3 1 4 16 8
node /tmp/p2party-pay.mjs 2048 3 1 4 16 8 1000
P2PARTY_ORDERING_PROFILE=1 node /tmp/p2party-pay.mjs 1024 1 1 4 16 8 > /tmp/p2party-profile.jsonl
node tools/ordering/summarize-profile.mjs /tmp/p2party-profile.jsonl '' 1024
bun build tools/ordering/benchmark-receipt-paths.mjs --target=node --outfile=/tmp/p2party-paths.mjs
node /tmp/p2party-paths.mjs
```
