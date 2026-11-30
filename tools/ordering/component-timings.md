# Where a signed payment spends its time

The later 1,024-payment study reached **496.51 wallet-verified payments/s** on the same machine. It also measured backlog at 1,000 offered arrivals/s and identified snapshot admission and state commitments as the next targets. [Capacity study](payment-capacity.md)

In the earlier leaf-cache study on 30 November 2026, four local stake-weighted validators processed **185.23 independently signed payments/s** in 256-payment bursts. Each wallet checked its payment ID, a quorum of execution signatures and its receipt path. The p95 time from sending one payment to verifying its receipt was **1.007 s**. The public Hazel service has one operator. These measurements describe the four-process experiment on one Apple M2 Max.

## Hashing the sparse commitment with the native provider

Six matched pairs compared the same validator and wallet programs with two native SHA-512 implementations on one Apple M2 Max. Each pair started four fresh validators and submitted 256 different ML-DSA-65 payments per run. Every wallet verified its payment ID, quorum certificate and inclusion proof. The validators kept their 70 ms round, durable SQLite writes and existing consensus rules.

| Measurement                                      | Previous native backend | OpenSSL SHA-512 |
| ------------------------------------------------ | ----------------------: | --------------: |
| Append 64 claims to a tree of 273, median        |                16.91 ms |         8.98 ms |
| Append 1,024 claims to a tree of 593, median     |               270.91 ms |       142.75 ms |
| Wallet-verified payments/s, median of six bursts |                  166.37 |          204.44 |
| Submission to verified receipt, pooled p95       |                 1.125 s |         0.934 s |

