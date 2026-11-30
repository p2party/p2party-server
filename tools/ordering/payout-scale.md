# Payouts and certified transaction throughput

Four local stake validators now certify **65.25 independently signed payments per second** in paired 64-payment bursts, up from 30.83 under the same wallet checks. At 256 payments, admission and state replay limit throughput. [Measurements, raw trials and reproduction](native-throughput.md)

A recipient count describes what one payer authorized. Transaction throughput counts how many independently signed payments wallets can verify per second. A relay cooperative can pay 4,096 suppliers from one funded input in three transactions. Four thousand different customers each paying a relay require four thousand spending authorizations.

## What runs

- **Funded PostgreSQL ledger.** The original funded profile accepts up to 1,024 outputs. A fresh genesis can pin `payoutWireBytes: 131072` and its canonical fingerprint in `LEDGER_PAYOUT_GENESIS_SHA256`. The wallet, primary, replica, database constraint and HTTP request limit recognize that profile. The public Hazel genesis has 128 indivisible units and signs whole-unit transfers.
- **Longer lists.** Client 0.5.0-testnet.1 provides `payoutCapacity` and `signPayoutSeries`. From a 4,096-weight input the integration test paid 1,696, then 1,696, then 704 recipients. The first two payments also created a private-wallet-controlled change output. Resubmitting every wire was idempotent. All 4,096 recipient IDs, amounts and commitments matched on a second database. Each envelope settles atomically. Wallets should retain the signed wire and its private change opening before submission.
- **Stake-backed ordering experiment.** In a separate loopback network the funding owners sign the byte budget in the epoch terms. The signed registry pins it for every validator. Availability votes bind all signed bytes. Execution verifies the signature, reserves the input, and atomically creates the indexed outputs. Each proposal carries up to 512 KiB of signed transactions. Up to 95 of the smallest legacy payments fit in that many bytes. The pool admits at most 64 pending wires per validator and reserves every destination across restarts.
- **Receiving after disconnection.** The wallet challenges its pinned committee with a fresh nonce. Once sufficient stake signs the same checkpoint, it can fetch the receipt and sparse state witnesses from a signer at `GET /unit/{anchor}/{unitId}`. The wallet checks the certificate, signature, output index, amount, owner commitment and unspent status at that checkpoint. It can switch proof sources while keeping the checkpoint fixed. [Fresh checkpoint implementation](fresh-tip.mjs) · [Wallet verifier](wallet-proof.ts)

## What fits in a signed payment

This format uses 187 fixed bytes, one public key, one signature and 74 bytes per output. Its network profile controls the envelope. The sending signature suite determines the space left for recipients and change.

| Spending suite     | Maximum outputs in 128 KiB | Bytes at that width |
| ------------------ | -------------------------: | ------------------: |
| ML-DSA-65          |                      1,697 |             131,026 |
| SLH-DSA-SHA2-192s  |                      1,548 |             131,011 |
| ML-DSA-87          |                      1,671 |             131,060 |
| SLH-DSA-SHAKE-256s |                      1,365 |             131,053 |

## Observed on one Apple M2 Max

Four separate Node 26.13.1 processes had their own SQLite journals and ML-DSA-65 operator keys. Their bonded weights were 4, 4, 4 and 2. In the three-online run the fourth validator stayed offline for the entire trial. Each run used a fresh committee and genesis. Recipient and payer keys, signing and node startup preceded the timer. Every credited recipient in a payout had a separately generated key. The timing starts at the first HTTP submission and ends after the wallet checks the last stake-weighted execution certificate and receipt inclusion proof. Rates divide total completed work by the sum of trial durations. The proof columns measure the additional wallet reads after receipt verification.

