# Time to a wallet-verifiable payment

On 30 November 2026, four loopback Node.js 26.13.1 processes on one Apple M2 Max running macOS 27.2.1 used distinct ML-DSA-65 consensus keys, separate durable SQLite journals and voting weights 4, 4, 4 and 2. Each burst ran against a fresh, disposable genesis. All peers stayed up during measurement. The configured voting interval was 70 ms. Every independently funded payment was a pre-signed 5,505-byte native v1 ML-DSA-65 wire. [Individual observations](payment-bursts.jsonl) · [Measurement code](benchmark-payments.mjs)

| Payments offered per burst | Payments verified over five trials | Median time to verified receipt | 95th percentile | Observed payments/s |
| -------------------------: | ---------------------------------: | ------------------------------: | --------------: | ------------------: |
|                          1 |                                  5 |                          327 ms |               — |                 2.9 |
|                          8 |                                 40 |                          545 ms |          719 ms |                13.0 |
|                         16 |                                 80 |                          800 ms |        1,042 ms |                15.4 |

Each payment’s timer begins at its own submission. The stop condition is a client verifying the execution certificate and Merkle inclusion for the signed payment and matching its input and output IDs. Submissions used up to one outstanding request per validator. One reader checked every payment via the first validator, sleeping 20 ms between incomplete scans. Admission acknowledgements, key generation, advance signing and startup have separate timings or fall outside the interval. The rate divides all verified payments by the sum of the five first-submit-to-last-proof intervals at each size. It measures finite bursts and includes the client’s proof collection. The percentiles group individual transactions across trials and use nearest rank for p95. With just five single-payment samples the observed range was 314–412 ms.

To repeat, build the pinned native tools described in [Native replay](native-replay.md), install the server dependencies and run the following from the repository root. Output is one JSON object per burst. The peer bundle and coordinator use Node’s native post-quantum signing. Each run removes its disposable keys and database when it ends.

```sh
export P2PARTY_NATIVE_BIN=/absolute/path/to/built/ledger/tools
bench_dir=$(mktemp -d)
export P2PARTY_PEER_BUNDLE="$bench_dir/peer.mjs"
bun build tools/ordering/peer.mjs --target=node --format=esm --outfile="$P2PARTY_PEER_BUNDLE"
bun build tools/ordering/benchmark-payments.mjs --target=node --format=esm --outfile="$bench_dir/burst.mjs"
node "$bench_dir/burst.mjs" 1,8,16 5 > "$bench_dir/results.jsonl"
```

The public testnet has one ordering operator. These figures give neither its service capacity nor sustainable throughput for an independently administered network. The next measurement needs current testnet v2 execution, mixed signing suites, independent hosts, offered versus finalized load over sustained intervals, and p50/p95/p99 under congestion, process loss and recovery. Account for gossip, storage, checkpoint size and wallet catch-up. Earlier native layout timings isolate a different cost. [Testnet wire and codec measurements](../../src/ledger/v2/TESTNET1.md#codec-measurements)

Graph-based ordering can overlap data distribution and voting. Bullshark’s authors measured roughly 125,000 transactions/s and two seconds of latency with 50 parties. The published Mysticeti-C evaluation reports over 100,000 transactions/s at about half a second for wide-area consensus commit. Workload sizes, hardware and the point at which the authors stop the clock all matter. A DAG performance figure cannot predict the time a testnet wallet needs to verify a post-quantum payment. [Spiegelman et al., _Bullshark_, CCS 2022](https://doi.org/10.1145/3548606.3559361) · [Babel et al., _Mysticeti_, NDSS 2025](https://www.ndss-symposium.org/ndss-paper/mysticeti-reaching-the-latency-limits-with-uncertified-dags/)