The component workload checked every intermediate root against the previous native executable. The payment experiment alternated which build ran first. Individual burst throughput ranged from 121.27 to 194.26 payments/s on the reference and from 194.46 to 221.76 on the candidate. This spread is why the earlier 185.23/s figure is retained with its own baseline below. Sustained arrivals and independently hosted peers remain to be measured. [Raw component and payment timings](provider-timings.jsonl) · [Native implementation](https://github.com/p2party/libdemos/blob/ffaf0451509e8dad6adf500f9d91d1e7ab423cf7/ledger/state.c) · [OpenSSL Project, _EVP message digests_](https://docs.openssl.org/3.5/man3/EVP_DigestInit/)

**What still takes time.** Three additional 256-payment bursts recorded the timers inside each worker. Summed across the four validators and averaged per burst, peer inventory polling occupied 2,100.2 ms, admission waiting for an executed snapshot 1,658.9 ms and appending claims to the native tree 897.7 ms. One native append averaged 37.40 ms. The DAG ordering walk averaged 0.013 ms per call. Timers include concurrent waits and nested work. These figures identify admission and execution overlap as a more promising next experiment than changing the topological sort. [Three process profiles](component-profiles.jsonl) · [Summarizer](summarize-profile.mjs)

To repeat, build the native addon and CLI at `2e2dcfc` and `ffaf045` using the build instructions in [native replay](native-replay.md) and [native throughput](native-throughput.md). Run `node tools/ordering/benchmark-state.mjs REFERENCE_DIR CANDIDATE_DIR`. Use the same bundled peer and wallet driver for both payment runs, alternating `P2PARTY_NATIVE_BIN` between those directories and giving the driver `256 1 1 4`.

## Changes measured separately

| Workload                                                 | Reference | Change selected |     Receipt p50 |     Receipt p95 |
| -------------------------------------------------------- | --------: | --------------: | --------------: | --------------: |
| 64 payments, reuse the native state between checkpoints  |   77.52/s |         88.73/s | 0.709 → 0.604 s | 0.750 → 0.707 s |
| 256 payments, reuse the native state between checkpoints |   65.78/s |        155.87/s | 1.588 → 1.113 s | 2.494 → 1.244 s |
| 64 payments, cache the occupied leaf path in C           |   88.31/s |     **98.88/s** | 0.614 → 0.549 s | 0.670 → 0.616 s |
| 256 payments, cache the occupied leaf path in C          |  170.15/s |    **185.23/s** | 0.954 → 0.832 s | 1.180 → 1.007 s |

Each row uses its own contemporaneous reference. The first study used six complete alternating pairs. In another pair the old release still had 16 of 256 receipts outstanding 55 s after admission. A subsequent attempt to repeat that baseline reached the same deadline with 42 outstanding and stopped before the candidate. Both failures are in the data. The local epoch allowed proposals through round 28 and stopped at round 32. The second study ran six blocks, one for each ordering of the reference, the selected change, and an alternative that queued overlapping checkpoint extensions. All 36 bursts completed. The selected change ranged from 144.53 to 209.44 payments/s at 256. Five separate 64-payment bursts with three of the four validators online gave 105.06/s and 0.600 s p95. [Trial records](commitment-trials.jsonl) · [Earlier 30.83 to 65.25 payments/s result](native-throughput.md)

**Native execution.** A validator retains its latest completed execution state and the matching libdemos sparse tree. It verifies each new spend, appends new spent, move and owner commitments, and signs the resulting root. Only an exact extension of the same validated history and admission policy can reuse the tree. A different history or an in-flight predecessor can be independently replayed from genesis. With 256 prior payments and 16 new payments, the final native code took a median **16.73 ms** to extend and **348.67 ms** to replay from genesis. All six pairs reproduced the root, receipt and independent sparse witness. This cache is disposable. The node reconstructs its state from its durable history after restart. [Native replay and pinned source](native-replay.md)

**Sparse commitments.** Each keyed leaf has 512 binary levels. When another claim splits a compressed edge, the bottom 480 SHA-512 steps on the existing leaf often have the same inputs as before. Libdemos keeps the digest at depth 32 in the space a branch would use for its children. A deeper split derives its digest from the leaf. Starting from 593 existing claims, an append of 1,024 took a median **273.4 ms**, down from **455.5 ms**. At 64 claims added to 273, the times were **17.2 ms** and **28.8 ms**. Every intermediate root matched the independently built reference executable, including empty, short and non-power-of-two batches in parity tests. [C implementation](https://github.com/p2party/libdemos/blob/2e2dcfc9ec19197d3994b11f7f73fa4f0af074dc/ledger/state.c) · [Raw append and replay measurements](commitment-trials.jsonl)

## Looking up the latest execution certificate

Each wallet receipt request checks the journal for the latest certified execution height. SQLite previously visited the certificate rows and sorted the candidates on every request. An index on height lets it read the last entry directly. For certificates at the same height, the latest insertion still wins. Existing journals gain the index when the ordering validator opens them. [SQLite, _Query Planning_, §2.2, Sorting by Index](https://www.sqlite.org/queryplanner.html#sorting_by_index)

| Stored checkpoints | Previous lookup | Indexed lookup |
| -----------------: | --------------: | -------------: |
|                 64 |        0.196 ms |       0.016 ms |
|              1,024 |        3.463 ms |       0.016 ms |
|              4,096 |       14.083 ms |       0.017 ms |

These are medians of five paired trials on one M2 Max. Each trial averaged 100 warm calls to the validator’s certificate reader on the same on-disk SQLite journal. Each synthetic certificate contained 13,500 bytes of padding, and two rows shared each height. The experiment timed lookup and JSON decoding. Voting, signature verification and network delivery were outside the timer. Reproduce it with `node tools/ordering/benchmark-certificate-lookup.mjs`. [Benchmark source](benchmark-certificate-lookup.mjs) · [Raw timing records](certificate-lookup-timings.jsonl)

## Four validators and a wallet, stage by stage

The local benchmark opens a private IPC channel to each validator when profiling is requested. All validators are ready before the parent starts the measurement. The ordinary-payment window ends at the last independently verified receipt. Each process reports only count, elapsed time, failures and latency distribution for fixed stage names. The rows below average three 256-payment bursts per implementation, in rotating order. Validator milliseconds sum the work or wait across four processes per burst. Stages nest and overlap, particularly admission waiting for a state update. They cannot be added to obtain transaction latency. The timing runs above used profiling switched off. [Raw process and wallet profiles](component-profiles.jsonl) · [Summarizer](summarize-profile.mjs)

| Stage                                             | Reference ms/burst | Selected ms/burst | Selected mean per call |
| ------------------------------------------------- | -----------------: | ----------------: | ---------------------: |
| Admission waiting for the executed state          |            3,313.1 |           1,770.4 |               4.846 ms |
| Eligibility and native authorization at admission |              368.6 |             392.6 |               1.196 ms |
| Durable admission transaction                     |              235.8 |             250.3 |               0.765 ms |
| Select proposal inputs                            |            1,223.3 |             648.9 |              14.107 ms |
| Verify proposal and payload commitments           |              454.9 |             409.2 |               0.977 ms |
| Wait for availability quorum                      |              787.3 |             727.7 |              15.705 ms |
| Record and sign a vote                            |              607.3 |             539.7 |               2.182 ms |
| Persist an availability certificate               |              394.6 |             409.8 |               2.207 ms |
| DAG ordering and anchor walk                      |                2.4 |               2.1 |               0.011 ms |
| Native check during ordered execution             |              329.8 |             292.3 |               0.281 ms |
| Apply accepted spends in memory                   |                2.5 |               2.7 |               0.003 ms |
| Encode new state claims                           |                3.1 |               3.2 |               0.158 ms |
| Append claims and compute the native root         |            2,041.5 |           1,229.1 |              61.455 ms |
| Build the receipt tree                            |                9.9 |               9.4 |               0.470 ms |
| Collect matching execution votes                  |               43.9 |              49.7 |              13.553 ms |
| Assemble receipt and inclusion path               |               14.0 |              14.2 |               0.055 ms |
| Decode HTTP JSON                                  |               39.2 |              34.5 |               0.023 ms |
| Poll peer certificate inventory                   |            1,630.8 |           1,549.7 |               7.547 ms |

A scheduled round waits about 70 ms by design. Pool and inventory synchronization include network waits and retries. The native verification timings include worker-queue delay, execution and delivery of the result. DAG topological ordering itself averaged 0.011 ms per admitted certificate. The client separately recorded 102.3 ms per burst verifying execution certificates, 12.4 ms binding payment IDs, and 5.3 ms verifying inclusion. The four validator processes together used 3.30 s of user CPU and 0.99 s of system CPU per profiled burst. The workload therefore spends substantial time waiting for fresh executed state and writing and distributing certificates. JSON decoding and claim packing are smaller contributors in this workload.

**What the timer includes.** Node 26.13.1, Bun 1.4.5, OpenSSL 4.1.0, libsodium 1.0.22 and SQLite 3.54.1 ran on one M2 Max. Validators had weights 4, 4, 4 and 2 and separate FULL-synchronous local SQLite journals. Each validator endpoint admits one client payment at a time. An independently signed ML-DSA-65 payment is 5,505 bytes. A single wallet asks one endpoint for every receipt, sequentially, after admission finishes. Its round-trip timings include polling and transport. Keys, genesis and signatures are prepared before the throughput timer. Median setup in three additional 256-payment profiles took 2.2 ms for keys and inputs, 86.8 ms for genesis and committee setup, 134.9 ms to sign and identify the payments, and 282.0 ms to launch validators to readiness. Throughput divides all completed payments by total elapsed time. Receipt p50, p95 and p99 use nearest rank on all individual sender-to-verification measurements.

## Receiving a payment to 1,024 recipients

A separate six-pair experiment used one 81,224-byte ML-DSA-65 payment per trial. The wallet authenticated a fresh checkpoint, fetched the **last recipient’s** unit and verified its ownership, inclusion and absence of a spend. The earlier path started three C processes, each rebuilding the entire snapshot. A current snapshot now serves each canonical proof directly from the completed native tree after comparing all 64 bytes of its root to the requested checkpoint. While a tree is being updated or once it has advanced, the immutable historical claim list still supplies the original proof.

| Median time, same optimized native CLI in both variants | Three tree rebuilds | Proof from matching tree |
| ------------------------------------------------------- | ------------------: | -----------------------: |
| Submission through verified transaction receipt         |           853.24 ms |                857.54 ms |
| Obtain the fresh checkpoint                             |             7.99 ms |                  8.34 ms |
| Retrieve and independently verify the recipient’s unit  |       **891.80 ms** |              **6.36 ms** |

The 140-fold improvement is in retrieving the individual output. All 1,024 credits belong to one signed payment. Three instrumented pairs measured about 902 ms across three native rebuilds per wallet read. On the new path, looking up those three witnesses took about 0.04 ms in the serving validator and verifying the three sparse paths took 3.23 ms in the wallet. Byte-for-byte parity covers membership, absence, a stale root, a busy writer, and the older reference CLI. [Paired trials](commitment-trials.jsonl) · [Code and profiling measurements](component-profiles.jsonl)

## Choices that missed their target

- SQLite write-ahead logging retained FULL synchronization and reduced admission journal time from 251 to 135 aggregate ms per burst. Vote and certificate writes took longer. The end-to-end result over six unprofiled pairs fell from 157.32 to 147.43 payments/s at 256 and from 86.32 to 82.82 at 64. The selected build keeps the existing journal mode. [SQLite, _Write-Ahead Logging_](https://sqlite.org/wal.html) · [SQLite, _PRAGMA synchronous_](https://sqlite.org/pragma.html#pragma_synchronous)
- Reusing only prior transaction decisions while rebuilding the native tree saved little. The isolated 16-payment extension still took 537.63 ms versus 596.79 ms cold. Reusing the actual native tree cut the same extension to 27.53 ms before the lower-level leaf change.
- The alternative that reused the epoch funding snapshot and serialized overlapping extensions reached 186.81 payments/s at 256, with 1.277 s p95 versus 1.007 s for the selected build. The selected build favors the shorter receipt tail. At 64 the alternative reached 102.24/s with 0.683 s p95, versus 98.88/s with 0.616 s p95. [All variants and per-payment timings](commitment-trials.jsonl)

## Revalidating peer certificate inventories

Each validator polls its peers for certificates it might have missed. We tested caching the encoded inventory at the sender and making a conditional HTTP GET with an ETag. A peer could reuse the last response after a 304 and still retry any certificates missing locally.

Four loopback validators on one M2 Max each used the retained native state tree and the occupied-leaf cache. Each run submitted 256 separately signed payments and independently verified every receipt. Six alternating pairs used the same 70 ms round interval. Median throughput was **185.84 payments/s** with ordinary polling and **179.84 payments/s** with conditional GET. Median per-burst p95 receipt time was **0.915 s** and **0.949 s**, respectively. The ranges overlap. Production source retains ordinary polling. These runs leave the effect on a bandwidth-limited wide-area network open. [Raw per-payment records](experiments/inventory-revalidation.jsonl) · [Exact candidate patch](experiments/inventory-revalidation.patch) · [R. Fielding, M. Nottingham and J. Reschke, HTTP Semantics, RFC 9110 §13.1.2 (2022)](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.2)

To reproduce, build the peer and benchmark below in a clean checkout, then apply the candidate patch in a second checkout and rebuild its peer. Alternate the two bundles with the same native binaries and workload, using `256 1 1 4` for one burst per invocation.

## Run the measurements

Build the native binaries using the pinned source and CMake instructions in the native replay and throughput guides. For a paired leaf comparison, use two otherwise identical native directories with libdemos at `03615e6aeb54b3233e011504db636cee9fb689cc` and `2e2dcfc9ec19197d3994b11f7f73fa4f0af074dc`. Build this checkout’s binding against each library. Keep the reference CLI available for independent root and witness checks. The benchmark creates its own keys and journals on loopback. Profiling is opt-in and adds no service endpoint. [Native build](native-replay.md#run-locally) · [Binding and compiler instructions](native-throughput.md#reproduce)

```sh
RUN_DIR=$(mktemp -d)
bun build tools/ordering/peer.mjs --target=node --format=esm --outfile="$RUN_DIR/peer.mjs"
bun build tools/ordering/benchmark-payments.mjs --target=node --format=esm --outfile="$RUN_DIR/payments.mjs"
bun build tools/ordering/benchmark-replay.mjs --target=node --format=esm --outfile="$RUN_DIR/replay.mjs"
export P2PARTY_PEER_BUNDLE="$RUN_DIR/peer.mjs"
node "$RUN_DIR/payments.mjs" 64,256 6 1 4
P2PARTY_ORDERING_PROFILE=1 node "$RUN_DIR/payments.mjs" 256 3 1 4 > "$RUN_DIR/profile.jsonl"
node tools/ordering/summarize-profile.mjs "$RUN_DIR/profile.jsonl"
node tools/ordering/summarize-profile.mjs tools/ordering/component-profiles.jsonl leaf-cache 256 1 leaf-path
node "$RUN_DIR/payments.mjs" 1 6 1024 4
node "$RUN_DIR/replay.mjs"
node tools/ordering/benchmark-state.mjs "$REFERENCE_NATIVE_BIN" "$P2PARTY_NATIVE_BIN"
```

## What these runs leave open

Sustained arrivals, growing state, independent operators, wide-area latency, disk stalls and recovery under load still need measurement. At one million independent 5,505-byte payments/s, one copy of the signed bytes requires 44.04 Gbit/s before replication. A payout to many recipients and a quorum vote each count separately from an independently signed payment. Narwhal motivates separating data availability from order. Pilotfish motivates testing partitioned execution against a serial baseline. Their published performance figures belong to their own workloads and protocols. [G. Danezis, L. Kokoris-Kogias, A. Sonnino and A. Spiegelman, “Narwhal and Tusk,” EuroSys 2022](https://arxiv.org/abs/2105.11827) · [Q. Kniep, L. Kokoris-Kogias, A. Sonnino, I. Zablotchi and N. Zhang, “Pilotfish,” revised 2025](https://arxiv.org/abs/2401.16292)