| Independent payments per burst | Recipients per payment | Validators online | Trials | Verified payments/s | Recipient credits/s | Median receipt | Median last-recipient proof |
| -----------------------------: | ---------------------: | ----------------: | -----: | ------------------: | ------------------: | -------------: | --------------------------: |
|                             32 |                      1 |                 4 |      3 |               25.30 |                25.3 |         1.09 s |                           — |
|                             64 |                      1 |                 4 |      3 |               28.18 |                28.2 |         1.61 s |                           — |
|                              1 |                  1,697 |                 4 |      3 |               0.439 |               745.2 |         2.36 s |                      2.49 s |
|                              1 |                  1,697 |                 3 |      3 |               0.357 |               605.2 |         3.02 s |                      2.48 s |
|                              2 |                  1,697 |                 4 |      2 |               0.480 |               814.2 |         2.36 s |                      5.02 s |

The 64-payment trials had a 2.41 s p95 wallet receipt time. A fresh checkpoint challenge took a further median 6–8 ms in the bulk runs. The bounded prototype still rebuilds the sparse state tree for a changed ordered history and invokes the native tree tool for each requested witness. Repeated reads of an identical ordered history share one local replay. Loopback bursts on one operator's machine establish a baseline. Sustained WAN throughput, mixed suites, disk retention and user-visible tail latency over long histories need separate measurements. [Raw trials](payout-scale.jsonl) · [Previous single-recipient measurements](payment-bursts.md)

## Engineering toward millions of transactions per second

At 1 million independently signed, 5,505-byte ML-DSA-65 payments per second, one complete copy of incoming transfers costs **5.505 GB/s or 44.04 Gbit/s**. At 2 million it costs **11.01 GB/s or 88.08 Gbit/s**. These decimal wire budgets precede replication, framing, votes and state writes. A larger recipient list amortizes one spending signature across a batch. An independent payer still needs its own authorization.

1. Measure sustained offered, accepted and wallet-certified independent transactions with varied input contention and signature suites. Count retries once, and record p50/p95/p99 latency, growing queues, disk bytes and catch-up after an outage.
2. Separate dissemination workers from ordering votes so validators can fetch and retain batches independently. Narwhal provides the reference design and measures the effect of adding workers. [G. Danezis, L. Kokoris-Kogias, A. Sonnino and A. Spiegelman, “Narwhal and Tusk,” EuroSys 2022](https://arxiv.org/abs/2105.11827)
3. Partition execution and state-proof construction by owned inputs. Preserve deterministic conflict resolution, including collisions on a payout's last recipient and transactions spending its change. Pilotfish studies distributed execution within a validator. Block-STM studies deterministic parallel execution with conflicts. Reproduce roots against serial replay before using either approach in consensus. [Q. Kniep et al., “Pilotfish: Distributed Execution for Scalable Blockchains,” revised 2025](https://arxiv.org/abs/2401.16292) · [R. Gelashvili et al., “Block-STM: Scaling Blockchain Execution by Turning Ordering Curse to a Performance Blessing,” PPoPP 2023](https://arxiv.org/abs/2203.06871)

## Reproduction

Use the native binaries described in the ordering README, Node 26 with post-quantum signing support and Bun. The harness generates local keys, runs loopback peers and deletes the temporary signing journals on exit.

```sh
run_dir=$(mktemp -d)
bun build tools/ordering/peer.mjs --target=node --format=esm --outfile="$run_dir/peer.mjs"
bun build tools/ordering/benchmark-payments.mjs --target=node --format=esm --outfile="$run_dir/benchmark.mjs"
export P2PARTY_PEER_BUNDLE="$run_dir/peer.mjs"
node "$run_dir/benchmark.mjs" 32,64 3 1 4
node "$run_dir/benchmark.mjs" 1 3 1697 4
node "$run_dir/benchmark.mjs" 1 3 1697 3
node "$run_dir/benchmark.mjs" 2 2 1697 4
```

The PostgreSQL and replica checks run in the normal native-backed integration suite. [Database tests](../../tests/ledgerPayoutPostgres.ts) · [Payout and bonded-input regressions](payout.test.mjs)
