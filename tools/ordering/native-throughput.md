# Faster wallet-verified payments

A follow-up on 30 November measured 185.23 wallet-verified payments/s in 256-payment bursts and a median 6.36 ms to retrieve and verify one recipient’s current unit. [Per-component measurements and equivalent-workload comparisons](component-timings.md)

On 30 November 2026, six alternating pairs of runs on an Apple M2 Max took four local validators from **30.83 to 65.25 independently signed payments per second**. Median time from submission to a wallet-verified receipt fell from 1.73 s to 0.85 s. The earlier published 28.18 payments/s came from three runs. Five fresh baseline runs before the changes gave 26.41 payments/s. [Raw trials](native-throughput.jsonl) · [Original study](payout-scale.md)

| Four-member committee             | Payments per burst | Trials | Wallet-verified payments/s | Receipt p50 | Receipt p95 | Receipt p99 |
| --------------------------------- | -----------------: | -----: | -------------------------: | ----------: | ----------: | ----------: |
| Original, all online, alternating |                 64 |      6 |                      30.83 |      1.73 s |      2.41 s |      2.43 s |
| Upgraded, all online, alternating |                 64 |      6 |                      65.25 |      0.85 s |      0.95 s |      0.99 s |
| Upgraded, one validator offline   |                 64 |      5 |                      62.49 |      0.88 s |      0.97 s |      1.01 s |
| Upgraded, all online              |                128 |      3 |                      67.80 |      1.22 s |      1.59 s |      2.02 s |
| Upgraded, all online              |                256 |      3 |                      49.96 |      2.00 s |      3.36 s |      4.56 s |

Each trial creates four separately journaled peers, fresh keys, a stake registry with weights 4, 4, 4 and 2, and distinct funded input units. One ML-DSA-65 spending key signs each 5,505-byte transfer separately, with independent unit openings and recipients. Signing finishes before the timer starts. Each endpoint submits one transfer at a time. The clock runs from the first submission through the last receipt’s local signature, inclusion and payment-ID checks. The round cadence is 70 ms throughout. Throughput is total payments divided by total elapsed time. Latency percentiles use the pooled per-payment samples and nearest rank. Duplicate submissions and payout recipients count zero additional transactions.

## What changed

- **Signature checks.** Profiling one baseline burst counted 124–126 one-shot verifier processes per validator. The optional Node-API binding copies the signed input and trusted state, then runs the same C verifier from pinned libdemos on Node’s native worker pool. Admission and ordered execution each validate the relevant state. Provider failures prevent a vote. The reference executable and binding produced identical replies for valid and invalid inputs across all four supported suites. [C verifier](https://github.com/p2party/libdemos/blob/03615e6aeb54b3233e011504db636cee9fb689cc/ledger/transfer.c) · [Node-API asynchronous work](https://nodejs.org/api/n-api.html#simple-asynchronous-operations)
- **Receipt proofs.** The serving validator previously started 64 separate native processes to prove 64 receipts. Each immutable replay now builds the SHA-512 receipt tree once and indexes payment IDs. A wallet receives the same ordered sibling path and verifies it independently. Tests compare every path against the reference executable at eight tree sizes, including odd and even boundaries. The native worker and indexed proofs together measured 49.74 payments/s in five trials. [B. Laurie, E. Messeri and R. Stradling, _Certificate Transparency Version 2.0_, RFC 9162, §2.1.3 (2021)](https://www.rfc-editor.org/rfc/rfc9162#section-2.1.3)
- **Availability notifications.** A validator announces the vertex ID and votes as soon as it obtains a quorum. Recipients recover the proposal they already journaled before voting, then verify the complete certificate and its parents. Inventory polling repairs missed announcements. The sender allows one outstanding notice per peer. With all three changes, a separate seven-trial series measured 59.09 payments/s. The alternating comparison above controls for run order.

In the profiled baseline burst, the four peers launched 124, 126, 124 and 126 transfer checks. Their summed child turnaround was 744, 746, 717 and 741 ms respectively. Each peer made four sparse-root calls taking 289–292 ms cumulatively. The peer serving all 64 receipt proofs spent an additional 171 ms in proof subprocesses. Concurrent calls overlap, so these durations cannot be added to recover elapsed transaction time.

## Where the time goes next

At 64 payments the upgraded trials spent a median 105 ms admitting the workload and 34 ms inside the wallet’s proof verifier. At 256 payments, admission alone took 1.61 s. Peers retain up to 64 pending transactions each, order bounded proposals, and reconstruct sparse state from genesis for changed histories. A continuously offered workload with a growing history, separately administered validators, realistic network delay and mixed signing suites remains to be measured. The testnet’s public validator does not run this local committee.

For a million of these independently signed payments per second, even one copy of the signed payload needs **44.04 Gbit/s** before framing, replication and votes. The next experiments are bounded dissemination workers and incremental or partitioned execution checked against serial roots. _Narwhal and Tusk_ separates dissemination from ordering. _Pilotfish_ distributes execution inside each validator. Both papers evaluate workloads and networks different from this signing and wallet-verification test. [G. Danezis, L. Kokoris-Kogias, A. Sonnino and A. Spiegelman, EuroSys (2022)](https://arxiv.org/abs/2105.11827) · [Q. Kniep, L. Kokoris-Kogias, A. Sonnino, I. Zablotchi and N. Zhang, _Pilotfish_, revised 2025](https://arxiv.org/abs/2401.16292)

## Reproduce

Follow the existing native build instructions to set LIBDEMOS and P2PARTY_NATIVE_BIN. Install Node headers matching the runtime. These runs used Node 26.13.1, Bun 1.4.5, OpenSSL 4.1.0 and libsodium 1.0.22. Build the optional binding from the same checkout as the executable. [Pinned native build](native-replay.md#run-locally)

```sh
cmake -S tools/ordering/native -B "$LIBDEMOS/build/ordering" -DLIBDEMOS_SOURCE="$LIBDEMOS" -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=OFF
cmake --build "$LIBDEMOS/build/ordering" --target ordering-verify
cp "$LIBDEMOS/build/ordering/ordering-verify.node" "$P2PARTY_NATIVE_BIN/"
sh tools/ordering/test-peer-network.sh
RUN_DIR=$(mktemp -d)
bun build tools/ordering/peer.mjs --target=node --format=esm --outfile="$RUN_DIR/peer.mjs"
bun build tools/ordering/benchmark-payments.mjs --target=node --format=esm --outfile="$RUN_DIR/benchmark.mjs"
export P2PARTY_PEER_BUNDLE="$RUN_DIR/peer.mjs"
node "$RUN_DIR/benchmark.mjs" 64 6 1 4
node "$RUN_DIR/benchmark.mjs" 64 5 1 3
node "$RUN_DIR/benchmark.mjs" 128,256 3 1 4
```

For the paired baseline, build the peer from server commit 883bd4c and point its native directory at the four original executables. Run the same benchmark driver against each peer bundle, in alternating order, with fresh processes each time.
