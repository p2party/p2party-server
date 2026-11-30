# Four local stake-backed validators

Run this from the server checkout with Bun 1.4.5, Node 26.13.1 or later, the pinned native verifier and the client dependencies. It uses loopback TCP, disposable post-quantum keys, one synthetic genesis and four separate SQLite voting journals. [Native build instructions](native-replay.md#run-locally) · [Stake admission, thresholds and withdrawals](stake-epoch.md)

```sh
bun install --frozen-lockfile
npm ci --prefix clients/evm
export P2PARTY_NATIVE_BIN=/absolute/path/to/libdemos/build/ledger
./tools/ordering/test-peer-network.sh
```

## Make a payment on a local chain

The following commands create a new synthetic chain on your machine. Run them from the server checkout after installing the dependencies above. Choose a **new directory outside the source tree**. It will contain a private test wallet, validator keys, voting journals, a genesis file and the signed stake manifest. Initialization refuses an existing directory. Keep the directory at its original path so that the four configurations can reopen their journals.

In one terminal, start the validators:

```sh
export P2PARTY_NATIVE_BIN=/absolute/path/to/libdemos/build/ledger
devnet="${TMPDIR:-/tmp}/p2party-local-1"
./tools/ordering/local-payments.sh init "$devnet"
./tools/ordering/local-payments.sh start "$devnet"
```

`init` prints the chain ID, genesis hash, stake registry ID and four loopback ports. It creates two spendable genesis units of weight 8 each for the test wallet, plus the four units reserved for staking. Each payment slot has a separate receiving commitment controlled by the test wallet. The default interval is ten seconds between voting attempts per peer. The epoch accepts new proposals through round 28. After closure, continue this chain by authorizing a successor committee as described below. You can choose an interval from 70 to 60,000 milliseconds as the last argument to `init`.

In a second terminal, use the same directory, native binaries and checkout. Sign the first payment, submit its signed wire to a running validator and wait for the receipt:

```sh
export P2PARTY_NATIVE_BIN=/absolute/path/to/libdemos/build/ledger
devnet="${TMPDIR:-/tmp}/p2party-local-1"
./tools/ordering/local-payments.sh sign "$devnet" 1
./tools/ordering/local-payments.sh submit "$devnet" 1
./tools/ordering/local-payments.sh receipt "$devnet" 1
```

The signing command writes the signed bytes to `payment-1.json`. It runs offline. The validator replies to submission with the move ID and its local status. It can acknowledge a queued payment before enough stake is online to order it. Re-submit **the same signed file** to retry. The receipt command verifies that the requested move appears in a log signed by more than two thirds of the pinned stake, then saves the certificate, signed move and Merkle inclusion proof to `receipt-1.json`. Payment slot 2 is available for a separate transfer.

Stop the validators with Ctrl-C in the first terminal. In the second, verify the saved payment offline:

```sh
./tools/ordering/local-payments.sh verify "$devnet" 1
```

Offline verification uses the locally pinned chain, genesis and stake registry, reconstructs voting power from the signed bonds, checks the quorum signatures and verifies the payment's inclusion in the certified log. It reports the input and output IDs, zero-based log index and certified checkpoint. The check reads public proof material and the signed payment. It does not require a signing key. Run `start` again with the same directory to resume the journals. A historical receipt remains verifiable after epoch closure. Current ownership requires a fresh state proof.

### Rotate the validators and continue the same chain

Leave the first committee running after its payment. In the second terminal, wait for a closing checkpoint and export its ordered history:

```sh
./tools/ordering/local-payments.sh prepare "$devnet"
```

This can take several minutes with the default voting interval. The command groups closing attestations by checkpoint, verifies voting weight and replays the ordered history against the certified roots. Once it succeeds, stop the first terminal with Ctrl-C to free the four ports.

The following commands model four owner contributions and three old validator endorsements. Each `bond` reads one stake owner's key and opening. It creates a new validator key, a new opening, and a renewal bond signed over the previous closing checkpoint and the new epoch terms. Each `endorse` uses one old validator's journal to replay the proposed successor and persist its choice. Retrying the same choice returns the recorded endorsement. The journal rejects a different choice. Only the public bonds and votes are inputs to the handoff proof.

```sh
for owner in 0 1 2 3; do
  ./tools/ordering/local-payments.sh bond "$devnet" "$owner"
done
for validator in 0 1 2; do
  ./tools/ordering/local-payments.sh endorse "$devnet" "$validator"
done
./tools/ordering/local-payments.sh handoff "$devnet"
./tools/ordering/local-payments.sh start "$devnet/successor"
```

The three selected bootstrap validators have 12 of 14 stake. A different committee may require a different subset or all four endorsements. `handoff` checks the proof from the original registry pin before installing four fresh journals under `successor/`. Each new peer independently verifies the same proof before serving. In this local workflow one machine owns all four old stake keys and provisions all four new operator keys. Each `candidate/private-*.json` contains key material; keep the working directories private. The public `handoff.json` contains the signed bonds, closing history, certificate and endorsements.

With the successors running, sign the _second_ genesis-funded payment. Request a proof for the earlier move from the new committee, too:

```sh
./tools/ordering/local-payments.sh sign "$devnet/successor" 2
./tools/ordering/local-payments.sh submit "$devnet/successor" 2
./tools/ordering/local-payments.sh receipt "$devnet/successor" 2
./tools/ordering/local-payments.sh receipt "$devnet/successor" 1
```

The signed transfers stay with the original test wallet. The two receipt files in `successor/` use the new committee's certificate. If one payment was made in each epoch, the first remains at log index 4, the second appears at index 9, and the accepted log reaches height 10. Four renewal bonds occupy the intervening indices. Both receipts can be verified after all successor peers stop. [Stake epoch and handoff verification](stake-epoch.md)

### JSON-RPC for wallets

The grouped methods take one array argument, for example `params: [[id1, id2]]`. Pin the committee and pass the original requested IDs and reply to `verifyCertifiedTransfers`. It checks each wire and inclusion against the same authenticated checkpoint. [Wallet verification source](certified-transfer.ts) · [Measured capacity and error cases](payment-capacity.md)

Use `POST /rpc` with `Content-Type: application/json` on a configured loopback port. A client can compare `demos_chainId([])` and `demos_getGenesisHash([])` against its local pins before submitting.

| Method                        | Parameter                          | Result                                                                                                                                                                                                   |
| ----------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `demos_submitTransfer`        | Signed native wire                 | A move ID and submission status. A duplicate refers to the same move.                                                                                                                                    |
| `demos_getTransferStatus`     | Native move ID                     | `unknown`, `queued`, `awaiting-certificate` or `finalized`.                                                                                                                                              |
| `demos_getCertifiedTransfer`  | Native move ID                     | A historical receipt bundle, or `null` when this validator has no accepted move to prove. Error `-32005` means that local execution found the payment and a quorum certificate is currently unavailable. |
| `demos_submitTransfers`       | Array of 1–8 distinct signed wires | An ordered list of acknowledgements. New entries share one durable queue transaction.                                                                                                                    |
| `demos_getCertifiedTransfers` | Array of 1–16 distinct move IDs    | One quorum certificate and a positional array of receipt/inclusion pairs. A missing ID has a null entry. The whole result is null if none has a certified receipt.                                       |

Use a one-element positional array for the wire or move ID. A wallet can verify the returned bundle with `verifyCertifiedTransfer(committee, expectedMoveId, bundle)`. Derive the expected ID from the payment and obtain the committee from the pinned stake registry. [Receipt verifier](certified-transfer.ts) · [Wallet state proofs](native-replay.md)

## What the automated run checks

Four owners bond existing native units of weights 4, 4, 4 and 2. Each peer re-verifies the funding transactions, delegation signatures and its configured registry pin on startup. The test coordinator creates the keys under one administrative account.

1. A running validator receives a signed payment through JSON-RPC, handles repeated submission and rejects a conflicting spend. The test kills that validator while all peers are still offline. It reopens its journal with the original payment queued. A second process retrieves the payment. Their combined weight of 8 out of 14 cannot certify a proposal or answer a fresh checkpoint challenge.
2. With the original two offline, a third validator independently queues a different signed spend of the same input. The original two return, bringing the online weight to 12. The nodes commit two ordering anchors. The test verifies the payment's inclusion against the round-four checkpoint at height five and compares both roots to an independent native replay. The conflicting move has no receipt and leaves the third validator’s queue.
3. A populated peer is killed. Its replacement advertises genuinely certified inventory while its certificate storage is unavailable. A fourth validator starts with an empty journal and retrieves and replays the missing data from other sources. The original peer restarts. Their execution attestations match.
4. A wallet rejects an old challenge response, insufficient weight and rollback. During a new quorum outage, the restarted validator can return the historical receipt it collected before shutdown. A validator that has only local execution reports `awaiting-certificate`. A fresh wallet read remains inconclusive.
5. The recipient signs a second payment using the first receipt's output ID. Two validators accept and gossip it while below quorum. Three return with their original journals. The test verifies its inclusion at index five against the round-ten checkpoint and checks both execution roots. Retries of either payment leave the accepted log at six moves.
6. The round-sixteen leader remains offline. The other three validators commit its successor at round eighteen and sign the closing execution checkpoint. The test verifies a candidate owner withdrawal against that certificate. After restart the closing vote remains available and the peer refuses new freshness challenges for the closed epoch.

The timer starts when the original two validators rejoin the third and includes startup, durably storing votes, local communication and catch-up. Results depend on process scheduling and the filesystem. This is a functional recovery test. To compare designs, hold workload, cryptographic suites, stake distribution, persistence and network conditions constant. Measure acceptance-to-finality p50/p95/p99, finalized moves per second, bytes per committed move and stall/recovery time under loss. Compare against a specified baseline on independent networks.

## How a wallet reads a checkpoint

The reader pins the chain, genesis and stake registry locally, generates a random 32-byte challenge and sets a five-second deadline. Each peer signs the challenge, its latest locally committed round and the complete execution checkpoint. The reader verifies both the fresh reply and the execution attestation under the expected peer's key. It accepts the first group with **strictly more than two thirds** of the pinned weight attesting to identical data. Repeated indices add no weight. A minority or an unavailable peer cannot override a valid group. The reader rejects a lower round or height, different roots at the same height and a conflicting anchor at the same round. Callers retain the last verified pin on failure.

This establishes that a quorum recently confirmed that state in the pinned epoch. A stopped chain can confirm the same old height. If peers have moved to different anchors faster than the reader can collect matching replies, the read may fail and be retried with a new challenge. A node that signed epoch closure will no longer answer a freshness challenge. The transfer receipt supplies inclusion for an individual payment. The local wallet verifies successor-committee updates from its bootstrap registry pin. Wider deployment also needs authenticated bootstrap distribution and efficient history consistency checks.

## Scope of the transport

Each peer binds to 127.0.0.1. The fixture configures a finite run of up to 32 rounds, bounded message sizes and explicit local peer ports. Each data source has a separate poller with at most two simultaneous certificate fetches. Voting advances independently and can finish a collection as soon as verified acknowledgments meet the stake threshold. Consensus objects carry native post-quantum signatures. The transport and polling interval are for local tests. Independent administration, authenticated wide-area transport, a reviewed pacemaker, congestion control, and wide-area measurements remain open. Testnet 1 uses its existing single public validator.
