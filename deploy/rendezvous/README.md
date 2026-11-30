# Hazel validator services

The two HTTPS origins in [pilot.json](pilot.json) each serve a separately keyed rendezvous store and a Hazel validator at `/rpc`. They share one machine, administrator, failure domain and voting identity. The browser reads the two signed settings together. Chat messages travel directly over WebRTC. The hosted gateway sees each connection address and can associate a booking with its two seats. [Browser flow](https://p2party.com/blind-chat/) · [Protocol and references](https://p2party.com/protocol/#blind-rendezvous)

## Following and checking Hazel

Validator 1 orders payments in the original database. Validator 2 has a dedicated login and database, `p2party_hazel_validator2`, on the same PostgreSQL host. Its service, `p2party-hazel-replica`, checks each ordered receipt with the pinned native verifier, including the input state, height, signature and resulting output. A wallet can submit to either endpoint. The second acknowledges only after its own database contains the verified payment. Both endpoints use one order and one operator. [Ordering node health](https://validator-1.p2party.com/rpc/health) · [Replica health](https://validator-2.p2party.com/rpc/health)

Compare `demos_getGenesisHash`, `demos_getProtocol` and signed receipts at the same height on the two RPCs. The replica's health reports both `verifiedHeight` and `sourceHeight`. It returns HTTP 503 while disconnected or catching up. Retrying the identical signed bytes is safe even if a wallet lost its reply. A service restart reloads the locally committed height. The operator playbook waits for verified catch-up before switching the public route. The separate databases allow replay and recovery tests on this host. Independent fault tolerance still requires other hosts and administrators.

## What a reservation buys

| Choice    |          Maximum approved by default | Service                              |
| --------- | -----------------------------------: | ------------------------------------ |
| Sponsored |                                    0 | Two seats, one minute each           |
| Paid      | 1 test P2PARTY after wallet approval | The same service, funded by the host |

Each participant starts their clock by connecting within three minutes of admission. Each seat receives up to 32 MiB of store response bodies and 4,096 requests **at each store**. The signed compact profile reads 141,296 bytes per store every 500 ms, about 34 MB per connected browser-minute across the pair. Headers, client uploads, TLS and public descriptor reads add traffic. Four simultaneous two-seat reservations, up to 16 sponsored and 32 total per UTC day, bound the pilot. At most four new paid quotes per rolling hour can claim fresh receiving commitments.

The buyer creates a random checkout key. For a paid reservation the gateway assigns a fresh operator receiving commitment exactly once. It checks the confirmed unit’s commitment, signature suite, weight and creation height in the local ledger. Retrying a checkout reissues the same seats. An unused paid reservation can be recovered with the private checkout link when capacity is available. The first activation starts use. The guest needs only the invitation. The purchased service is timed access, and a direct connection depends on both browsers and their networks.

PostgreSQL owns the admission decisions, expiry and counters. Gateways reserve small blocks before forwarding store traffic. A restart may discard unused credit in a worker's last block. Requests after expiry fail even when a worker still has credit. The gateway strips credentials before streaming requests to the loopback stores. Each store owns one SQLite history and one signing key. Additional gateway replicas can share the booking database. A given store identity requires a single writer.

## Build and operate

1. Check out the public SDK revision recorded in [sdk.json](sdk.json). Run `bash deploy/rendezvous/build.sh /path/to/sdk /path/to/build` from the server checkout using its pinned Bun. The build verifies the WASM digest and installs the compact store from SDK source.
2. In the website checkout, run `node scripts/prepareRendezvousReceivers.mjs /private/new-backup production@/path/to/vault-identity 16`. Keep the encrypted wallet and vault-protected recovery code offline. The script reopens both backups and exports the public receive list. Generate a fresh backed-up batch to replenish inventory. Prior quoted commitments remain assigned to their original buyers.
3. Configure the two DNS records with Terraform. In `deploy/ansible`, set `P2PARTY_RENDEZVOUS_BUILD` to the artifact directory and `P2PARTY_RENDEZVOUS_PUBLIC_RECEIVERS` to its operator’s public `receivers.json`. Run `ansible-playbook playbooks/rendezvous.yml`. The play checks the runtime, grants the gateway read access to public ledger columns, verifies each store and reloads Caddy.
4. Verify `/rpc/health`, `/service/terms` and `/.well-known/p2party-store/prototype-v1` on both origins, then complete a two-browser conversation. Source website configuration from the deployed pilot manifest. The wallet request pins the downloadable genesis file checksum. The validator also checks the canonical decoded-ledger fingerprint.

The store services rotate to a fresh key and SQLite chain on the 1st and 15th at midnight UTC. The gateway pauses new reservations during the preceding 245 seconds and the first ten seconds of the new period. Restarts within each generation reuse the same chain. The rotation removes ephemeral data belonging to the retired store. The PostgreSQL ledger and checkout records have a separate lifecycle.

## Reproduce the checks

The throwaway PostgreSQL tests cover signed payment, duplicate submission, late collection, cross-worker contention, wrong-store tickets and quota exhaustion. The local funded case uses the same native verifier as Hazel. Supply the worker, SHA-256, native verifier and loopback database as in the repository tests and run `bun test tests/rendezvousBookings.throwaway.test.ts`. The site’s `e2e/hosted-blind-chat.mjs` opens two Chromium contexts and exchanges a message in each direction. Pointing it at the public site consumes one sponsored reservation. [Compact profile and timings](https://github.com/p2party/p2party-js/blob/ca0984841c7b7056e583d5e32f6d114842d1ae31/examples/browser-rendezvous/compact-profile.md)

On 30 November 2026, two isolated Chromium profiles on one client machine used the public TLS endpoints. Creating the sponsored invitation took **836 ms**. Both peers authenticated **3,826 ms** after Connect and verified both messages by **3,975 ms**. With both stores and TLS on loopback, the corresponding values were 130 ms, 2,841 ms and 2,961 ms. These are individual runs with the compact 500 ms schedule. Separate client networks and mobile paths still need measurement.

The release check from **p2party.com** opened the invitation in **1,621 ms**. Both peers authenticated in **3,331 ms** from Connect and verified both messages in **3,452 ms**. Across both browsers, 348 completed store-data requests had median **92 ms** and p95 **170 ms** duration. Six descriptor reads had median 46 ms, the booking took 141 ms, and the two seat activations took 90 and 190 ms. HTTP requests overlap, so their times cannot be added to estimate end-to-end delay. The two profiles shared a client machine and network.

Server trust assumptions matter for metadata protection. Express analyzes two servers under an assumption that at most one is malicious. Both Hazel endpoints answer to the same operator, who can observe both sets of accesses. [S. Eskandarian, H. Corrigan-Gibbs, M. Zaharia and D. Boneh, _Express: Lowering the Cost of Metadata-hiding Communication with Cryptographic Privacy_, USENIX Security 2021](https://www.usenix.org/conference/usenixsecurity21/presentation/eskandarian)
