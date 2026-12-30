# Changelog

## [0.14.1] · 2026-12-30

- Accept up to 256 offline text records per page when a reader requests them. The 1 MiB response limit and default 32-row pages remain in place.
- Keep ledger checks read-only. Distinguish rejected transfers from unavailable verification and retry replica catch-up at a bounded rate.
- Update the development dependency locks for cross-spawn and mysql2.

## [0.14.0] · 2026-12-23

### Offline room text and browser alerts

- Each validator host now offers a public [encrypted text feed](deploy/rendezvous/README.md#offline-room-text) through the introduction gateway. Each validator deletes its copy as soon as it accepts a delivery proof, or after 24 hours if no proof arrives. Readers scan the same sequence and identify their messages locally. A repeated upload leaves the original expiry intact. Each feed holds up to 16,384 records or 128 MiB of ciphertext, whichever comes first.
- A separate public feed of cleared commitments lets volunteers discard their copies. These commitments block late uploads until the original expiry. The gateway can link an acknowledgment to the corresponding upload and observe both network addresses.
- The first validator can send empty [Web Push alerts](deploy/rendezvous/README.md#optional-pwa-web-push) for browsers that opt in. This requires separate operator configuration. The relay uses encrypted 48-hour tickets and keeps no subscription database.
- Stored text records have no sender, recipient or room fields. Exact ciphertext lengths, network addresses and timing can still reveal connections. The alert relay can see the push subscription endpoint.
- [Deploy the gateway workers](deploy/README.md#deploy-offline-text-and-optional-web-push) after the ordinary server release and before uploading the updated website. Each worker creates the new tables at startup.

### Other updates

The ledger client, `@p2party/ledger-client`, is released on its own: each version is on npm, and on a GitHub release of this repository tagged `ledger-client-v<version>` as the same tarball with its SHA-512 checksum. The server's releases no longer carry the client or list its changes, which are in its own changelog. The validators still import the client's source from `clients/evm`, and building or deploying the server needs no client tarball. Pushing the tag runs the `ledger-client-release` workflow: it packs the client with `npm run release:pack` from `clients/evm`, creates the GitHub release and stages the same tarball on npm for the owner's approval. Only the build job runs the client's code, and it can write nothing. [Install the client](clients/evm/README.md#install) · [Client changes](clients/evm/CHANGELOG.md) · [Releasing the client](clients/evm/RELEASING.md)

We no longer call the public ledger network Hazel; it is the testnet. The READMEs, the operator and research documents, the server's messages and the test names say so. The network itself is unchanged: its genesis, chain IDs, receipts and RPC methods are as before.

- The replica logs "Testnet replica resumed verified replay" and "Testnet replica cannot verify the ordering peer". A log search for the old words needs the new ones.
- A browser asking for a paid introduction on an operator without the ledger now reads "Paid introductions require the pinned testnet ledger."
- The heading in `src/ledger/README.md` is "The testnet’s two RPC endpoints", at `#the-testnets-two-rpc-endpoints`.
- Deployed names keep the old word until a deploy renames them: the Ansible variable `with_hazel`, the database `p2party_hazel_validator2`, the systemd unit `p2party-hazel-replica` with its description, template and task files, and the `network` value of `deploy/rendezvous/pilot.json`. Changing the unit's description alone would restart the replica. The link `https://p2party.com/protocol/#what-hazel-still-needs` stays as published.
- Past entries of this changelog and the dated records in `README.md` and `deploy/rendezvous/README.md` use the new name. The paragraph in `src/ledger/v2/TESTNET1.md` on where the name came from keeps it.

`CONTRIBUTING.md` now says that this repository, the website and the SDK are public. It still said the server and website repositories were private.

CI's checkouts no longer keep the job's Git token in the workspace, where the tests and their dependencies could read it. No step needed it.

The ledger client's release workflow installs npm from the registry's tarball of npm 12.2.3, checked against the SHA-512 the registry gives for it (pinned in the workflow) before any of it runs, and installed offline without its scripts. `npm install --global npm@12.2.3` took whatever the registry answered.

The ledger client's release workflow refuses a tag whose commit is not on `master`, before it installs or builds anything.

## [0.13.0] — 2026-12-06

**Breaking at the site's cutover.** This release adds signaling protocol 8, the words-and-PIN door of a one room. A final commit, marked for the cutover, removes protocol 7: from then on SDK 0.23.0 and every protocol-7 client are refused with the version close (1003), and the protocol-7 room tables are dropped. Until then a socket opened on `/ws?protocol=8` speaks protocol 8 and every other socket speaks protocol 7. [Protocol 8](README.md#protocol-8-the-words-and-pin-door)

- One member's socket holds a room's door. `doorOpen` registers the room's locator under an Ed25519 door key whose proof binds this socket's login. Arrivals knock, and the server relays the PIN handshake between the two sockets: 64 frames and 256 KiB each way, 16 KiB a frame, 60 s a knock. The holder's `doorAccept` records a successful PIN handshake.
- Door state lives in three new UNLOGGED tables, `Door`, `DoorKnock` and `DoorSignal`: no WAL, no replica, no base backup, emptied by crash recovery. A door's row is keyed by HMAC-SHA-512 of its locator under a key derived daily from the new, required `DOOR_TAG_SECRET`. No table and no log names a locator, and the server keeps no member list. The unique key settles registration races. Every registration that opens or takes over a door gets a new instance id, so a close, a handoff or a takeover voids the knocks of the instance before. The next day's row, registered before midnight, shares the instance. A worker that dies stops renewing its doors, which then enter the 120-s grace that only their keys can reclaim.
- A knock reaches the holder's worker over the sibling link on one host, or through a `DoorSignal` row and a `NOTIFY` on `door_<SERVER_ID>` across hosts. Two signaling hosts sharing one database now serve one set of doors.
- Online-guess limits, counted in worker memory: 10 knocks a minute per source and 60 per /24 or /48. A knock that reached a holder counts as a refusal when the holder refused the PIN or the arrival ended or abandoned it, unless the holder had accepted it. Leaving before the answer counts like a wrong PIN. Refusals are counted per door: after 3 at one door in 10 minutes a source waits 500 ms × 2^(n−3), up to 5 minutes, before knocking there again, and so does its /24 or /48, its refusals counted like one source's. A door takes 4 knocks at once, one of them from any one /24 or /48, and 30 a minute.
- A door session's relay grants are counted per source, 4 an hour for an address and 8 for its /24 or /48, by the operator's grant issuer in the same budget as the address's grants on the HTTPS path, and each lasts 900 s. An arrival may draw on them while its knock is open after the holder's `doorAccept`, and the door's holder while one of its doors has such a knock, both checked against the door's current instance at every request. A socket with a knock still open that asks before the holder's acceptance is recorded is asked again every 100 ms for up to 2 s. A grant is returned, its allocations ended, when the socket it was issued over closes. An accepted knock that ends with `done` admits the arrival: its socket may draw on them for as long as it stays open, whatever becomes of the door, so a guest whose one-use link closed its door at once keeps the relay its link runs over. The admission lives in the memory of the arrival's worker with its socket, in no table, and ends when the socket closes.
- The operator descriptor's relay role names the relay's public IP addresses, `roles.relay.addresses`: one to four, distinct, IPv4 in dotted decimal and IPv6 in its RFC 5952 form, as a URL host writes it. A private member can then refuse a path through a door entrant's relay candidate that a peer announces as a host candidate, which a browser cannot tell from another by its name (security review of 6 December, M3, the SDK's part). The new, required `P2PARTY_RELAY_ADDRESSES` sets them wherever a relay is advertised; the descriptor verifier refuses a relay role without them, so a client or peer that does not know the field refuses this release's descriptors, and the SDK must take it in the same cutover. The shared fixture `tests/fixtures/server-descriptor-v1.json` carries the field and is re-signed with a fresh key.
- Door grants work where the relay role runs apart from the signaling workers, as on the hosted operator, whose relay runs in one process on its TURN host. The worker that holds the socket decides whether it may draw a grant and asks the operator's issuer over the HTTPS account path, under an Ed25519 account of the socket's own and with the client's address in `X-Real-IP`; the issuer charges the grant and returns it. The new `P2PARTY_RELAY_ISSUER` names the relay host's issuer on the private network (`http://host:port`, with `P2PARTY_ORIGIN` the relay host's origin, or `P2PARTY_RELAY_ISSUER_ORIGIN` for a server of another origin, such as the staging server); without it a server that runs the relay role calls its own issuer in process. No new secret or service ([`src/door/relayIssuer.ts`](src/door/relayIssuer.ts), [Protocol 8](README.md#protocol-8-the-words-and-pin-door), "Where door grants come from").

### Security review of 5 December 2026

An independent review of the words-and-PIN door found these on the server; each is fixed with tests. [Protocol 8](README.md#protocol-8-the-words-and-pin-door)

- **UTC midnight (finding 1, high).** The day tag changes at 00:00 UTC, and the holder's worker used to register the new day's tag at its next heartbeat, up to 5 s later. Another key with the words and the PIN could open the door at 00:00:00 and receive every knock until the words were rotated. Now, in the last 10 minutes of each day, the holder's worker registers the next day's tag of every door it holds, under the same key and the same instance, in batches of up to 1,000 rows. At midnight the door rolls over with its knocks. Another key's `doorOpen` on the new day gets `doorHeld`, and a knock with either day's tag reaches the same holder. Doors lost in a database crash are registered again in one batch too. `tests/door/doorRollover.throwaway.test.ts` crosses midnight on an injected clock with an attacker racing at every moment around it, and the attacker never gets `doorOpened`. A control door that misses the carry is taken, so the race in the test is real.
- **Busy replies (finding 2).** A /48 escaped the refusal backoff by sending each knock from a fresh /64. Refusals now count against the /24 or /48 too, in sixes, the ratio of its knock budget to a source's. One /24 or /48 holds one of a door's 4 open knocks at a time. `doorBusy` comes before the door lookup, so it never says whether a door is at this instance. An arrival waits and knocks at the same instance again, and moves on only after `doorAbsent`.
- **`replace` by a removed member (finding 3).** The server cannot know who is in a room: anyone who proves the door key may replace. The displaced holder now always receives `doorReplaced`, which names the door key that took the door (a new field the SDK reads: anything but the room's key is a squat at once), also when the replacing socket closes during its registration, so that the SDK can tell a takeover it did not start. A socket that closed before its registration displaces nobody. The fix is the SDK's rotation of the key and the words on every removal.
- **Tag secret and relay accounts (finding 4).** `DOOR_TAG_SECRET` is required, with no fallback to `DATABASE_URL`: a signaling server without it refuses to start. Door relay grants no longer write SHA-512("door:" ‖ tag) into the logged `p2party_relay.grants`. Each grant is counted under SHA-512 of a per-socket key that only the worker's memory holds. An UNLOGGED grant table was the alternative. It would have split the operator's capacity count and the grant return path over two tables, and crash recovery would have emptied the count while coturn still honoured the grants it had issued. The day keys are not a forward-secret ratchet. Every worker and host must derive them from one static vault secret, so whoever reads that secret could run any ratchet forward ([What the server stores](README.md#what-the-server-stores)).
- **Charging and budgets (finding 12).** An arrival is no longer charged for the holder's endings: `busy`, `gone`, its socket closing, its door closing, moving or being taken over, its worker being lost, or a time-out with no frame from the holder (since 6 December, only one in which the arrival sent its side, M4). An accepted knock is never charged. Instead of 4 grants an hour shared by everyone at a door, each eligible socket has its own 4, so one person with the PIN cannot use up the room's relay (counted per source since the review of 6 December, H1). Knock limits stay per worker. Caddy places each /24 or /48 on one worker, and the caps that protect a PIN are counted per door, on the holder's worker and in the holder's browser.
- **The door proof keeps libsodium.** The `doorOpen` proof is verified by libsodium, as the login proof is. Bun's native Ed25519 opened a door on a forged proof under a small-order key in a test run on 5 December; the door tests now send every small-order key and R, and a non-canonical S, and each is refused.
- **Tests (finding 13).** New tests cover the rollover, a removed member's replace and the old holder's `doorReplaced` on one worker, across workers and across hosts, the meaning of `doorBusy`, and the charging matrix. The privacy test now redeems real door grants (the relay role runs without coturn under a test hook) and checks the rows they leave.

### Security review of 6 December 2026

A second independent review of the door, at the server's state of 5 December, found these; each is fixed with tests. [Protocol 8](README.md#protocol-8-the-words-and-pin-door)

- **Relay exhaustion (H1, high).** A socket was eligible for door grants as soon as it held any door, a locator and a key tied to no room, and grants were counted under an account drawn at each login, so every reconnection had a fresh budget: thirteen sockets from one address took all 50 of the operator's grants, and every other principal got `relay_busy`. Now door grants are counted per source, 4 an hour per address and 8 per /24 or /48, whatever the socket, login or key; a holder is eligible only while somebody it accepted is entering through its door; and a grant is returned, its allocations ended, when the socket it was issued over closes. The counts live in the issuer's memory: no grant row names an address.
- **Peers of an allocation (M3, server part).** The relay refuses as peers the unspecified address `::`, the local-use NAT64 prefix `64:ff9b:1::/48`, and its own `P2PARTY_TURN_RELAY_IP` and `P2PARTY_TURN_LISTEN_IP`. Two allocations on one relay can therefore no longer reach each other through it. Limiting an allocation to the address its grant is meant for needs a change to the project's coturn build and is not in this release.
- **Holding a door busy (M4, server part).** A knock that held one of the door's four slots for the full minute without a frame from the arrival was not charged. It is now, and charges are counted per door at the source and at its /24 or /48 like one source's, so a network that keeps failing at a door waits there while arrivals from elsewhere do not.
- **Charges at every door (L3).** A hostile holder that refused every PIN charged an honest arrival's source and /24 at every door. Charges are now kept per door, under a per-process name of the door that no table or log holds.
- **Clock skew (L1).** A worker whose clock ran more than a minute ahead turned its day early: it swept the previous day's rows while the other workers still knocked with that day's tags, freeing them for another key. Every worker's door days now follow PostgreSQL's clock, read when door mode starts and every minute.
- **An open across midnight (L2).** A `doorOpen` whose registration was written as the day turned was not carried into the new day until the next heartbeat, so another key could take the new day's tag for up to 5 s. It is now carried and moved there before its `doorOpened`.
- **Failures counted.** A heartbeat or carry that fails, again and again, is reported in the worker's log by error code at most once a minute, with no door named; so is a grant that could not be returned.
- **Tests.** New tests cover the grant rows (no address or door in any account, return on close), grants from a separate relay host for sockets on three workers (`tests/door/doorRelayIssuer.throwaway.test.ts`), fake holders, a new login from a spent address, the /24 budget, per-door charges, the silent knock, and workers whose clocks run 90 s or a day off.

### At the cutover (the commit marked CUTOVER)

- Every socket speaks protocol 8; `?protocol=8` is accepted and ignored. `/health`, the operator directory and `deploy.yml`'s gates say protocol 8. A protocol-7 frame closes with 1003.
- Removed with protocol 7: the room mesh (`room`, `leaveRoom`, `peers`, `peerConnection`, `connection`, `description`, `candidate`, `roomId`, `roomLeft`, `peerLeft`), identity rows and routing claims, the `PendingSignal` queue and its LISTEN connection, worker leases and fencing, the login gate, fleet creation counters and room retention. Signaling no longer uses a Prisma client; Prisma stays as the migration runner.
- Removed with them, so nothing protocol 8 does not use is left: the admission budgets for new identities, memberships, room mutations, roster snapshots, `peers` requests, introductions and departure frames, with their settings (`NEW_IDENTITIES_*`, `NEW_MEMBERSHIPS_*`, `MEMBERSHIP_ALLOWANCE_PER_HOUR_OF_AGE`, `MAX_PERSISTENT_IDENTITIES`, `MEMBERSHIP_TTL_DAYS`, `MAX_ROOMS_PER_IDENTITY`, `MAX_PEERS_PER_ROOM`, `ROOM_MUTATIONS_PER_IDENTITY_PER_MINUTE`, `ROSTER_SNAPSHOT_*`, `PEERS_REQUESTS_PER_IDENTITY_PER_MINUTE`, `INTRODUCTION*`), the startup re-key's deadlines, the sibling links' announcements and `broadcast`, and the filter on sibling message kinds. The socket table protects sockets that share a door (a holder and an arrival in a knock) where it protected sockets that shared a room. A deploy waits 28 s per worker for its start, not 113 s.

### Migration

`20261206000000_door_tables` creates the three UNLOGGED tables. `20261206000100_door_lineage` lets one door instance own a row per day, for the next day's row carried before midnight. At the cutover `20261207000000_retire_signaling_v7` drops `_PeerRooms`, `Room`, `PendingSignal`, `Challenge`, `IdentityCount`, `CreationWindow`, `Worker` and `Peer`, with the identity-count functions. Each can run again after an interruption.

### Deployment

- Set `vault_door_tag_secret` (at least 32 bytes, the same for every host sharing the database). `signaling.env.j2` writes it as `DOOR_TAG_SECRET`. A signaling server without it refuses to start.
- Every logical dump passes `pg_dump --no-unlogged-table-data`. [Database backups](deploy/README.md#database-backups)
- Each worker opens one more PostgreSQL connection, for its door channel; at the cutover it drops its routing and lease connections.
- `tasks/relay-addresses.yml` reads the relay host's public IPv4 address (its relay address) and global IPv6 address from its facts, and `signaling.env.j2`, the introduction workers' environment and the relay host's write them into `P2PARTY_RELAY_ADDRESSES`; `hosted_relay_addresses` overrides them.
- `signaling.env.j2` sets `P2PARTY_RELAY_ISSUER=http://{{ network.coturn }}:{{ operator_relay_http_port }}` with the hosted relay, so the signaling workers ask the relay host for door grants, through the firewall rule that already lets the signaling host reach its issuer. The relay host must run 0.12.2 or later, which reads the client's address from `X-Real-IP` sent by the signaling host; with 0.12.1 every door client would share the signaling host's budget.
- One operator key signs the signaling host's descriptors and the introduction stores': the introduction workers' key, which validator-1 signs with and invitations already name. The SDK holds an invitation link's door at the signal instances under the key of the link's stores, and the signaling service had a key of its own, so links had no door. `deploy.yml` and `initial-setup.yml` copy the introduction workers' key (`operator_key_source`) beside the service's own, mode 0600 (`tasks/operator-key.yml`, which refuses to run when the key is missing and never creates one), and `signaling.env.j2` names the copy in `P2PARTY_OPERATOR_KEY_FILE`. The former key stays in place; `signaling_operator_key_file: ""` and a deploy roll back. Regenerate the site's bundled directory after the deploy. [Cutover to protocol 8](deploy/README.md#cutover-to-protocol-8-0130)
- The introduction workers, which serve validator-1 and validator-2, move to this release in the same cutover, right after `deploy.sh`, which does not deploy them. SDK 0.24.0 refuses their 0.11.1 descriptors (protocol 7, a relay role without `addresses`), so links would lose their private path, and the site's `serverDirectory.mjs --write` and `npm run upload` would stop. From `deploy/ansible`: `bash ../rendezvous/build.sh "$PWD/builds/p2party_linux_x64" "$PWD/builds/rendezvous-0.13.0"`, then `P2PARTY_RENDEZVOUS_BUILD="$PWD/builds/rendezvous-0.13.0" ansible-playbook playbooks/rendezvous.yml`. It restarts both workers and the testnet replica and reloads Caddy once. [Cutover to protocol 8](deploy/README.md#cutover-to-protocol-8-0130)
- `playbooks/staging.yml` runs a staging server and the website on the signaling host, at `staging.p2party.com`, for trying a release from a phone before it ships: its own account, unit, loopback port (5960), database, door secret and Caddy site, a copy of the operator's one key, and door grants from the production relay host's issuer (`P2PARTY_RELAY_ISSUER_ORIGIN`). It builds the server from a commit's `git archive` in a new private directory on the control machine (Ansible's `tempfile`, mode 0700), which it removes at the end whether or not the run succeeds; `-e staging_state=absent` removes everything it made. Installing or removing its Caddy site reloads Caddy, which closes the signaling WebSockets open at that moment, production's included, ten minutes later (0.12.2's `stream_close_delay`); the staging site's proxy sets the same delay. Shared with production rather than copied: the dedicated-owner database task (`tasks/owned-database.yml`, also the testnet replica's), the Caddy policy check (`tasks/require-caddy-tls-policy.yml`, also `rendezvous.yml`'s), and `read_json` and `migration_tooling`, which move to `group_vars/all/vars.yml`. [Staging](deploy/README.md#staging)
- No controller step names a fixed path in the shared temporary directory, which another local user could create first: `ansible.cfg.example` keeps Ansible's log and SSH control sockets under `~/.ansible`, and the deployment rehearsal refuses a work directory it does not own (`deploy/rehearsal/run.sh`). Copy the two lines into an existing `ansible.cfg`.
- **Database access (security review of the deploy code, finding 2, medium).** The staging login had no connection limit, and every database kept PostgreSQL's default CONNECT and TEMPORARY for PUBLIC, so a staging build that leaked its pool could take all 100 of `max_connections` from production's signaling and introductions, and the staging login could open the production database, create temporary tables there and call its functions. The new `tasks/database-access.yml`, one task for the whole cluster, revokes CONNECT and TEMPORARY from PUBLIC on every database and grants CONNECT on the production database to its owner, the introduction workers, the paid introductions and the relay; a dedicated owner's database (`tasks/owned-database.yml`) admits that owner alone. The staging and testnet replica logins may hold 8 connections each, set by `tasks/owned-database.yml` when it creates them and on every run. `install-postgres.yml`, `rendezvous.yml`, `hosted-relay.yml` and `staging.yml` run the task after they create a login; `install-postgres.yml --tags database_access` runs it alone. It is safe while production serves: open sessions keep working, granted logins connect as before, a second run changes nothing, and it refuses before any change when a login that can log in owns no database and is not listed. Tested on PostgreSQL 18 with sessions open across the change. [Database access](deploy/README.md#database-access)
- **Staging and the operator key (the same review, finding 3, low).** `staging.yml` builds only a commit on a reviewed branch (`staging.reviewed_branches`: `master` and `fix/door-review-server`, as the control machine's repository holds them) and refuses any other before it builds or changes a host. `-e staging_state=absent` now stops the server and deletes its copy of the operator key before the steps that can fail on another service (Caddy, the database host). The Staging section of `deploy/README.md` states what remains: whoever runs code in the staging process can sign as the operator while staging exists, so staging is meant to exist for one phone test and be removed. [Staging](deploy/README.md#staging)

### Dependencies

- Prettier 3.10.2. Every other package was already at its latest release; Prisma 8 is only a release candidate (8.0.0-rc.40) and stays at 7.10.1. Bun 1.4.5 is the latest release, so the runtime the deploy installs does not change.

## [0.12.2] — unreleased

The relay counts grants per client address. Anyone could take the hosted relay's whole capacity over the public HTTPS grant path (`/service/relay-grant`): an account is a signing key, a fresh key is free, and the only limit was four grants an hour per account, so thirteen keys from one address took all 50 grants, each relaying for 15 minutes, and every other client got `relay_busy`.

- Every grant the relay issues, over HTTPS (accounts and seats) and over signaling sockets, now also counts against the client's address: 4 an hour for an IPv4 address or IPv6 /64, and 8 for its /24 or /48, whatever key or seat asks. A source past either budget gets `relay_busy` and its wait before any work is asked of it. The counts live in the issuing process's memory; no grant row holds an address (`src/relay/sourceGrants.ts`, `RelayGrants`).
- The hosted relay host saw every HTTPS grant request from the signaling host's Caddy, which removed the client's address. Caddy now writes it into `X-Real-IP` from the connection, overwriting any the client sent (`templates/proxied-relay.caddy.j2`), and the relay host trusts that header only from the signaling host's private address.
- `TRUSTED_PROXY_ADDRESSES`, a comma-separated list of IP addresses, names the peers whose `X-Real-IP` is the client's address, besides loopback with `TRUST_LOCAL_PROXY=true`. The signaling worker's own client-address rule reads it too (`admissionAddress`). An entry that is not an IP address stops the server at startup.
- A Caddy reload no longer closes the signaling WebSockets at once. Every proxy of the signaling site sets `stream_close_delay 10m` (`templates/Caddyfile.j2`), so a reload (an introduction-site update, a staging site added or removed, a later deploy's Caddyfile) closes the sockets open at that moment ten minutes later, and their clients reconnect then; a socket that ends sooner is never cut. Measured on Caddy 2.11.9. [Caddy reloads and open WebSockets](deploy/README.md#caddy-reloads-and-open-websockets)

### Deployment

Roll out in this order, so that no step makes every client share one budget. The relay build of 0.12.1 ignores `X-Real-IP`.

1. The introduction sites' Caddy: `ansible-playbook playbooks/rendezvous.yml --tags caddy_config`.
2. The signaling release, which also renders the signaling site's Caddyfile: `../deploy.sh`.
3. The relay host, with the new build and `TRUSTED_PROXY_ADDRESSES`: `ansible-playbook playbooks/hosted-relay.yml`.

The Caddy reloads of steps 1 and 2 still close every open signaling WebSocket at once (code 1001), because the configuration being unloaded has no `stream_close_delay`; clients reconnect. Step 2 restarts the signaling workers, which ends their sockets too. Later reloads close them ten minutes after the reload instead.

## [0.12.1] — 2026-12-05

The hosted signaling and introduction sites accept TLS 1.3 only and, by default, one key exchange: the post-quantum hybrid X25519MLKEM768. Their certificates move to ECDSA P-384. TURN over TLS accepts TLS 1.3 only. The website's edge setting is written in Terraform and not yet applied (see Deployment). The signaling protocol is unchanged, and a self-hosted server keeps whatever its own TLS terminator allows. [Public TLS](deploy/README.md#public-tls)

- Current Chromium, Firefox and Safari, Bun, Node built on OpenSSL 3.5 (24.8 and later were checked), Go 1.24 or later, and curl and other tools on OpenSSL 3.5 or later offer the hybrid and connect. Node 22 and older, tools on OpenSSL 3.0 such as Ubuntu 24.04's Python and curl, and macOS's own curl and LibreSSL are refused while the hybrid is required. One Ansible variable, `tls_require_post_quantum_key_exchange` (default `true`), sets the requirement; `false` also accepts classical X25519, still over TLS 1.3 only.
- P-384, not Ed25519: Chromium 159, Firefox 159, WebKit 27.2 and curl 8.7.1 each refused a site with an Ed25519 certificate and loaded the same site with P-384 (research record `2026-12-05-tls-posture`). Let's Encrypt issues ECDSA P-256 and P-384 and RSA certificates only, and recommends 384 bits ([3 December 2026](https://letsencrypt.org/2026/12/03/crypto-algorithms)). Its ML-DSA certificates through Merkle Tree Certificates aim at early February 2027 ([3 June 2026](https://letsencrypt.org/2026/06/03/pq-certs)). Caddy re-keys a certificate at its next renewal; existing P-256 certificates stay until then.
- The hosted relay's coturn configuration, which the server writes, adds `no-tlsv1_2`. It names no curve, so the relay prefers the hybrid once its host has OpenSSL 3.5 and accepts X25519 meanwhile. This is the release's only change to the server program.
- `tools/check-public-tls.sh strict|fallback|relay <host> [port]` checks a public endpoint with OpenSSL 3.5: the chain, the key exchanges accepted and refused, TLS 1.2 refused and the certificate key.

### Deployment

- `Caddyfile.j2`: a global `key_type p384` and one policy, `(p2party_tls)`, with `protocols tls1.3` and `curves x25519mlkem768` (`curves x25519mlkem768 x25519` when the variable is `false`). The signaling site and both introduction sites (`rendezvous.caddy.j2`) import it first. `rendezvous.yml` refuses to install the introduction sites until the installed Caddyfile defines it.
- Caddy is pinned to `caddy_version` (2.11.9) and held: `tasks/install-pinned-caddy.yml` installs it, and `tasks/require-pinned-caddy.yml` refuses to render a Caddy configuration on another release in `initial-setup.yml`, `deploy.yml` and `rendezvous.yml`. The tags `caddy_package` and `caddy_config` select those steps alone, for the rollout.
- Ansible's reads of public URLs (the public `/health` check and the ledger health checks in `deploy.yml`) run `files/read-json.mjs` under the host's pinned Bun instead of `uri`, whose Python on Ubuntu 24.04 cannot reach a strict site. The certificate is still verified, against the host's store and Bun's.
- The standalone coturn template adds `no-tlsv1_2` and drops `cipher-list` and `ec-curve-name=prime256v1`, which held every handshake to P-256. `hosted-relay.yml` and `setup-coturn.yml` check that the running listener completes TLS 1.3 and refuses TLS 1.2, and `hosted-relay.yml` restores the previous owner if it does not. The coturn upgrade's activation requires TLS 1.3 and restores the previous package otherwise.
- `deploy/coturn/build-deb.sh` builds the pinned coturn for Ubuntu 24.04 or 26.04 from that release's own packaging; the package version names the release (`4.19.2-1p2party4~noble1`, `~resolute1`). The relay needs Ubuntu 26.04 (OpenSSL 3.5.5) to offer the hybrid: [the runbook](deploy/README.md#moving-the-relay-host-to-ubuntu-2604) is written and not yet run.
- Terraform: the website's Cloudflare zone requires TLS 1.3 (`min_tls_version = "1.3"`). Cloudflare offers the hybrid there; this setting does not make it mandatory. **Not applied:** on 5 December a plan from the maintainer's machine would also have replaced every server, the private network and the SSH keys, because its inputs do not match production. The inputs must be reconciled first.
- `deploy/redirect_preflight.py` allows the three redirect rules Terraform manages, including `p2party_frontend_index_url`, which it refused before. A test keeps its list equal to the rules in `p2party_frontend_tls.tf`.
- Applied on 5 December (23:50 to 00:20 EET): the Caddy pin and policy on the signaling host, both introduction sites, the certificates re-keyed to P-384 (the P-256 ones moved to a dated backup on the host), the 0.12.1 deploy, and TLS 1.3 on the relay.
- The Caddy reloads in `rendezvous.yml` and the store cutover no longer claim to keep room sockets: a reload closes every WebSocket Caddy proxies, and clients reconnect.
- The deploy rehearsal installs the pinned Caddy instead of Ubuntu's for releases that pin it, and reads health through Bun.
- Roll out in the order in [Rollout](deploy/README.md#rollout); `-e tls_require_post_quantum_key_exchange=false` on the `caddy_config` step rolls the key-exchange requirement back.

## [0.12.0] — 2026-12-05

One signaling service can run several processes, and one process serves far more logins, joins and relayed frames. The wire protocol is unchanged: signaling protocol 7 and SDK 0.23.0 clients are served as before. [Several workers](README.md#several-workers)

- `SIGNALING_WORKERS=N` runs N processes of the same program. They hand each other frames over Unix sockets in `SIGNALING_SIBLING_DIR` instead of PostgreSQL rows and NOTIFY. PostgreSQL's row and advisory locks fence one identity's sessions and one room's membership across them, as across any workers.
- With `SIGNALING_PORT_PER_WORKER=true`, worker i listens on `PORT` + i behind a proxy that sends every connection from one aggregate to one worker; the hosted Caddy picks the worker by a hash of the client's IPv4 /24 or IPv6 /48, so the address-key and aggregate limits hold exactly as with one worker. A coarse prefix (IPv4 /16, IPv6 /32), such as a carrier's NAT pool, spreads over the workers, and each coarse-prefix limit is divided by N, rounding up, so its total is approximate. The first worker alone takes everything else, and runs `introduce` and `ledger`. Without it, the workers share `PORT` with `SO_REUSEPORT` and every per-source limit is divided by N, rounding up, so a source's total is the configured limit only approximately.
- A WebSocket is accepted on `/ws` alone, in every worker and mode; an upgrade on any other path is refused with 400, and the Upgrade token is read without regard to case. The operator directory publishes `wss://<SIGNALING_HOST>/ws`, the path the SDK and the site already use.
- Logins verify on one libsodium WebAssembly instance per process instead of a new one each, and at most `MAX_LOGINS_IN_FLIGHT` (four per pooled connection) run at once; up to `MAX_QUEUED_LOGINS` (4,096) wait up to 3 s, and the rest close with 1013 so the SDK backs off. The worker lease renews on its own connection, so a saturated pool no longer fences a busy worker.
- New identities and memberships are counted without a hot row and without a serializable scan of the identity table; the ceiling and the per-minute fleet limits hold exactly as before.
- A relayed frame between two members held by one process, or by two linked processes of one host, needs no database query. Roster snapshots no longer depend on planner statistics. Sockets that close together release their claims in batches.
- Routing rows and introduction seat wake-ups commit with `synchronous_commit` off; identities, memberships, claims, bookings and ledger records commit synchronously.

### Migration

`20261205000000_signaling_scale` adds `IdentityCount` (64 rows, filled from the current `Peer` count, kept by statement triggers on `Peer`) and a `shard` column in the primary key of `CreationWindow`. It runs in one transaction and can run again after an interruption. `deploy.yml` applies it with every worker stopped, as for every migration.

### Deployment

- `group_vars/production/vars.yml`: `signaling_workers: 3` (the signaling host is a CCX23 with 4 dedicated vCPUs and 16 GB; PostgreSQL has its own host), `signaling_port_per_worker: true` (ports 3001 to 3003), `signaling_max_connections: 2000` per worker (6,000 for the host, from 1,700), `signaling_nofile: 65536`.
- `signaling.env.j2` sets `SIGNALING_WORKERS`, `SIGNALING_PORT_PER_WORKER`, `MAX_CONNECTIONS` and `SIGNALING_BIND_HOST=127.0.0.1` (only Caddy, the health checks and the local gateways connect; Hetzner's firewall does not filter the private network). `p2party-signaling.service.j2` adds `RuntimeDirectory=p2party-signaling-<port>` (mode 0700), `SIGNALING_SIBLING_DIR` pointing at it, `LimitNOFILE` and `KillMode=control-group`.
- `Caddyfile.j2`: with a port per worker, `/ws` goes to `lb_policy header` on the client's /24 or /48, mapped from `{client_ip}`, across every worker's port; everything else goes to the first worker. Any other request that asks to upgrade, or is a CONNECT, is answered 426, in both modes. `X-Forwarded-For` and `X-Real-IP` carry `{client_ip}`.
- `deploy.yml` derives every worker's port (`signaling_upstream_ports`), refuses services whose worker ports overlap, renders Caddy with them, and requires every worker port to report the expected build, protocol and its service's `serverId` before obsolete units retire. `initial-setup.yml` renders the same upstreams; `rendezvous.yml` keeps the gateways' ports off every worker port.
- PostgreSQL connections: each worker holds its pool (`connection_limit`, 10), one routing and one lease connection, and the first four more for the ledger: 40 for three workers, within `max_connections` 100 with the gateways' 12.
- New settings: `SIGNALING_WORKERS` (1–64, default 1), `SIGNALING_PORT_PER_WORKER` (default false), `SIGNALING_SIBLING_DIR` (set by the unit; a private temporary directory when unset with more than one worker), `MAX_LOGINS_IN_FLIGHT` (default four per pooled connection) and `MAX_QUEUED_LOGINS` (default 4,096). `relay` is refused with more than one worker, `introduce` with more than one on a shared port.
- Run `deploy.yml` as usual. Every worker of the service reports the first one's `serverId` in `/health`. A worker that starts while others are live waits 2 s before it accepts sockets.

## [0.11.1] — 2026-12-04

When concurrent guests fill the introduction seats, the next sponsored guest can check again within five seconds. Finishing an opening frees its seats immediately. A waiting guest can reuse its admission proof.

## [0.11.0] — 2026-12-04

Signaling protocol 7 requires SDK 0.21.0 for named rooms. Existing Ed25519 accounts retain their keys. New post-quantum account identifiers commit to the suite and full signing key with SHA-512. Compact post-quantum identifiers are retired. The migration clears old signaling rooms and queued frames. Members create a new invitation.

Introduction store protocol 2 starts a new checkpoint chain under each existing store's signing key. The server archives the original public checkpoint bytes and signs a SHA-512 commitment to the last one. Private window records follow the existing retention schedule. Checkout and seat lookup, native worker verification and release artifact pins use SHA-512. The paid role checks for outstanding older checkouts before starting. [Cutover and public evidence](deploy/rendezvous/README.md#store-protocol-2)

The testnet retains the 32-byte identifier in its published ledger through a verified SHA-512 commitment to its canonical genesis. Independent published v1 ledgers supply the same commitment and their authenticated historical identifier. [Existing v1 ledger identities](src/ledger/README.md#existing-v1-ledger-identities)

## [0.10.1] — 2026-12-03

Introduction workers now remove expired sponsored bookings on startup and once a minute. A buyer can still collect an outstanding paid quote. Relay workers also expire database records on a timer, retaining named grants long enough to enforce the account’s hourly allowance. [What the operator records](deploy/rendezvous/README.md#what-this-operator-records)

## [0.10.0] — 2026-12-03

The introduction role now runs the signed stores inside the server and persists them in PostgreSQL. The migration preserves each store's key, signed checkpoints and opaque window bytes. Operators publish their roles in an Ed25519-signed HTTPS directory entry. A private invitation can choose two named operators, each responsible for one store. [Operator settings](README.md#operator-directory)

New sponsored reservations use an occupancy-priced SHA-512 challenge and a measured seat limit. The current website can solve the challenge and recover after a capacity wait. Introduction workers can run without the ledger. An operator that enables a ledger can still offer paid checkout. Hosted TURN has its own activation setting. [Migration and release measurements](deploy/rendezvous/README.md)

## [0.9.0] — 2026-12-02

Named rooms can authenticate Ed25519, ML-DSA-65 or SLH-DSA-SHA2-192s over the same socket challenge. Operators can retire any suite at login. A schema migration preserves routing and membership for tagged signing identities across worker restarts. [Wire format and operator settings](README.md#signing-identities)

## December 2 · Canonical website URLs

Cloudflare redirects index-document aliases and blind-chat directories to their canonical HTTPS URLs. Only the development hostname receives the new noindex header.

## December 1 · Reusable hosted group invitations

Concurrent guests can reserve separate sponsored introductions for one shared group link. The gateways coordinate through PostgreSQL. Only the guest who claimed an opening can mark it finished. A replacement host can find waiting guests after a handoff. [Gateway behavior](deploy/rendezvous/README.md#group-links)

## [0.8.2] — 2026-12-01

A host can wait for a guest to reserve a sponsored introduction. The read-only lookup works across gateway workers and consumes no seats or store bandwidth while the link is idle. The signaling and rendezvous services provide handshake coordination. Coturn serves STUN binding only. [Deployment and privacy](deploy/rendezvous/README.md)

All notable changes to the p2party signaling server are documented here. The
format follows [Keep a Changelog](https://keepachangelog.com/), and this project
adheres to [Semantic Versioning](https://semver.org/).

`protocolVersion` on the wire is versioned separately from this package. Releases 0.2.0 through 0.8.2
speak signaling protocol 5.

## December 1 · Private groups and signaling visibility

The private-group v3 integration fixture exercises automatic guest routing, planned and abrupt coordinator replacement, two-person standby delegation, larger rosters and repeated membership changes against an unmodified signaling v5 worker and fresh PostgreSQL databases. [Reproduction and results](tools/peer-signaling/private-group.md)

A new integration fixture observes a real v5 worker and PostgreSQL while three browsers exchange group messages. It covers a host in a named room, a standalone host, and clients opened from disk. [Measurements and reproduction](tools/peer-signaling/private-group.md)

## December 1 · Volunteer signaling research

Three local browsers used an existing volunteer to carry a fresh authenticated handshake and encrypted WebRTC descriptions. The new direct channel carried messages after the volunteer disconnected. A graph study compares cached spare routes, local tree routing and broadcast. It includes newcomer bootstrap, churn, fallback and candidate payment evidence. The SDK also verified three members' private contact lists through two local stores. [Volunteer forwarding and prior work](docs/peer-signaling-overlay.md) · [Three-member browser study](https://github.com/p2party/p2party-js/blob/c2637ed/docs/e2e/blind-two-store/README.md#three-members-discovering-one-another)

## December 1 · Roll admissions across gateway workers

Caddy distributes the two signed stores’ public routes across a configurable gateway pool. PostgreSQL coordinates first startup, checkout, expiry, traffic allowances and the wake-up when a guest arrives. Each worker passes its readiness check before the next worker rolls. Both store identities retain their original signed histories. [Operation and verification](deploy/rendezvous/README.md)

## December 1 · Blind introductions

The hosted gateway advertises complete signed-window reads and wakes a waiting visitor across workers when the second participant checks in. PostgreSQL commits the activation and notification together. The public terms include the reservation deadline. [Operation and verification](deploy/rendezvous/README.md)

## Hosted introduction timing

The hosted pair starts one shared minute when both browsers check in. Waiting alone uses no store traffic. PostgreSQL gives both gateways the same expiry, including after a reconnect. [Admission and limits](deploy/rendezvous/README.md)

## Local validator timing, 30 November 2026

Signature verification can start while a checkpoint executes. Validators recheck each input and expiry in the actual order. Three matched offered-load trials improved from 468.19 to 521.53 wallet-verified payments/s. The full wallet deadline and the slow burst are included in the results. [Measurements and reproduction](tools/ordering/payment-capacity.md)

Grouped durable admission, shared quorum certificates and the portable WASM inclusion verifier took four local validators to a median 496.51 wallet-verified payments/s in 1,024-payment bursts. Scheduling 1,000 arrivals/s for 2,048 payments yielded a median 463.38/s through the final wallet check. [Capacity study and reproduction](tools/ordering/payment-capacity.md)

The pinned sparse-state implementation uses native OpenSSL SHA-512. A 1,024-claim append took a median 142.75 ms, down from 270.91 ms. Four validators verified 204.44 payments/s at the median in the paired wallet study. [Methods and results](tools/ordering/component-timings.md#hashing-the-sparse-commitment-with-the-native-provider)

## [0.8.1] — 2026-11-30

- Validator 2 now runs native verification against a separate PostgreSQL database. A wallet can submit through either endpoint. The replica confirms only a receipt it has executed locally and resumes from its persisted tip after a restart. Both endpoints share the same ordering authority. [RPC behavior](src/ledger/README.md#the-testnets-two-rpc-endpoints)
- The testnet’s RPC and replica reader use the precomputed transfer-length table shared with the native clients. Signaling protocol 5, chain rules and transfer wire formats stay compatible.
- Serve two signed rendezvous stores alongside the testnet RPC on validator subdomains. A sponsored or explicitly capped one-unit reservation covers two participants. The gateway checks the confirmed ledger output and enforces time and traffic limits across workers. [Operator guide](deploy/rendezvous/README.md)

- Ordering validators index execution certificates by height when they open a journal. With 4,096 stored checkpoints, reading and decoding the latest certificate took a median 0.017 ms per call, down from 14.083 ms. [Method and raw timing records](tools/ordering/component-timings.md#looking-up-the-latest-execution-certificate)

- The local stake committee retains its latest completed libdemos sparse tree and verifies current wallet proofs directly against the full checkpoint root. Four validators reached 185.23 wallet-verified payments/s in 256-payment bursts, with 1.007 s p95 receipts. Retrieving and verifying one unit in a 1,024-recipient payout took a median 6.36 ms, down from 891.80 ms. Historical checkpoints still use their immutable claims. [Paired studies and native source](tools/ordering/component-timings.md)
- The opt-in benchmark measures admission, signatures, SQLite commits, availability, DAG ordering, state execution, RPC delivery and wallet verification in separate processes. It also reports setup separately and records per-stage counts and tails. [Profiling commands](tools/ordering/component-timings.md#run-the-measurements)

## [0.8.0] — 2026-11-30

- The testnet publishes its effective signing suites at `demos_getSuitePolicy`. A genesis-bound, checksum-pinned schedule can retire receiving before spending. PostgreSQL enforces cutoffs for every input and output across writers. Earlier receipts keep their historical interpretation. Both current suites remain available. [Operator policy](src/ledger/README.md#signature-suite-retirement)
- The native ethers and viem adapter exports the suite registry and reads the policy. [Client](clients/evm/README.md)

## [0.7.1] — 2026-11-30

- The local ordering committee reuses the pinned native verifier through Node-API, indexes receipt proofs and announces availability certificates to peers. In six alternating pairs of runs, wallet-verified throughput rose from 30.83 to 65.25 payments/s and p95 receipt latency fell from 2.41 to 0.95 s. [Method and raw trials](tools/ordering/native-throughput.md)

The hosted signaling and testnet service uses the existing native verifier executable and the same receipt format. This release shares the decoder for its replies with the optional native binding. The stake committee and its measurements run separately.

## [0.7.0] — 2026-11-30

- Funded networks can pin a 128 KiB payout envelope in genesis. Ledger client 0.5.0-testnet.1 exposes suite-specific capacity and signs longer lists with recoverable change. A 4,096-recipient test settled in three payments and reproduced every credit on a second PostgreSQL database.
- The opt-in stake experiment binds full signed bytes into DAG availability votes, reserves every queued recipient, applies payouts atomically, and serves indexed recipient proofs at a quorum-selected checkpoint. The benchmark reports both independently signed payments and recipient credits, including one validator offline. [Results, limits and reproduction](tools/ordering/payout-scale.md)

## [0.6.0] — 2026-11-30

Add an opt-in atomic payout for separately funded ledgers and release the ethers/viem client 0.4.0-testnet.1. A signer authorizes up to 1,024 ordinary credits, their amounts and their order. The PostgreSQL validator writes the receipt and all outputs together. A replica verifies the signature and reconstructs the credits from the signed bytes. The public testnet continues to serve its 128 indivisible units under its height-4 rules. [Protocol, timing data and tests](tools/ledger-width.md#one-signed-payout-on-a-funded-network)

- Verify payouts and consolidation for 1,024 and 4,096 recipient keys with the native v2 worker. Publish raw byte and signature-check measurements for designing atomic bulk payments. [Study and reproduction](tools/ledger-width.md)

- Exercise recipient-bound offline payments on the local stake-backed network. A single-use invoice records certified funding once and can be spent by the shop after reconnection. The four-process benchmark records time through wallet receipt verification. [Offline experiment](tools/ordering/offline-payments.md) · [Timings and reproduction](tools/ordering/payment-bursts.md)

## [0.5.0] — 2026-11-30

The public testnet accepts an ordinary signed payment from any unspent unit from height 4. Existing wallet backups, old public receive requests, genesis and history carry forward. The ledger client 0.3.0-testnet.1 and the operator grant command use a single payment. Tests cover both commitment derivations, live HTTP clients, lost replies and older self-claims. [Protocol rules, prior art and reproduction](src/ledger/v2/TESTNET1.md)

The website redirect preflight accepts Terraform’s canonical string and boolean representations of the two activation flags. Production HTTP and www requests redirect to the HTTPS apex with paths and queries preserved.

## [0.4.0] — 2026-11-30

The signaling host and public validator deployed 0.4.0 on 30 November. The public RPC returned the original chain ID, genesis and byte-identical signed receipts at heights 1–3. The head was 3 and the validator advertised the published height-4 rules digest. A holder can now create the first format-2 receipt by signing an ownership upgrade. [Testnet explorer](https://p2party.com/explorer/testnet/) · [Upgrade and wallet instructions](https://p2party.com/protocol/#testnet-1-upgrade-at-height-4)

The operator grant command now takes the wallet’s version-2 public payment request. It upgrades the chosen genesis unit to the operator’s own commitment, then pays the recipient. If either reply is lost, the command finds the original receipt. A local test verified both signatures and a retry after the recipient had spent the unit. The 0.2.0-testnet.2 client download updates the installation and signing examples. [Operator grants](deploy/testnet/README.md#operator-grants) · [Client examples](clients/evm/README.md)

A code-only rollout can verify the existing PostgreSQL TLS chain and the application’s migration history from each signaling host. Database provisioning remains available for certificate renewal or pending Prisma migrations. [Deployment options](deploy/README.md#database-trust)

Testnet 1 activates owner-signed upgrades and native payments at height 4. The original genesis, all three earlier receipts and 128 whole units carry forward. Both the writer and replaying replicas enforce the same boundary. A persisted PostgreSQL rule also prevents a previous writer from extending the legacy chain after activation. [Network rules and RPC](src/ledger/v2/TESTNET1.md)

The ethers and viem adapter now signs and identifies both record types. It uses native cryptography and sends the original binary directly to the verifier. On an M2 Max with Bun 1.4.5, serializing the two signature suites into worker frames took 1.33 and 1.65 microseconds. [Benchmark and method](src/ledger/v2/TESTNET1.md#codec-measurements)

Added a local v2 move checker. Its read-only worker pool checks two independent pins, reuses processes, limits concurrent checks and retries a failed process once. Its command reports acceptance, protocol rejection and local failure separately. All 259 native reference cases agreed, including the identifiers of accepted outputs. Public Testnet 1 continues to use the deployed verifier. [Operator instructions](src/ledger/v2/README.md)

The website redirect rules now cover the about, changelog, developers, security, self-hosting and token pages. When enabled, a link such as `/security?lang=en` retains its query through the redirect to the HTTPS directory. On November 29 the deployment token still received HTTP 403 when reading this Cloudflare phase. The rules have passed the Terraform tests and await activation. [Deployment procedure](deploy/README.md#frontend-https-and-tls)

## [0.3.0] — 2026-11-29

Signaling protocol 5 is unchanged, and SDK 0.15 clients keep working within the
limits below. [Admission and database security](README.md#admission-and-database-security)

Deployments now derive the database TLS address and access subnet from the operational inventory. The first production attempt renewed the certificate for an example address and temporarily interrupted ledger reads. The previously deployed ledger recovered at its original height after the correct certificate and access rule were restored. Two read-only preflight checks verify the host address and client subnet before any certificate or rule can change. [Deployment settings](deploy/README.md)

The corrected release went live on November 29 after a fresh database backup was verified. The public RPC returned the original Testnet 1 genesis and the same three receipts recorded by the wallet. Two isolated browsers then exercised 25 room checks on 0.3.0, including text and file delivery in both directions and recovery after a reload. [Public release and field note](https://p2party.com/blog/recovering-transfers-and-verifying-ledger-moves/)

### Security

- Count inbound frames in the memory budget. A socket may queue 768 KiB of inbound frames (one frame at the protocol's maximum beside 64 at a candidate's), down from 2 MiB, and all of a worker's sockets together `MAX_QUEUED_INBOUND_BYTES` (128 MiB): past that total every socket holding more than the fair share (the total divided by the sockets with frames queued) stops being read until the total is back to half, and one still over its share when its 10-second grace ends closes with 1013. A socket at or below its share is never stopped or closed by it. The default socket table, 1700, now fits 3 GiB with every socket at its bound in both directions.
- Bound what a client that stops reading can make the server hold. Each socket may have at most `MAX_SOCKET_BACKLOG_BYTES` (1 MiB) of unsent frames; a frame that would pass it closes the socket with 1013. Bytes a socket may still hold are counted until Bun frees them, on every path: a socket closed with them keeps its seat and its source's counts and cannot be evicted meanwhile, and an evicted one stays counted in a lingering share or is terminated, so at most `MAX_CONNECTIONS` plus that share may hold bytes. Stopping the server releases every lease and lingering share at once and leaves no timer behind. Membership snapshots are limited per identity, 16 at once and then one every 2 seconds.
- Keep a few sources from holding the socket table. An IPv4 /24 or IPv6 /48 holds at most 5% of it per origin pool and makes at most 600 upgrade attempts a minute; an IPv4 /16 or IPv6 /32 at most 15% and 3000. When the table is full, a newcomer evicts the least valuable socket with 1013: unauthenticated sockets first, then sockets in no room, then sockets alone in their rooms. A socket that shares a room with another online member is never evicted for a newcomer. A full accounting table is never by itself a reason to refuse, and no decision is left uncharged: an address it cannot take is counted on its aggregate, an aggregate on its coarse prefix, a coarse prefix on its pool's overflow bucket, and nothing is evicted to make room. An attempt is charged at every level or at none, so a refused attempt spends no one else's budget: one address spends at most its own limit of its /24's and /16's on average and twice it in the worst single window (windows are per bucket), and using up a /16's or /32's budget takes at least 50 addresses in 5 aggregates for attempts on average, 25 in 3 in the worst window, and 8 in 3 for sockets; each number halves for a client outside a browser, which can use both origin pools. Before proof a socket may send 4 frames in all, its own allowance, charged to no shared budget. The default table is 1700 sockets, which fit 3 GiB with every socket at its bound in both directions (32 KiB measured idle, 1 MiB unsent, 768 KiB queued inbound).
- Charge new identities and memberships to refilling buckets per address, per /24 or /48, per /16 or /32 and per identity age, below a fleet-wide backstop counted in PostgreSQL that only 20 coarse prefixes at full rate reach. No set of sources can spend a service-wide creation budget.
- A full identity table makes room: a new identity at `MAX_PERSISTENT_IDENTITIES` replaces the least recently active identity that is offline, has passed the configured retention period (90 days by default) since creation, authentication and disconnect, belongs to no room and has no frame queued for it; one connected on any worker is never removed. When none qualifies the newcomer is refused with 1013, as before. A replaced identity registers again at its next login.
- Protect a room member for the configured offline retention period (`MEMBERSHIP_TTL_DAYS`, default 90). Workers coordinate expiry and queue each departure once. Expired signaling frames no longer reserve an identity at capacity.
- Read ledger RPC bodies before they take a dispatch slot, within 2 seconds, and limit bodies per source, per /24 or /48, per /16 or /32 and in total (2048, 136 MiB at most). Limit dispatch slots per source, /24 or /48 and /16 or /32 as well as in total (2, 4, 6 and 8). One request's dispatch, a batch included, has 4 seconds. Configuration reads such as `eth_chainId` and `/rpc/health`, which answers from a cached head, take no slot. Hand freed slots to waiting requests by the slots each holds and then by how long ago its prefix, aggregate and source were last served, remembered in memory for up to 1024 keys a level and 10 minutes. With F other /16s or /32s asking as often as they can and calls of t, the F + 1 prefixes take turns at the 8 slots, each once every (F + 1) × t / 8. For a source in a /16 or /32 that none of them shares, that gives, measured in virtual time ([Ledger RPC limits](README.md#ledger-rpc-limits)):
  - With calls of a few milliseconds, after a new flood's first round, a source that waits `Retry-After` (1 second) between reads is never refused and is served within two calls (2 × t), as long as its turn comes sooner than `Retry-After`: for up to 1024 flooding prefixes at calls up to 7.8 ms (1025 × 7.8 ms / 8 = 999.4 ms). Tested against 400 flooding prefixes at 5 ms calls and 1024 at 1, 5 and 7.8 ms.
  - In a new flood's first round, F × t / 8, its prefixes have no marks yet and rank by arrival: a read arriving then can be refused once, and is served on its retry when the round is shorter than `Retry-After`. Tested against 400 prefixes at 5 ms calls, a round of 250 ms.
  - When every call runs to the 4-second deadline, a read waits for its turn, answering 429 with `Retry-After: 1` until then. Against 40 flooding prefixes, each read was served within ⌈41 × 4 s / 8 ÷ 1 s⌉ = 21 tries.
  - A source that shares a level with flooding neighbours shares its turn there: its /24's or /48's with that aggregate's other sources, its /16's or /32's with that prefix's other aggregates. A source elsewhere is not slowed.
- Limit `peers` requests per identity and introductions per member and room, and skip the lookup for members the room read shows offline.
- Forward relayed descriptions and candidates as their validated fields only.
- Report unauthenticated closes and refused frames as counts once a minute instead of one line each.
- Add `SIGNALING_TRUSTED_ORIGINS`, whose upgrades draw on budgets of their own, and `SIGNALING_ALLOWED_ORIGINS`, which refuses other origins with 403. [Origins](README.md#origins)

### Breaking

- Four migrations add worker leases, shared creation windows, durable signal ordering and the last socket generation on each peer. Stop all older workers before migrating. The first sweep retires expired claims and announces their departures. [Migration files](prisma/migrations)
- Liveness is a lease in PostgreSQL. Each worker renews its `Worker` row every `WORKER_HEARTBEAT_MS` (10 s), stamped with the database's clock, and is expired `WORKER_LEASE_MS` (30 s) after its last renewal. A worker whose last successful renewal it requested more than `WORKER_SELF_FENCE_MS` (20 s) ago closes its sockets with 1012, refuses upgrades with 503 and serves again only after a renewal, as a fresh worker. After every renewal each worker sweeps the expired ones: their claims are cleared, and each departure is queued for the members on live workers, in one statement, exactly once. `pg_stat_activity` is no longer consulted, and a worker's start no longer clears anyone's claims. [Worker liveness](README.md#worker-liveness)
- `NEW_IDENTITIES_PER_MINUTE` and `NEW_MEMBERSHIPS_PER_MINUTE` are counted across the fleet in PostgreSQL, per UTC minute, in the transaction that creates the identity or membership; the per-process backstops are gone. Every other admission limit is per worker, as the README's limits table now says for each; the proxy must route by a hash of the source address for the per-source limits to hold as stated. [Several workers](README.md#several-workers)
- `connection_limit` in `DATABASE_URL` sets the size of the Prisma pool (1 to 256, default 10).
- A room join or leave from a socket whose claim another session took closes it with 1008 and the replaced-session reason; one whose claim was cleared closes with 1012. Claim reconciliation closes a current socket whose claim was cleared with 1012.
- SIGTERM drains: the worker stops accepting, closes its sockets with 1012 over half a second, retires its claims with their departures and its lease, and exits within 5 seconds. [Shutdown](README.md#shutdown)
- The per-source shares of 5% and 10% of `NEW_IDENTITIES_PER_MINUTE` and `NEW_MEMBERSHIPS_PER_MINUTE` (defaults 1200 and 6000) are gone; use `NEW_IDENTITIES_PER_SOURCE_PER_MINUTE`, `NEW_IDENTITIES_PER_AGGREGATE_PER_MINUTE`, `NEW_MEMBERSHIPS_PER_SOURCE_PER_MINUTE`, `NEW_MEMBERSHIPS_PER_AGGREGATE_PER_MINUTE`, `NEW_MEMBERSHIPS_PER_NEW_IDENTITY` and `MEMBERSHIP_ALLOWANCE_PER_HOUR_OF_AGE`.
- Aggregates now include IPv4 /24s, for sockets, upgrade attempts, creation and departure budgets, and a coarse level (IPv4 /16, IPv6 /32) is charged for all of them as well.
- A refused upgrade attempt no longer counts against its source's limits; only admitted attempts do.
- Frames before proof are limited to 4 per socket in all (`UNPROVED_FRAMES_PER_SOCKET`), no longer by `MESSAGES_PER_IDENTITY_PER_MINUTE`, which now applies to proved identities only.
- An upgrade refused because nothing in a full table is evictable answers HTTP 503 with `Retry-After: 30`; a source past its own limits still answers 429.
- A first login refused by a creation budget or the identity ceiling closes with 1013 instead of a bare close. At the ceiling, a new identity is refused when no identity is offline past the ten-minute grace, in no room and with nothing queued.
- A `description` with any key besides `type` and `sdp`, or a `candidate` with any key besides `candidate`, `sdpMid`, `sdpMLineIndex` and `usernameFragment`, closes the sender with 1003.
- New defaults: `MAX_CONNECTIONS` 1700, `MAX_TRACKED_ADDRESSES` 100000. New variables: `MAX_SHARE_PERCENT_PER_AGGREGATE`, `MAX_SHARE_PERCENT_PER_COARSE_PREFIX`, `CONNECTION_ATTEMPTS_PER_COARSE_PREFIX_PER_MINUTE`, `NEW_IDENTITIES_PER_COARSE_PREFIX_PER_MINUTE`, `NEW_MEMBERSHIPS_PER_COARSE_PREFIX_PER_MINUTE`, `MAX_TRACKED_COARSE_PREFIXES`, `UNPROVED_FRAMES_PER_SOCKET`, `MAX_UNAUTHENTICATED_SHARE_PERCENT`, `MAX_LINGERING_SHARE_PERCENT`, `CONNECTION_ATTEMPTS_PER_AGGREGATE_PER_MINUTE`, `MAX_SOCKET_BACKLOG_BYTES`, `ROSTER_SNAPSHOT_INTERVAL_MS`, `ROSTER_SNAPSHOT_BURST`, `PEERS_REQUESTS_PER_IDENTITY_PER_MINUTE`, `INTRODUCTIONS_PER_TARGET_PER_MINUTE`, `INTRODUCTION_BURST`, `SIGNALING_TRUSTED_ORIGINS` and `SIGNALING_ALLOWED_ORIGINS`.
- A ledger RPC request that finds no dispatch slot waits up to 4.5 seconds for one instead of answering 429 at once, and one whose dispatch runs past 4 seconds answers 503 with `Retry-After: 1`.
- The ledger RPC body deadline is 2 seconds instead of 5. The RPC handler takes the requester's admission key, its aggregate and its coarse prefix as its second to fourth arguments. The unused process-wide `publish` and its `global` topic are removed.

### Fixed

- Several workers on one database are supported. A cross-worker frame and its wake-up are one statement on the pool, so a hung LISTEN connection delays nothing; the LISTEN connection reconnects with jittered backoff and keep-alive, and the safety poll delivers meanwhile. A frame is not queued for a worker whose lease has expired.
- Concurrent logins retry serialization failures, in every shape Prisma reports them, with jittered backoff for as long as the authentication window allows; a failed identity commit is logged as a count once a minute.
- Queued frames are delivered in the order they were queued, by a sequence, not by a millisecond timestamp. Roster snapshots name a member's socket generation when its claim names any live worker. Relays deliver where the target's database claim says its socket is, never to a socket replaced by a session on another worker.
- Periodic deletes over shared tables run under a transaction-level advisory lock per task, so workers do not repeat each other's.

### Added

- Accept native transfers through a running local stake committee. Peers keep pending submissions through restart, relay them to one another and return a receipt with a weighted execution certificate and SHA-512 inclusion proof. A recipient can verify the payment after its output has been spent again. [Run the payment and recovery checks](tools/ordering/peer-network.md)

- Exercise four local stake-backed validators over loopback and verify wallet checkpoint reads with one-use challenges. [Network test and recovery results](tools/ordering/peer-network.md)

- Add a local stake-backed epoch. Native whole-unit bonds determine quorum weight and leader turns. The fixture verifies spend locks, a delayed closing certificate, restart protection and owner-signed withdrawal candidates. [Implementation and tests](tools/ordering/stake-epoch.md)

- Add a local fixed-committee ordering experiment for native transfers. Validators sign post-quantum data-availability votes, order certified batches with Bullshark anchors and issue separate execution certificates that bind the receipt and state roots. [Protocol and local checks](tools/ordering/README.md)

## [0.2.4] — 2026-11-27

- Verify signaling-v5 login signatures with `@ondemos/core` 0.2.11. The frozen Bun lockfile pins the Linux-built release archive by SHA-512. [Binding release](https://github.com/p2party/libdemos-ts/releases/tag/v0.2.11)

## [0.2.3]

- Use the Linux native verifier that reports a cryptographic provider failure as an unavailable verifier. Invalid spending evidence still returns a rejected transfer. [Native release checks](https://github.com/p2party/libdemos/actions/runs/46044375561)

- Add the read-only `demos_getGenesisHash` method. Clients can compare the validator’s canonical genesis fingerprint against their pinned value before replaying receipts. [RPC reference](src/ledger/README.md)

## [0.2.2] — 2026-11-27

- Expire offline signaling identities and their room memberships after 90 days without an authenticated login. Operators can set `MEMBERSHIP_TTL_DAYS`. The cleanup runs on startup and every minute and preserves online identities.
- When the identity table fills, admit a newcomer by reclaiming the oldest eligible offline identities. A live claim and a ten-minute reconnect window protect existing sessions. Admission and pruning run in one serializable transaction.
- Add the PostgreSQL index used to find identities by last authentication. Protocol 5 and the public testnet RPC remain compatible. [Signaling limits](README.md#protocol-v5-authentication)

## [0.2.1] — 2026-11-27

- Activated the public validator. The first grant and two native transfers appear at heights 1–3. Ethers and viem moved the same unit with different signature suites and recovered the original receipts on retry. [Public verification instructions](https://github.com/p2party/p2party-js/blob/master/docs/testnet-1.md)

- Add P2Party Testnet 1, an opt-in validating node for 128 valueless genesis units. The native verifier checks ML-DSA-65 and SLH-DSA-SHA2-192s transfers. PostgreSQL commits each spend and receipt together. A sender who loses the response can resubmit exactly the same signed bytes and recover the receipt. [Public testnet and grants guide](https://github.com/p2party/p2party-js/blob/master/docs/testnet-1.md) · [Native RPC](src/ledger/README.md)
- Expose chain ID, ledger height and indexed balances to ethers and viem HTTP providers. Native transfers require the full owner commitment and a post-quantum signature. [Public wallet package](https://p2party.com/downloads/testnet-1/p2party-ledger-client-0.1.0-testnet.0.tgz) · [Client source archive](https://p2party.com/downloads/testnet-1/ledger-client-source.tar.gz)
- Stage the checksum-pinned native helper and public genesis, run both signature suites under the worker identity, then verify database permissions or existing genesis before cutover. When explicitly enabled, `/rpc/health` identifies the chain and stored height. Operators choose allowed browser origins. [Release procedure](deploy/README.md#public-testnet-release) · [Roadmap](ROADMAP.md)

## [0.2.0]

- Production verified protocol 5 for direct and TURN-relayed two-browser transfers on November 27, 2026. The fleet reached Ubuntu 24.04.5, Caddy 2.11.9, coturn 4.19.2 and PostgreSQL 19.0. The database upgrade preserved signed identity state, application grants and verified TLS. [Database upgrade record](deploy/postgresql-upgrade.md) · [Host maintenance](deploy/ansible/fleet-maintenance.md)

- Upgrade the Cloudflare Terraform provider to 5.29.0 and pin the PostgreSQL Ansible collection to 5.1.3. Existing Cloudflare state and TLS rollback inputs are covered in the deployment guide.

- Validate staged configuration before stopping workers, bound migration and database waits, and verify each running executable against the release build.

- Breaking signaling upgrade. Deploy the server before SDK 0.15.0.
  Check each worker and public `/health` for version `0.2.0` and protocol 5.
- Clients send the identity key in their first WebSocket frame, sign the
  host-bound login challenge, and send the room locator with joins and leaves.
  Set `SIGNALING_HOST` to the authority in the public WebSocket URL.
  Prior signaling clients receive close code 1003.

## [0.1.4] — 2026-09-09

Security and publication preparation; the wire protocol remains v4.

- Defer persistent identity creation until the fresh Ed25519 proof succeeds.
  Preserve existing IDs and derive stable provisional IDs for new keys; enforce
  the durable identity ceiling transactionally before routing activation.
- Bound connection, proved-identity, message and room admission, with a proof
  deadline and constant-bounded address-table cleanup. Unproved users cannot
  reserve another identity's quota. Prune only stale empty rooms, preserving
  verified identity IDs and offline membership.
- Verify encrypted PostgreSQL connections and reject invalid TLS modes. Provision
  a private-address SAN certificate and CA trust over SSH, require private-network
  TLS before legacy HBA rules, and remove conflicting connection-string controls.
- Set a finite, operator-overridable TURN aggregate bandwidth budget; document
  its allocation-reservation tradeoff and distinguish it from Sybil prevention.
- Remove identifying request URIs/headers from Caddy logs and suppress sensitive
  migration output. Replace class-validator's two format helpers with local
  validated equivalents; update vulnerable Prisma CLI dependencies with reviewed
  compatibility coverage. Deployed migration tooling now uses that same frozen
  manifest and lockfile, including security overrides.
- Correct contributor and security documentation to PostgreSQL and protocol v4;
  document admission defaults, operator trust configuration and remaining limits.

## [0.1.3] — 2026-09-08

Coordinated with `p2party-js` 0.14.9 for membership-driven mesh repair. Protocol
version remains 4; existing clients retain the acceptance-delta flow.

### Added

- Optional UUIDv4 `rosterRequestId` on `peers` requests. The server responds
  directly with `rosterKind: "snapshot"`, the matching request ID and room UUID,
  and complete membership excluding the requester, including offline members.
  A snapshot represents one database read, not a globally ordered revision or
  evidence that a listed peer accepted a connection. It is sent before awaiting
  introduction routing.
- Optional `targetPeerIds` and `excludedPeerIds`, each bounded to 64 UUIDs.
  They select introductions only and never filter snapshot membership.
  Exclusions win; an empty target list requests no introductions, and an
  omitted target list retains the earlier all-other-members behavior. This
  lets SDK 0.14.9 repair missing edges while suppressing automatic retries
  after terminal PIN or policy failures.
- Explicit `rosterKind: "delta"` on one-peer acceptance responses. Requests
  without `rosterRequestId` receive no snapshot, preserving older SDK behavior.

### Fixed

- Snapshot and introduction work is fenced by the exact current verified
  requester socket after database awaits and before each introduction. A
  displaced socket cannot publish delayed membership or continue requesting
  peer connections; a requester absent from the room lookup receives no
  snapshot.
- The README now distinguishes opt-in snapshots from acceptance deltas,
  documents offline membership and targeted repair, and states that SDK 0.14.9
  needs server 0.1.3 for these mesh-repair features. The historical 0.1.2 behavior
  remains documented below.

## [0.1.2] — 2026-09-08

### Added

- Peer introductions carry an optional socket generation derived from the
  successfully consumed challenge. A replacement tab retains its stable peer
  identity but receives a fresh generation, allowing SDK 0.14.8 to replace a
  transport bound to the predecessor. Unverified sockets omit the field.
  Protocol version remains 4; SDK 0.14.7 ignores the optional fields.

### Fixed

- Introductions no longer disappear while a verified socket awaits its pong.
  The current socket ownership checks and heartbeat timeout still fence and
  evict stale sockets.
- A departing introduction target or a database failure no longer closes the
  innocent requester or acceptor. Recoverable server faults are logged and
  affect the current request; identity refusals and predecessor eviction use
  close code 1008, while malformed protocol-v4 messages use 1003.
- Documentation. The README described the server `peers` frame as "the room's
  current peer list". It is not a list: `handlePeerAcceptsConnection` emits one
  accepted peer per frame, and the SDK merges those as additive deltas
  (`p2party-js/src/handlers/peerRosterDelta.ts`), so a client that treated one
  as a roster would drop every other member. The README now documents the real
  exchange — challenge, room, introductions, then description/candidate routing
  — and states that the server never signals a departure: the close handler
  releases the routing claim and logs, membership rows survive the disconnect,
  and clients learn a peer is gone from their own transport state.
- Documentation. Added the heartbeat (10 s ping, 5 s pong timeout, socket closed
  on a miss) and Bun's 60 s idle timeout and 1 MiB payload cap; the TURN
  credential lifetime (one hour), its HMAC-SHA1 construction, and that no
  credential is issued without a relay endpoint; which `p2party-js` versions
  this wire serves; what the database actually retains, including that the
  `Challenge` model is never written; and what `deploy/` provisions. Three
  source line references in the README had gone stale and are corrected.
- Documentation. `deploy/ansible/templates/signaling.env.j2` claimed the process
  refuses to start without `COTURN_SECRET`. `assertSecureTurnSecret` rejects a
  secret shorter than 32 bytes but accepts its absence: unset, the server starts
  and issues no TURN credentials, leaving clients STUN-only. Comment only; no
  rendered value changes.

## [0.1.1] — 2026-07-28

Signaling correctness under socket replacement, cross-instance routing, and a
deploy that can prove what it shipped. Coordinated with `p2party-js` 0.14.4:
the room wire is exact-shape and breaking, with no fallback for older clients.

### Added

- Protocol-v4 room correlation. Every `room` request carries a mandatory UUIDv4
  `roomRequestId` that the `roomId` response echoes with the exact `roomUrl`, so
  a delayed response cannot configure the wrong room.
- `leaveRoom`/`roomLeft`: an exact-shape, capability-bound, idempotent room
  leave with its own UUIDv4 correlation id. It works before a server room UUID
  exists, and leaving a room that is absent returns the same acknowledgement, so
  it is retry-safe and exposes no room-existence bit.
- TURN credentials that are usable. The server previously derived a coturn REST
  HMAC on every successful challenge, sent it with no relay URL, on a frame the
  client did not read it from. Credentials now carry their endpoints from
  `COTURN_URLS`, ride the `roomId` response, and are withheld entirely when no
  endpoint is configured rather than handed out as a bare HMAC. Non-`turn:`/
  `turns:` values are dropped instead of being forwarded to a browser's ICE
  stack.
- Cross-instance signal routing. Each process claims a `SERVER_ID`, records it
  on the `Peer` row it holds a socket for, and delivers to peers it does not
  hold by writing a `PendingSignal` row and issuing `NOTIFY` on the owner's
  channel, with a 5 s safety poll for a lost notification. All five delivery
  sites route: `description`, `candidate`, `peerConnection`, peer acceptance,
  and `peers`.
- A bounded per-socket signaling FIFO: at most 64 queued frames and 2 MiB of
  their serialized bytes, closing with code `1013` on overflow. Bun accepts
  async WebSocket message handlers but does not promise per-socket await
  ordering, so the queue owns ordering explicitly. Only an exact `pong` from the
  proved current socket owner bypasses it.
- A same-process room-mutation queue keyed by stable peer identity, so an old
  in-flight join cannot race its successor across socket replacement.
- `GET /health`, returning `status`, the wire `protocolVersion`, the `version`
  read from `package.json` at compile time, and a per-process `serverId` — and
  no peer counts, room counts, or identities. Every other path still answers
  `426 Upgrade required`, which is why verifying a rollout previously required a
  valid Ed25519 key.
- The deployment tree itself: `deploy/terraform` (four Hetzner hosts on a
  private subnet, Cloudflare DNS) and `deploy/ansible` (Postgres, coturn,
  WireGuard, Caddy, systemd units, migrations, health verification).

### Changed

- The datastore moves from SQLite to PostgreSQL. The Prisma provider had been
  `sqlite` since 2024 while the stack ran a Postgres host and the environment
  template wrote a `postgresql://` URL Prisma would have rejected at query time.
  Native `@db.Uuid`/`@db.VarChar` types, an explicit `PeerRooms` relation,
  `onDelete: Cascade` on `Challenge`, and the `Peer.serverId` and
  `PendingSignal` routing columns come with it; two Postgres migrations replace
  the four SQLite ones.
- Prisma 6 → 7, with queries going through the `@prisma/adapter-pg` driver
  adapter instead of the native query engine, and the client generated as ESM
  into `src/generated`. Both are what make `bun build --compile` produce a
  working single-file binary.
- One TLS decision for Postgres, in `src/db/ssl.ts`, used by both the Prisma
  adapter and the `LISTEN` client. `sslmode`, `sslrootcert`, `sslcert` and
  `sslkey` are stripped from the URL, because `pg-connection-string` parses them
  inside the `Client` constructor and its result overrides an explicit `ssl`
  option. `sslrootcert` verifies against that CA; otherwise the link is
  encrypted but unverified — a bounded, documented compromise that stops passive
  capture on the private network and not an active in-path attacker.
- Production runs one signaling worker (`signaling_ports: [3001]`). Multiple
  workers remain an explicit operator opt-in: same-identity fencing and
  membership ordering are process-local, and distributed fences do not exist
  yet.
- The deploy narrows Caddy's upstream list before restarting, verifies version,
  protocol and distinct per-process `serverId`s on every instance directly,
  retires obsolete units, and only then verifies the public route.
  `tests/deploy.contract.test.ts` pins that ordering.
- Compiled binaries are emitted into `deploy/ansible/builds/` rather than the
  repository root, beside the playbook that ships them.
- coturn no longer sets `external-ip`. The host owns its public addresses
  directly rather than through NAT, and `external-ip` is single-valued, so
  emitting a bare IPv4 and a bare IPv6 directive misadvertised one family.

### Fixed

- Authentication is per socket. Every connection receives a fresh in-memory
  nonce; historical challenge rows are never read or accepted as reconnect
  credentials. A second socket for the same identity synchronously deauthorizes
  and closes its predecessor, and every later frame must come from the exact
  socket the process registry holds. Source and target ownership is rechecked
  after each awaited database or routing boundary.
- A compiled binary could not load Prisma and crash-looped from the first
  deploy with `Cannot find module '@prisma/client' from '/$bunfs/root/…'`, then
  with a query engine built for the wrong platform.
- An unreachable database hung startup forever. `initPubSub` is awaited before
  the listener binds, and `node-postgres` defaults `connectionTimeoutMillis` to
  0, so a firewall that DROPs left the process silent with no port and no log.
  Connect and query timeouts are 10 s and the failure names the host.
- Every signaling instance bound port 3001. A `PORT` added to the shared
  environment file was read after the per-instance `Environment=` line in the
  systemd unit, so the shared value won; `PORT` is now absent from that file.
- `deploy.yml` did not ship the environment file it requires, `bunx` was not on
  the migration task's `PATH`, the Prisma CLI fetched on the host was unpinned,
  `initial-setup.yml` started services whose binary it had never shipped, and
  the local build tasks prompted for sudo.
- Concurrent first joins to the same room raced on the unique constraint; room
  creation is a single atomic upsert.
- A cross-instance routing lookup opened a real database connection in unit
  tests; the no-listener guard now runs before the query.
- Security: PostgreSQL was reachable from the internet — its Hetzner firewall
  was gated behind a variable that defaulted to false, with
  `listen_addresses = '*'`. The firewall is enabled and `listen_addresses` is
  narrowed to localhost and the private IP. Separately, coturn's cloud-init
  enabled the service before Ansible configured it, so a freshly provisioned
  host was an open relay from first boot; it now starts from a fail-closed
  placeholder configuration, and coturn gains quotas and bandwidth ceilings.
  WireGuard SSH is scoped to an explicit admin CIDR that rejects `0.0.0.0/0`,
  and egress is an allowlist.

### Removed

- `handleMessageSend.ts`, an unwired 49-line relay that would have forwarded
  message bodies through the signaling server. It had no callers, and its
  presence contradicted the one thing this server does not do.
- Leftover RSA/PEM helpers from the pre-Ed25519 authentication path.

Releases before 0.1.1 predate this changelog; see `git log`.
