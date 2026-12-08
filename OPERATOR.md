# Operator reference

A browser can reserve a sponsored two-person blind introduction. Operators can run the introduction role with PostgreSQL independently of the testnet ledger. Operators who also enable testnet payments can earn a test P2PARTY for an introduction. The hosted operator serves wallet RPC at both ledger origins. The ordering validator records transfers, and a replica replays them with the native verifier in its own PostgreSQL database before confirming a forwarded payment. The host can wait for a guest before their shared minute starts. The introduction role keeps each store’s signing key on its host and its signed chain in PostgreSQL. The operator, machine and voting weight are shared. [Operator deployment and limits](deploy/rendezvous/README.md) · [Blind chat](https://p2party.com/blind-chat/)

A private group can use the same blind introduction for each new member or returning device. The client sends its signed group invitation and reply over the temporary encrypted connection. No named signaling registration is required. The hosted gateway can associate the two participants in each booking and see their connection times. [Room configurations and privacy](https://p2party.com/protocol/#private-groups)

During a blind introduction the gateway holds a waiting browser’s HTTP request for up to five seconds. A PostgreSQL notification from either gateway wakes it when its peer arrives. Each subsequent compact scan fetches the complete signed window in a single request to each store. [Gateway, accounting and reproduction](deploy/rendezvous/README.md)

Four stake-weighted validators on one M2 Max verified **521.53 independently signed payments/s** with 2,048 payments offered at 1,000/s. The preceding revision reached 468.19/s in the matched runs. The public testnet has one operator. [Timing records, work remaining and reproducible commands](tools/ordering/payment-capacity.md)

For a payment to 1,024 recipients, retrieving and verifying one recipient’s unit previously fell from **891.80 ms to 6.36 ms**. [Wallet proof study](tools/ordering/component-timings.md#receiving-a-payment-to-1024-recipients)

A funded ledger can settle 4,096 recipients in three signed payments. A network that pins a 128 KiB wire budget fits 1,697 recipients in one ML-DSA-65 payment. Local stake validators certify the payment, and a returning wallet can verify its own credit at a fresh checkpoint. The public testnet has 128 indivisible units and one active validator. [Payout series, certified throughput and reproduction](tools/ordering/payout-scale.md)

The local validator network can certify funding for a named shop before the payer goes offline. With every validator stopped, the shop verified and recorded one payment, recognized a duplicate after reopening its till and later spent the output. A separate four-process timing study verified 125 payments. Sixteen-payment bursts delivered 15.4 wallet-verified payments per second on one host. [Offline payment and trust assumptions](tools/ordering/offline-payments.md) · [Raw timing data and reproduction](tools/ordering/payment-bursts.md) · [Protocol review and roadmap](https://p2party.com/protocol/#what-hazel-still-needs)

Community voting is a separate ledger application under design. A cooperative could issue voting units by membership and let members vote directly or delegate and reclaim them. The native commitment and proof library supplies building blocks. A public ballot service needs eligibility, a proposal-specific voting period and a verifiable tally. Validator votes in this repository certify transaction order and executed state. [Community voting design](https://p2party.com/protocol/#voting-and-delegation) · [D. Karoukis, _Publicly verifiable delegative democracy with secret voting power_ (2023)](https://arxiv.org/abs/2302.14421v2)

The public testnet uses its existing genesis and switches payment rules automatically at height 4. The first ordinary payment from an older unit proves ownership and pays the recipient. Wallets may stay offline throughout. [Wire format, replay and prior art](src/ledger/v2/TESTNET1.md) · [Wallet](https://p2party.com/wallet/)

As of December 4, 2026, the hosted operator runs p2party-server v0.11.1.
From the site's cutover, its signaling role uses protocol 8: the words-and-PIN
doors of one rooms. It authenticates each WebSocket with a fresh signing
challenge, keeps each open door in an UNLOGGED table under a daily HMAC of the
room's locator, and relays the PIN handshake between a door's holder and each
arrival. Members keep their rooms; the server keeps no member list.

Browsers send end-to-end encrypted messages and files over WebRTC. If a direct
connection fails, the hosted TURN role can relay messages and small files while
the browsers retry the direct path. Rooms with scheduled cover wait for a direct
connection. The browser implementation is in [p2party-js](https://github.com/p2party/p2party-js).

The testnet can retire a spending signature in two steps. Stop new outputs to that suite, then allow time for holders to move units before spending closes. `demos_getSuitePolicy` publishes both heights. [Runtime policy and operator configuration](src/ledger/README.md#signature-suite-retirement)

Blind discovery now runs through two gateway workers sharing PostgreSQL. The public store pair reserves eight introduction seats, and connected chats continue directly after that minute. A volunteer can also introduce two people privately through Account or room settings. A separate local graph study explores multi-hop delivery and future capped fees. [Hosted capacity and worker deployment](deploy/rendezvous/README.md) · [Volunteer signaling design and measurements](docs/peer-signaling-overlay.md)

Private groups keep their roster on the participants’ devices. The browser manages routes and successor selection when a guest chooses **Join group**. A standalone group creates zero signaling registrations. The integration fixture counts actual connections and database writes during admission, delivery and coordinator replacement. [Browser and database results](tools/peer-signaling/private-group.md)

## Encrypted traffic and an EU operator’s responsibilities

A signaling operator handles room introductions and can observe the network endpoints and times of those exchanges. TURN forwards packets. In an eligible room, those packets can carry connection negotiation or end-to-end-encrypted user messages and files. Only the participating endpoints have the room content keys. An operator’s privacy notice should describe both uses and the metadata its actual deployment keeps. Standard TURN provides an opaque datagram relay. The application determines what the encrypted packets carry. [TURN, RFC 8656](https://www.rfc-editor.org/rfc/rfc8656.html#section-2)

In the EU, Article 4 of the Digital Services Act provides a conditional exemption from liability for information transmitted by a qualifying mere conduit. The user must initiate the transmission and choose the recipient, and the provider must leave the transmitted information unselected and unmodified. Judicial or administrative authorities can still order action to end or prevent an infringement. The assessment depends on what the operator actually does. Encryption and limiting TURN to short periods do not confer immunity. [Digital Services Act, Articles 4 and 8](https://eur-lex.europa.eu/eli/reg/2022/2065)

An IP address and connection time can be personal data when the operator has legal means of identifying the user with additional information. For personal data, the GDPR requires a lawful basis, a defined purpose, collection limited to what that purpose needs, appropriate retention and security. These obligations can apply even to a signaling-only service. Operators should assess their jurisdiction, proxy and TURN logs, retention settings and process for lawful requests. [European Commission GDPR guidance](https://commission.europa.eu/law/law-topic/data-protection/information-business-and-organisations/principles-gdpr_en) · [Court of Justice, Breyer, C-582/14](https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX%3A62014CJ0582)

## How an arrival finds a room's door

A room's members keep the room. When the room's words-and-PIN door is on, one member's socket holds it on a signaling server. The door is a row in an UNLOGGED PostgreSQL table, keyed by a daily HMAC of the room's locator, and every worker and host sharing the database finds the same row. An arrival that typed the words knocks on any of them. The server routes the knock to the holder's worker, over a Unix-socket link on the same host or through the database across hosts, and relays the PIN handshake. It keeps no member list. A client picks the instance for a room by ranking the signed directory's signal-role entries. [Protocol 8](#protocol-8-the-words-and-pin-door) · [Fette and Melnikov, _The WebSocket Protocol_, RFC 6455 (2011), §1.1](https://www.rfc-editor.org/rfc/rfc6455#section-1.1)

## Production and public testnet

The ordering validator indexes the latest execution certificate for wallet receipt requests. With 4,096 synthetic checkpoint records, the warm lookup fell from 14.083 ms to 0.017 ms per call. On November 30, 2026, the public testnet's operator served its ledger with p2party-server 0.7.1. [Ordering benchmark and scope](tools/ordering/component-timings.md#looking-up-the-latest-execution-certificate)

You can also run a four-validator P2PARTY network locally from this repository. Submit a signed native payment while the validators are running, follow it through ordering, and verify its receipt using your pinned committee. The local network creates its own genesis and uses disposable units. [Run the validators and verify a payment](tools/ordering/peer-network.md)

On November 27, 2026, two browsers on the public site exchanged a message and verified every byte of a 32 KiB file over a direct connection, then repeated the check with TURN forced. Those browsers used signaling protocol 5. The fleet ran Ubuntu 24.04.5 with kernel 6.8.0-151, Caddy 2.11.9, coturn 4.19.2 and PostgreSQL 19.0. [P2Party app](https://p2party.com) · [Signaling health](https://signaling.p2party.com/health) · [Deployment guide](deploy/README.md)

Release 0.2.1 introduced the live validator in the signaling process. Release 0.2.2 added expiry for offline signaling memberships. Release 0.2.3 exposes the canonical genesis fingerprint through `demos_getGenesisHash` for wallets and verifying replicas. P2Party Testnet 1 started with 128 valueless units and one operator ordering signed transfers. A grant at height 1 funded the same unit that ethers transferred with ML-DSA-65 at height 2 and viem transferred with SLH-DSA-SHA2-192s at height 3. Check the network identity and current height at `GET /rpc/health`. Wallets can query balances with ethers or viem, generate a fresh receive commitment and submit native post-quantum transfers. [Testnet health](https://signaling.p2party.com/rpc/health) · [Public testnet guide](https://github.com/p2party/p2party-js/blob/master/docs/testnet-1.md) · [Request a test unit](https://github.com/p2party/p2party-js/issues/new) · [Browser wallet](https://p2party.com/wallet/) · [JavaScript wallet package](clients/evm/README.md#install-from-a-github-release) · [RPC methods](src/ledger/README.md)

A local second node can replay both signing suites into its own database, serve read-only receipts and compare history at a chosen height. Local operators can now sign the verified receipt-log root, and an offline client can verify inclusion or growth from pinned roots. [Local replay instructions](src/ledger/README.md#replay-a-local-peer-into-a-second-database)

For ledger v2 development, the server can check a proposed move in a pool of native processes. It verifies the executable and rules digest before using a worker. A lost process gets one fresh attempt. A wallet or validator can distinguish an invalid move from a machine that could not check it. All 259 reference cases have run through this interface. [Verify a v2 move locally](src/ledger/v2/README.md)

A local proof-of-stake experiment now uses signed whole-unit bonds to weight data availability, DAG ordering and finality votes. A closing certificate lets a successor verify an owner’s delayed reclaim. [Stake accounting and reproducible tests](tools/ordering/stake-epoch.md)

For the trust assumptions, deployment evidence and work needed for independent validators, see the [roadmap](ROADMAP.md). The validator uses the [libdemos transfer codec](https://github.com/p2party/libdemos/tree/fc8db3f038a8f7200dd5b0b188cc5eeee9473459/ledger).

The November 30 release used `@ondemos/core` 0.2.11 for the protocol-5 Ed25519 challenge that proved a peer held its signaling key. Its locked install fetched that binding from GitHub Releases and checked its SHA-512. Its validator accepted direct payments from existing units at testnet height 4. [Public health](https://signaling.p2party.com/health) · [Network rules and wallet compatibility](src/ledger/v2/TESTNET1.md) · [Binding release](https://github.com/p2party/libdemos-ts/releases/tag/v0.2.11)

## Requirements

- Bun 1.4.5 or newer
- PostgreSQL 14+ reachable via a `postgresql://` URL in `DATABASE_URL`

## Local setup

```bash
bun install --frozen-lockfile
export DATABASE_URL='postgresql://p2party:password@localhost:5432/p2party?schema=public&sslmode=disable'
export SIGNALING_HOST=localhost:3001
export SIGNALING_BIND_HOST=127.0.0.1
export P2PARTY_ROLES=signal
export DOOR_TAG_SECRET="$(openssl rand -hex 32)"
bun run db:generate
bun run db:migrate
bun run start
```

`db:migrate` runs `prisma migrate deploy`, which applies only the migrations
that have not run yet and does not reset the database. Use a disposable local
database for development; production migrations belong to a reviewed deploy. Environment files and compiled server binaries are gitignored and
must never be committed.

Postgres rather than SQLite keeps door state out of any one process: every
worker and host sharing the database sees the same door table, whose unique
key settles races. `LISTEN`/`NOTIFY` on a worker's door channel is the wake-up
for door traffic from another host; the `DoorSignal` row is the authority if a
notification is missed.

For an Internet-facing deployment, terminate TLS in front of this process and
expose the WebSocket over `wss://`. The hosted servers accept TLS 1.3 with the
post-quantum hybrid X25519MLKEM768 only, so a client needs a current browser,
Bun, or Node or another tool built on OpenSSL 3.5 or later
([Public TLS](deploy/README.md#public-tls)). The signaling server relays a door's PIN handshake. It has no message or attachment delivery method.

Run the release checks with:

```bash
bun run check
bun run format:check
```

`check` is `db:generate`, `typecheck` and `bun test`. CI runs the same gates
plus `db:migrate` against a real PostgreSQL
([`.github/workflows/ci.yml`](.github/workflows/ci.yml)). `format` and
`format:check` run Prettier on the files Git tracks and refuse to run outside a
Git work tree. Prettier itself reads only the top-level `.gitignore`, so given
`.` it would also read, and `format` would rewrite, the ignored Terraform state,
Ansible vault and inventory under `deploy/` (`tests/formatScripts.test.ts`).

### Testing against PostgreSQL

The tests in `tests/db/*.throwaway.test.ts` and `tests/door/*.throwaway.test.ts`
need a real PostgreSQL: the migrations, the door tables and their races,
workers and hosts sharing one database, and what a door leaves behind.
Set `P2PARTY_TEST_POSTGRES_LOG` to the throwaway server's log file to have the
privacy test grep PostgreSQL's own log for the locator as well. They are skipped unless `P2PARTY_TEST_POSTGRES_URL` names a
throwaway server; `DATABASE_URL` is never used for them. The URL must name a
loopback address and a port above 5000 other than 5432, or the tests refuse to
run. Each test file creates its own `p2party_test_<random>` database there,
applies the migrations with the Prisma CLI as a deploy does (no `.env` is read
and the CLI's version check is off), and drops the database afterwards. The
two-worker test also starts two server processes on that database.

No test reaches the database `.env` names, although `bun test` loads `.env`:
`bunfig.toml` preloads `tests/preload.ts` before any test module, and it
replaces `DATABASE_URL` with an address nothing listens on.
`tests/testIsolation.test.ts` checks this in a scratch copy with a sentinel
`.env`. For example:

```bash
initdb -D "$PWD/.pg-test" -U test --auth=trust
pg_ctl -D "$PWD/.pg-test" -l "$PWD/.pg-test.log" \
  -o "-p 55434 -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" start
P2PARTY_TEST_POSTGRES_URL=postgresql://test@127.0.0.1:55434/postgres bun test ./tests
pg_ctl -D "$PWD/.pg-test" stop
```

## Operator directory

Set `P2PARTY_ROLES` to a comma-separated selection of `signal`, `introduce`, `lookup`, `relay` and `ledger`. The `signal` role serves the words-and-PIN doors of protocol 8 ([Protocol 8](#protocol-8-the-words-and-pin-door)) and keeps them in its PostgreSQL database's UNLOGGED door tables. A client picks the instance for a room by ranking the signal-role entries of the signed directory (see "Instances" there). A new operator with a configured public origin defaults to the first four. An existing installation without a published origin keeps its signaling listener and reads its legacy `LEDGER_ENABLED` setting. An explicit role list takes precedence. The ledger role can serve `/rpc` and `/rpc/health` on its own database without a signaling schema. A hosted introduction operator offers paid checkout only with the ledger role enabled. Its terms report `paidEnabled`. Sponsored booking works with the introduction schema alone.

Set `P2PARTY_ORIGIN` to the canonical public HTTPS origin of this instance and `P2PARTY_STATE_DIR` to its private, persistent state directory. Set `P2PARTY_OPERATOR_NAME` and `P2PARTY_OPERATOR_CONTACT` to the name and contact address visitors should see. They default to the hostname and public origin. On first start the server creates an Ed25519 operator key in that directory. Processes for the same operator can share an existing PKCS#8 PEM file through `P2PARTY_OPERATOR_KEY_FILE`: a missing file is an error, never a new key, and an empty value means the state directory's key. Back up this key to preserve the operator identity.

The public path `/.well-known/p2party-server.json` serves the enabled roles with their URLs, the issuing HTTPS origin, the operator key, the software and protocol versions and the verified peer origins. Set `RENDEZVOUS_ORIGINS` to your own two HTTPS stores when publishing an introduction role. Set `P2PARTY_LOOKUP_URLS` if your public STUN endpoint differs from the directory host and listening port.

Set `P2PARTY_PEERS` to a comma-separated list of HTTPS origins. The server verifies their descriptors on startup and hourly. It also checks the origins in verified descriptors. Each refresh visits at most 32 origins, four at a time. Newly learned destinations must resolve to a public IP address. Explicit seeds can reach private networks for operators running a local deployment. TLS verifies the requested origin, the operator signature binds that origin to the advertised roles, and the server drops unreachable peers on refresh.

An advertised relay includes its HTTPS grant URL, a signed `grants` list and `addresses`, the relay's public IP addresses: one to four, distinct, IPv4 in dotted decimal and IPv6 in lower case with its longest run of zero groups compressed (RFC 5952), as a URL host writes it, and no IPv4-mapped or zoned address. A client can tell from them a candidate of this relay that a peer announces as its own, since a browser cannot tell a relay address from another by its name. Set `P2PARTY_RELAY_ADDRESSES` to them, comma-separated, whenever this server advertises a relay (`P2PARTY_PROXY_RELAY_URLS` or the relay role with `P2PARTY_ORIGIN`); the server writes each in its canonical form and refuses to start without one. Every relay accepts `account`. A signed-in visitor may choose another operator. Its `/service/relay-grant` endpoint accepts `{account}`, returns a puzzle, then accepts `{account,challenge,nonce,signature}`. Use the account’s existing signaling proof format over the UTF-8 fields `p2party/relay/account-grant/v1`, the signed directory origin, the account identity, the challenge and the nonce, joined with a zero byte. The chosen operator sees the account identity and charges its local four-grants-per-hour limit. It also counts every grant it issues per client address, over every path (accounts, seats and signaling sockets): 4 an hour for an IPv4 address or IPv6 /64, and 8 for its /24 or /48, whatever key or seat asks, because a fresh account key costs nothing. A source past either budget gets `relay_busy` with its wait, before any work is asked of it. The counts live only in the issuing process's memory, and no grant row holds an address. Once a direct path works, return the credential to the issuing operator.

A server that also runs introductions advertises `local-seat`. An account-free browser can use the relay of the operator that issued its active introduction seat. The browser sends the opaque seat only to that operator. Other operators have separate booking databases. If the introduction operator has no available relay, that seat cannot obtain a relay grant elsewhere.

A private invitation can name two operators. Both browsers see their names and HTTPS origins before they connect. Each operator supplies the store at its signed `roles.introduce.url`. Its `GET /service/terms` response advertises `splitStoreVersion: 1`. The inviter selects the primary operator, which may issue an account-free relay grant for its own active seat. The secondary operator supplies one store and verifies its own tickets.

For each operator, the browser sends a distinct checkout bearer and claim to `POST /service/reserve`, with `price: 0`, `maxCharge: 0` and `splitRole` set to `primary` or `secondary`. Each operator returns its own SHA-512 challenge and enforces its local seat limit. The browser retries with the same checkout, claim, role and proof. A successful response contains the local host and guest seats. Each participant uses its seat at that operator's `/service/meet`. Once both participants are ready the response contains one ticket, its expiry and the remaining lease in milliseconds. Use each ticket only at its issuing store and stop at the earlier expiry.

If either admission fails, the browser can release a reservation by posting its claim to that operator's `/service/group-finish` with the checkout bearer. Repeated finish requests are safe. An abandoned reservation expires after three minutes and an activated introduction lasts up to one minute. Finished and expired split booking records remain available for retry handling for seven minutes from booking and are then collected in batches. The single-operator flow omits `splitRole` and still returns its two local store tickets.

The directory format is version 1. The native Ed25519 signature covers the UTF-8 bytes of the canonical JSON object with its keys recursively sorted and the signature field omitted. The public key has prefix `ed25519.` and 32 raw bytes encoded in unpadded base64url. The signature encodes 64 raw bytes the same way. A reader verifies the exact fetched HTTPS origin, the signaling protocol version and the signed Unix timestamp in milliseconds. It accepts a descriptor up to two hours old or five minutes ahead. Operator names and contact details are self-declared. [Signed interoperability vector](tests/fixtures/server-descriptor-v1.json)

## Configuration

| Variable          | Required     | Meaning                                                                                                                                                                                                                                                                                                                     |
| ----------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`    | yes          | A `postgresql://` URL. Any other scheme is refused at startup.                                                                                                                                                                                                                                                              |
| `PORT`            | no           | WebSocket listener port; defaults to `3001`.                                                                                                                                                                                                                                                                                |
| `SIGNALING_HOST`  | yes          | Public WebSocket URL.host (including a non-default port) for login signatures. Set this to the authority clients actually use.                                                                                                                                                                                              |
| `DOOR_TAG_SECRET` | for `signal` | At least 32 bytes on one line, the same on every worker and host sharing the database: the key the daily door tags derive from ([What the server stores](#what-the-server-stores)). There is no fallback: without it, or with a shorter one, a server with the signaling role refuses to start, and `--check-config` fails. |

WebSocket authentication is required in development and production.

### Origins

| Variable                    | Default | Meaning                                                                                                                                                 |
| --------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SIGNALING_TRUSTED_ORIGINS` | empty   | Comma-separated exact origins (`https://host[:port]`) whose WebSocket upgrades draw on the trusted pool of per-source budgets                           |
| `SIGNALING_ALLOWED_ORIGINS` | any     | Comma-separated exact origins; when set, an upgrade whose `Origin` is not listed is refused with HTTP 403. An upgrade without `Origin` is always served |

Browsers send `Origin` on every WebSocket upgrade and a page cannot change it,
so a hostile page can open sockets from its visitors' browsers, but only as
its own origin. Per-source connection, attempt and creation budgets are
therefore kept in two pools with the same configured limits: one for upgrades
whose `Origin` is in `SIGNALING_TRUSTED_ORIGINS`, one for everything else,
other origins and upgrades without `Origin` alike. Traffic from an untrusted
origin can never spend the pool a trusted origin's client draws from. Native
and server-side clients send no `Origin`, and anything outside a browser can
send any, so the pools stop only browser-borne traffic; the socket table's
fairness rules stop the rest. Such a client can draw on both pools, so its
per-source budgets are twice the configured ones; the socket table, its
shares and the fleet's creation backstops are shared by both pools. The pools
are kept apart deliberately: counting a source once across both would let any
page a visitor opens spend that visitor's address's sockets and attempts for
the trusted app, which is what the trusted pool exists to prevent. Set `SIGNALING_TRUSTED_ORIGINS` to the origin of
your own web app. The hosted service leaves `SIGNALING_ALLOWED_ORIGINS` unset,
open to any origin, so third-party sites that use the SDK keep working.

## Admission and database security

This build speaks signaling protocol 8. Unproved sockets do no database work,
and a login writes nothing: the peer id a socket is bound to is derived from
its public key alone. The door's own limits are in
[Protocol 8](#protocol-8-the-words-and-pin-door).

The following positive-integer environment variables tune the defaults. Restart
the process after changing them. The Scope column says where each limit holds.
**Worker** limits protect one process (its sockets, memory and event loop)
and are counted in that process alone; with several workers, each has its own
(see "Several workers" below). **Socket** limits hold for each connection.

| Variable                                           |   Default | Scope  | Bound                                                                                                                             |
| -------------------------------------------------- | --------: | ------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `MAX_CONNECTIONS`                                  |      1700 | Worker | The socket table: concurrent WebSockets and upgrades in progress (see "Socket table")                                             |
| `MAX_CONNECTIONS_PER_IP`                           |        32 | Worker | Concurrent sockets per address key                                                                                                |
| `MAX_SHARE_PERCENT_PER_AGGREGATE`                  |         5 | Worker | Percent of the socket table one IPv4 /24 or IPv6 /48 may hold (85 at the default)                                                 |
| `MAX_SHARE_PERCENT_PER_COARSE_PREFIX`              |        15 | Worker | Percent of the socket table one IPv4 /16 or IPv6 /32 may hold, per origin pool (255 at the default)                               |
| `MAX_LINGERING_SHARE_PERCENT`                      |         2 | Worker | Percent of the socket table evicted sockets that may still hold unsent bytes may take (34 at the default)                         |
| `MAX_UNAUTHENTICATED_SHARE_PERCENT`                |        10 | Worker | Percent of the socket table sockets that have not become current may hold (170 at the default)                                    |
| `CONNECTION_ATTEMPTS_PER_IP_PER_MINUTE`            |        60 | Worker | Upgrade attempts per address key                                                                                                  |
| `CONNECTION_ATTEMPTS_PER_AGGREGATE_PER_MINUTE`     |       600 | Worker | Upgrade attempts per IPv4 /24 or IPv6 /48                                                                                         |
| `CONNECTION_ATTEMPTS_PER_COARSE_PREFIX_PER_MINUTE` |      3000 | Worker | Upgrade attempts per IPv4 /16 or IPv6 /32                                                                                         |
| `MAX_CONNECTIONS_PER_IDENTITY`                     |         4 | Worker | Concurrent sockets that proved the same key (minimum 2 for replacement overlap)                                                   |
| `MESSAGES_PER_IDENTITY_PER_MINUTE`                 |      2400 | Worker | Frames per proved identity                                                                                                        |
| `UNPROVED_FRAMES_PER_SOCKET`                       |         4 | Socket | Frames one socket may send before it proves an identity, in all                                                                   |
| `MAX_TRACKED_ADDRESSES`                            |    100000 | Worker | Entries in each address-key, aggregate and identity accounting table                                                              |
| `MAX_TRACKED_COARSE_PREFIXES`                      |    150000 | Worker | Entries in the coarse-prefix accounting table, both pools' keys together                                                          |
| `AUTHENTICATION_TIMEOUT_MS`                        |     15000 | Socket | Deadline for the login proof                                                                                                      |
| `MAX_SOCKET_BACKLOG_BYTES`                         |   1048576 | Socket | Server-originated bytes one socket may have queued and unread; at least 524288                                                    |
| `MAX_QUEUED_INBOUND_BYTES`                         | 134217728 | Worker | Queued inbound bytes of all sockets together; past it the sockets over their fair share stop being read (see the per-socket FIFO) |

The address key is the IPv4 address, or the /64 prefix of an IPv6 address; an
IPv4-mapped IPv6 address counts as its IPv4 address. Its aggregate is the IPv4
/24 or the IPv6 /48 that holds it, and its coarse prefix the IPv4 /16 or the
IPv6 /32, one organisation's allocation. Every request is checked at all
three levels in its origin pool and charged at all of them or at none: a
refused request charges nothing. The limits per level, at the defaults
(sockets are per pool):

| Resource                  | Address key | Aggregate | Coarse prefix | Whole worker or fleet                                                                          |
| ------------------------- | ----------: | --------: | ------------: | ---------------------------------------------------------------------------------------------- |
| Upgrade attempts a minute |          60 |       600 |         3,000 | none: the worker's socket table and its eviction order                                         |
| Open sockets              |          32 |   85 (5%) |     255 (15%) | 1,700 a worker; reached by 20 aggregates or 7 coarse prefixes in one pool, 10 or 4 across both |

The address, aggregate and coarse-prefix columns are counted in the worker
that serves the source; with several workers, each counts its share of the
coarse-prefix column, and on one shared port of every column (see "Several
workers").

Frames before proof are no level's budget: each socket may send 4 in all
(below).

Everyone behind one shared IPv4 address (carrier-grade NAT, a campus network)
therefore shares the address column, and everyone inside one /24, /48, /16 or
/32 shares that level's column. That shared fate stops at the level: since a
refused request charges nothing, one address spends at most its own column of
its aggregate's and coarse prefix's budgets, and one aggregate at most its own
of its coarse prefix's, on average. The per-minute columns are fixed windows
that start at each bucket's own first use, so a finer level's window does not
line up with its parent's: across the boundary of two of its own windows, one
address can charge its aggregate up to twice its column within one of the
aggregate's windows (119 attempts against 60, measured). The windows are not aligned with their parents' on purpose: a parent's roll
would then reset every finer level at once, and a level's decision would
depend on another level's clock. Using up one coarse prefix's budget takes at
least, on average and in the worst single window:

| Resource         | On average             | Worst single window  | Arithmetic                              |
| ---------------- | ---------------------- | -------------------- | --------------------------------------- |
| Upgrade attempts | 50 addresses in 5 /24s | 25 addresses in 3    | 3,000 / 60 and / 600; / 120 and / 1,200 |
| Open sockets     | 8 addresses in 3 /24s  | the same (no window) | 255 / 32 and / 85                       |

Every column is per origin pool (see "Origins"): a client outside a browser
can send either pool's `Origin`, so it holds two of each, and every number of
sources above halves for it.

The sources then refused are that prefix's own; every other prefix keeps its
budget. The overflow bucket (below) has the same column and is used up by the
same numbers, and only the sources it counts, of coarse prefixes a full coarse
table cannot hold, share it.

A university or a carrier concentrated in one /16 can hold 255 sockets per
pool, 15% of this deployment's table, and make 50 upgrades a second. That is
the accepted cost of keeping a few sources from holding the
service; operators with large shared networks may need higher limits for
their audience.

### Several workers

Several workers, and several hosts, may share one database. What they must
agree on is in PostgreSQL: the door table and its knocks
([Protocol 8](#protocol-8-the-words-and-pin-door)). The Worker limits above
are not shared, and no source address, prefix or hash of one is ever written
to the database.

**One service, several processes.** `SIGNALING_WORKERS=N` (1–64, default 1)
makes one service run N processes of the same program. The process systemd
starts serves first, then starts N − 1 copies of itself, each running its own
event loop on its own core. It restarts a copy that exits (after 1 s,
doubling with each exit within a minute, up to 30 s) and stops them all on
SIGTERM; a copy whose first process is gone stops itself. Every worker of one
service reports the first one's id as `serverId` in `/health`, so a health
read through the proxy names the service a direct read on its port names.
`relay` (it supervises coturn) is refused with N > 1: run it in its own
service. Size N from the host's cores, leaving one for PostgreSQL when it
shares the host and one for the proxy's TLS. The hosted deployment runs three
on a 4-vCPU host whose PostgreSQL is elsewhere.

Where the workers listen, `SIGNALING_PORT_PER_WORKER`:

- `true`: worker i listens on `PORT` + i (3001 to 3003 in the hosted
  deployment), for a proxy that sends every connection from one aggregate
  (IPv4 /24, IPv6 /48) to one worker. The hosted Caddy
  (`deploy/ansible/templates/Caddyfile.j2`) reduces each WebSocket's client
  address, as Caddy trusts it, to its aggregate and picks the worker by a hash
  of that (`lb_policy header`; `client_ip_hash` would hash the whole address
  and split a /24 or a /64 over workers). The address-key and aggregate
  limits are then counted whole in one worker and hold exactly as with one
  worker. A coarse prefix (IPv4 /16, IPv6 /32) is not kept on one worker, so
  that a carrier's NAT pool, often a few /16s, spreads over all of them
  instead of filling one worker's table: each coarse-prefix limit is divided by N,
  rounding up, in each worker, and holds in total only approximately, as on a
  shared port. Every other request (health, the operator directory, `/rpc`)
  goes to the first worker on `PORT`, which alone runs `introduce` and
  `ledger` and publishes the directory entry; the others serve WebSockets
  only. Space services' ports at least N apart.
- `false` (the default): all workers bind `PORT` with `SO_REUSEPORT`, for a
  deployment without such a proxy. On Linux the kernel spreads new
  connections over them at random, so one source's connections reach every
  worker. Each per-source limit (the address, aggregate and coarse-prefix
  columns below) is divided by N, rounding up, in
  each worker: what one source gets in all is then the configured limit only
  approximately, more when it spreads unevenly or N does not divide it (32
  sockets an address becomes 11 a worker, 33 in all), less when its
  connections happen to crowd one worker. `introduce` is refused in this
  mode, since its requests could reach any worker.

In both modes the shares of the socket table (`MAX_SHARE_PERCENT_PER_*`) are
shares of each worker's own table, so of the host's in total, and are not
divided.

A WebSocket is accepted on `/ws` alone, by every worker in either mode: an
upgrade on any other path is refused with 400 (the Upgrade token is read
without regard to case). The hosted Caddy routes `/ws` alone to the hashed
workers and answers any other request that asks to upgrade, or is a CONNECT
(an HTTP/2 or HTTP/3 WebSocket), with 426, so no route around the placement
reaches a worker's budgets. The operator directory publishes
`wss://<SIGNALING_HOST>/ws`.

**Siblings.** Processes that share `SIGNALING_SIBLING_DIR` (the service's
runtime directory, which the systemd unit sets; a private temporary directory
when it is unset and N > 1) listen there on `<serverId>.sock` and connect to
each other. A knock, its frames and its end go over that link to the holder's
worker; a sibling whose link is down, and every worker on another host, get
them as `DoorSignal` rows and a NOTIFY on their own channel. The directory is
the trust boundary: mode 0700, owned by the service's user.

**Sources and workers.** With a port per worker behind the hosted proxy,
each address and each aggregate meets its limits in one worker, as
documented, and reaches its worker the same way every time, while the
aggregates of one coarse prefix spread over the workers
(`tests/db/proxyAffinity.throwaway.test.ts` renders the template and checks
this through Caddy). A worker that restarts is skipped for 5 s, and its
aggregates hash to the others meanwhile (Caddy's rendezvous hashing moves
only those); until the sockets they opened there close, such an aggregate can
hold its limit in two workers. On a shared port the per-source limits are
divided as above; each worker's own share of its table, its attempt rate and
its memory are protected either way. Sockets of one identity may reach
different workers (a second tab from another address); each socket is its
own session, and no socket replaces another.

### Socket table

`MAX_CONNECTIONS` bounds the socket table. Its default counts every socket at
its bound in both directions. A measurement with Bun 1.4.4 gives the idle
cost: 2,048 idle authenticated sockets added 61 MiB to the worker's resident
set, about 30 KiB each (18.6 KiB each at 4,096), so 32 KiB a socket. On top
of that each socket may hold `MAX_SOCKET_BACKLOG_BYTES` (1 MiB) of unsent
frames and 768 KiB of queued inbound frames (the per-socket FIFO under
"Shutdown"): 1,824 KiB a socket. A full table of 1,700 sockets and the
lingering share's 34, which hold unsent bytes only, is 3,062 MiB, inside 3 GiB
of a 4 GB worker. A larger host can raise `MAX_CONNECTIONS` by the same
arithmetic.

No small set of sources can hold the table. One aggregate holds at most
`MAX_SHARE_PERCENT_PER_AGGREGATE` of it in each of the two origin pools below,
10% across both, so any n aggregates hold at most 10n%: fewer than 10 can
never fill it and fewer than 5 hold less than half (within one pool, fewer
than 20 and fewer than 10). One coarse prefix holds at most
`MAX_SHARE_PERCENT_PER_COARSE_PREFIX` per pool, 30% across both: fewer than 4
can never fill it.
Sockets that have not become current (proved their key) hold at most `MAX_UNAUTHENTICATED_SHARE_PERCENT`; a newcomer past that
share evicts the oldest of them.

When the table is full, a newcomer that passes its own source's limits evicts
the least valuable socket before anyone is refused, with close code 1013 and
reason `Signaling server is at capacity`, in this order
([`src/utils/socketTable.ts`](src/utils/socketTable.ts)):

1. sockets that have not become current, oldest first;
2. current sockets that hold no door and knock at none, longest idle first;
3. current sockets whose doors involve no other identity's current socket on
   this process, longest idle first.

A socket that shares a door with another identity's current socket, a holder
and an arrival in a knock at its door, is never evicted to admit a newcomer.
A socket shares a door from its `doorOpened`, or from its knock reaching the
holder, until the door closes or the knock ends. Idle means no frame other than `pong`. Only when no socket is
evictable is the upgrade refused, with HTTP 503 and `Retry-After: 30`.

Bytes a socket may still hold are counted until they are freed. Bun keeps a
closed socket's unsent bytes for up to its close timeout (16 to 20 seconds
measured) and `terminate()` frees an open socket's at once. A socket that
closes while it may hold unsent bytes keeps its seat and its address's and
aggregate's counts for 30 seconds and is never evicted meanwhile: evicting it
could free nothing. Eviction takes only open sockets and gives the seat to the
newcomer at once; an evicted socket that may hold bytes keeps counting
against its address and aggregate for 30 seconds, in a process-wide share of
`MAX_LINGERING_SHARE_PERCENT` of the table, and past that share it is ended
without a close frame, which frees its bytes at once. So at most
(`MAX_CONNECTIONS` + that share) sockets may hold unsent bytes: 1,734 MiB at
the defaults.

An upgrade attempt is checked against the limits of every level that has an
entry, finest first (a level without one has used nothing), then the socket
table; only when all of them admit it are the missing entries created and the
attempt counted at every level. A refused attempt changes no count and
creates no entry. Entries are therefore created only by admitted attempts: in
one window an aggregate gains at most 600 address entries and a coarse prefix
at most 3,000 aggregate entries, so the entries one coarse prefix keeps fresh
(used within the last minute, two windows) are at most 6,000 aggregates, and
one aggregate's at most 1,200 addresses, however many /48s or /64s they hold.
The address and aggregate tables hold
`MAX_TRACKED_ADDRESSES` entries each, the coarse table
`MAX_TRACKED_COARSE_PREFIXES` (more than the 131,072 IPv4 /16 keys of both
pools, so IPv4 alone can never fill it; about 300 bytes an entry, 45 MB at the
default). An entry without an open socket is evicted to make room only once
it is a minute old, so churning through fresh keys cannot reset another
source's counts. A full table is never by itself a reason to refuse a source,
and no decision is left uncharged: a level the tables cannot hold is replaced
by the next coarser one.

- **Address table full.** An address it cannot take is counted on its
  aggregate and coarse prefix alone. Keeping it full takes at least 17 coarse
  prefixes (100,000 / 6,000) cycling fresh keys at their full attempt rate,
  or 9 when each also sends the other pool's `Origin` (100,000 / 12,000);
  new addresses inside a tracked aggregate then share that aggregate's
  column instead of having one of their own.
- **Aggregate table full.** An aggregate it cannot take, and its addresses,
  are counted on the coarse prefix alone. That too takes at least 17 coarse
  prefixes, 9 using both pools; new aggregates inside a tracked coarse prefix
  share its column.
- **All three full.** A source no table holds at any level is counted on its
  origin pool's overflow bucket, which has a coarse prefix's column. Keeping
  the coarse table full takes 150,000 distinct coarse prefixes inside one
  minute: every IPv4 /16 in both pools and 18,928 IPv6 /32s more. Sources no
  table tracks then share one coarse-sized budget; tracked sources are
  unaffected.

A new source is therefore served in every state, within the column of the
finest level that holds it. Tracked sources keep their entries and every count
in them. The identity table evicts its least recently used entry without an
open socket.

Before a socket proves an identity it may send `UNPROVED_FRAMES_PER_SOCKET`
(4) frames in all, not per minute, its own allowance and nothing shared; the
next closes it with 1013. An honest login sends one: its `challenge` answer to
the server's `authChallenge`. Heartbeats start only once the socket is
current, and the SDK sends nothing else before its proof is answered; the
other three cover a duplicated answer or a frame racing the proof. Frames
before proof are then at most the admitted upgrade attempts times 4, which
the attempt limits bound, and no socket's frames can refuse another's
challenge answer.

A source past its own limits gets HTTP 429 with `Retry-After: 60`, as does an
upgrade whose client address cannot be parsed (for example an IPv6 zone id).
Socket rate and authentication-deadline refusals use retryable close code 1013. Accounting does not scan the socket population, and nothing of it is
written to the database.

Sockets that close without ever becoming current, and frames the message
handler refuses, are counted rather than logged one line each: each kind is
reported at warn level at most once a minute, as counts by reason with no
identifiers ([`src/utils/logCounters.ts`](src/utils/logCounters.ts)), and the
first event after a quiet minute is reported at once. 200 sockets that each
sent one malformed frame make two lines, not 400.

The server keeps no identity: a signing key is known only while one of its
sockets is open. Messages and files live on clients; the ledger has
independent identities and storage.

### Clients that stop reading

Bun holds every byte the kernel has not taken from a socket. Every frame the
server sends goes through one function
([`src/utils/socketSend.ts`](src/utils/socketSend.ts)) that adds the frame's
bytes to what the socket already holds. A frame that would pass
`MAX_SOCKET_BACKLOG_BYTES` is not queued; the socket is closed with 1013. The
largest frame an honest client is sent is a relayed `doorFrame`, under 32 KiB,
so the 1 MiB default holds a burst of them.
The same value is Bun's `backpressureLimit`, with `closeOnBackpressureLimit`, as
a backstop. A closed socket's unsent bytes stay in the process until the client
reads them or Bun's close timeout ends the connection (16 to 20 seconds
measured), so a socket closed while it held unsent bytes keeps its admission
lease for 30 seconds and cannot be evicted meanwhile: those bytes keep counting
against its address and the socket table (see "Socket table"). Each open or
closing socket can therefore hold at most `MAX_SOCKET_BACKLOG_BYTES`. Stopping
the server (`P2PartyWS.stop`) ends every connection, which frees every
socket's bytes, so its own closes release their leases at once and every
lease still lingering is released then, its timer cleared.

### Ledger RPC limits

When the ledger is enabled, `POST /rpc` reads each request body whole, at most
68 KiB within 2 seconds (`RPC_BODY_DEADLINE_MS`, 68 KiB at 272 kbit/s),
before the request may take a dispatch slot; a body that does not arrive in
time is answered 408. At most 4 bodies per source, 16 per aggregate, 64 per
coarse prefix and 2,048 in all are read at once. The total is sized by memory:
a body holds only what has arrived of it, at most 68 KiB, so 2,048 nearly
whole stalled bodies hold 136 MiB, and holding every slot takes 32 coarse
prefixes at their full 64. Past these, HTTP 429 with `Retry-After: 1`.

A request that uses the store or the native verifier then takes a dispatch
slot, at every level or none: at most 2 per source, 4 per aggregate, 6 per
coarse prefix and 8 in all. The total is what can run: the store's pool has 4
connections, so 8 lets one request be ready behind each running query, and at
most 8 verifier children run for them, each killed at 3 seconds. One coarse
prefix therefore always leaves 2 slots to the others. Configuration reads
(`eth_chainId`, `demos_chainId`, `demos_getGenesisHash`) and requests answered
before any store call (malformed, an unknown method, a transfer sent to a
read-only replica) take no slot.

A request that finds no slot waits for one, at most 4.5 seconds
(`RPC_DISPATCH_WAIT_MS`), and then answers 429 with `Retry-After: 1`. Each
freed slot goes to the waiting request whose coarse prefix, then aggregate,
then source holds the fewest slots; among those that hold equally many, to
the one whose coarse prefix, then aggregate, then source was served least
recently; then to the one that came first. For that, each level remembers
when it last gave each key a slot, after the request has ended, in process
memory only: at most 1,024 keys a level (`RPC_SERVED_MARKS`, 130 bytes each
measured, 0.4 MB in all). Marks older than 10 minutes (`RPC_SERVED_MARK_MS`) have no effect and are removed during grants or comparisons,
the oldest forgotten first. A key with no mark ranks ahead of every marked
one. At most 1 request per source, 4 per aggregate, 8 per coarse prefix and
32 in all wait. A waiting request holds only its body's bytes and is parsed
again when dispatched: 32 waiting bodies of 68 KiB measured 4.2 MiB (52.9
MiB when they were held parsed). With a level of the queue full, a newcomer
that ranks ahead of that level's last-ranked waiter takes its place, and the
waiter answers 429.

What that gives, measured in `tests/ledgerRpcFairness.test.ts` in virtual
time, with F other coarse prefixes asking as often as they can and calls of
t:

- Each prefix gets one turn in F + 1 of the 8 slots, one every
  (F + 1) × t / 8. A source in a prefix of its own that asks no more often
  than that is never refused and is served within two calls: it ranks first
  and takes the next slot freed. A client that waits `Retry-After` between
  reads asks less often for any F up to 1,024 at calls up to 7.8 ms.
  Against 48, 96 and 400 flooding prefixes, 100 reads were never refused;
  the slowest took 1 ms at 1 ms calls and 8 ms at 5 ms calls. Through the
  handler, against 96 prefixes and a store answering in 5 ms, 100 reads a
  quarter of a second apart were never refused and the slowest took 18 ms. Asking more often, a
  source gets its share.
- A source shares its aggregate's turn with the other sources of its
  aggregate, and its coarse prefix's with the other aggregates of its
  prefix. With 12 flooding sources in its aggregate it gets one turn in 13
  of the aggregate's 4 slots (every 13 × t / 4), with 20 flooding aggregates
  in its prefix one in 21 of the prefix's 6 (every 21 × t / 6); asking no
  more often, it was served within two calls (7.5 and 8.75 ms at 5 ms
  calls), and a source elsewhere was served at once.
- When every call runs to the 4-second deadline, a read waits for its turn,
  one in F + 1, answering 429 with `Retry-After: 1` until then: against 40
  prefixes a read took at most 8 tries a second apart, and can take at most
  ⌈41 × 4 s / 8 ÷ 1 s⌉ = 21.
- For the first round of a flood of prefixes never served before,
  F × t / 8, none has a mark and they rank by arrival: a read arriving then
  can be refused until the round finishes. One retry suffices if the round is shorter than the retry interval.

These service intervals assume continuously backlogged prefixes. Synchronized bursts can delay a particular read. Under continuous load another limit is the mark budget: more than 1,024 coarse prefixes, so that marks are forgotten before
they are used, or more than (8 / t) × 10 minutes of them within 10 minutes,
so that they expire (4.8 million at 1 ms calls, 960,000 at 5 ms, 1,200 at 4
seconds), whichever is fewer: 1,025 coarse prefixes in all three cases. Keys
without marks then rank by arrival, as with no marks at all, and an honest
source is refused at once (429 with `Retry-After: 1`) whenever the queue is
full of earlier ones: with 60 prefixes and 8 marks a level, it got no read
in 3 seconds.

One request's whole dispatch, a batch of 8 calls included, has 4 seconds
(`RPC_DISPATCH_DEADLINE_MS`). Past it the request answers 503 with
`Retry-After: 1`, gives its slot back, and starts no further call. A call
already issued to PostgreSQL remains subject to its four-connection pool,
2.5-second connection timeout and 6.5-second query timeout. A disconnected
waiter is removed immediately. A disconnected running request retains its
slot until completion or its original deadline. The native child receives
the abort signal. Submissions check it before each verification round, each
transaction step and the final lookup after three contended rounds. An open
transaction rolls back on cancellation. If PostgreSQL has already received
COMMIT, retrying the exact signed bytes returns the original ID.

The source, aggregate and coarse prefix are the admission address key, its
/24 or /48 and its /16 or /32 above. `GET /rpc/health` answers from the head
read every second and after each accepted transfer, never takes a slot, and
answers 503 once its last good read is more than 10 seconds old. The constants are in
[`src/ledger/rpc.ts`](src/ledger/rpc.ts).

`TRUST_LOCAL_PROXY=true` accepts Caddy's overwritten `X-Real-IP` only when the
TCP peer is loopback. It is enabled by the reference deployment and disabled
by default. Do not enable it behind an untrusted local proxy.
`TRUSTED_PROXY_ADDRESSES`, a comma-separated list of IP addresses, accepts it
from those peers too: the hosted relay host lists the signaling host's private
address, whose Caddy writes the client's address into `X-Real-IP` on the grant
path (`templates/proxied-relay.caddy.j2`), and whose signaling workers write
their door sockets' addresses when they ask for door grants
(`P2PARTY_RELAY_ISSUER`). An entry that is not an IP address
stops the server at startup. With a different proxy topology, configure a
corresponding trusted ingress before exposing the service; never accept
arbitrary forwarded-address headers. Shared NATs share
an address budget, so operators may need higher limits for their audience.

Every encrypted PostgreSQL mode verifies the server certificate; unknown
`sslmode` values fail at startup. Supply `sslmode=verify-full` and
`sslrootcert=/absolute/path/to/ca.crt` for a private CA. Conflicting driver URL
knobs cannot disable this check. The example `.env` uses explicit
`sslmode=disable` for a disposable local database only.

The Ansible `postgres-tls.yml` playbook creates a dedicated database CA and a
server certificate whose SAN contains the private database IP. Only the public
CA is distributed to signaling hosts, over authenticated SSH. Private-network
PostgreSQL access requires TLS before older HBA rules are considered. Deploy,
initial setup and PostgreSQL setup all use this playbook. The server certificate
is renewed when fewer than 30 days remain or its SAN changes; run provisioning
at least monthly. CA expiry stops the playbook and requires explicit trust-anchor
rotation. Keep the database CA key in protected operational backups, never Git.

## Dependency policy

The server retains `@ondemos/core` for Ed25519 proof verification and the
PostgreSQL/Prisma libraries for persistence. UUID and hexadecimal checks are
small local functions with boundary tests; `class-validator` is no longer a
runtime dependency. Prisma's CLI packages pin their own dependencies to exact
versions, and none of those packages is in the compiled binary; the host installs
them as migration tooling. `tests/dependencyFloors.test.ts` holds a security
floor, with its advisories, for each Prisma CLI dependency that has had one. It
fails when `bun.lock` resolves a package below its floor, when `bun.lock` and
`package.json` disagree on overrides or dependency ranges, or when an override
has no recorded reason or is no longer needed because its dependent's range
reaches the floor. There is one override: `@prisma/config` 7.10.1 pins `effect`
3.20.0, below the fix for GHSA-7589-6fvf-x4pw (a ReDoS in
`Schema.TemplateLiteral`, fixed in 3.22.1), so `effect` is lifted to 3.22.5, the
newest patch of that line. Remove it once Prisma's pin reaches the fix.
`tests/dependencyCompatibility.test.ts` checks the `deepmerge-ts` that Prisma's
configuration loader uses, and that the loader accepts this repository's
configuration. Run `bun audit` alongside the release checks.
The TLS handshake regressions also require the `openssl` command.

## Health and version

The Caddy configuration allows the public changelog at `https://p2party.com`
to read `GET /health` without cookies or a referrer. The response gives the
running versions and worker ID. It contains no door or participant records.

Use HTTPS for `GET /health` and the optional ledger routes `POST /rpc` and
`GET /rpc/health`. A door uses a WebSocket: the PIN handshake's frames travel
in both directions over the authenticated connections of its holder and an
arrival.
An EventSource stream would still need upstream HTTP requests and a way to
bind them to the same session. It suits a future read-only chain-head feed.
[WebSocket protocol](https://www.rfc-editor.org/rfc/rfc6455) · [HTML EventSource](https://html.spec.whatwg.org/multipage/server-sent-events.html)

```sh
bun --no-env-file -e 'console.log(await (await fetch("https://signaling.p2party.com/health")).json())'
```

The hosted servers require the post-quantum hybrid key exchange, which
macOS's `curl` and tools built on OpenSSL 3.0 cannot offer; curl built on
OpenSSL 3.5 or later works ([Public TLS](deploy/README.md#public-tls)).

```json
{
  "status": "ok",
  "protocolVersion": 8,
  "version": "0.13.0",
  "serverId": "1b4e28ba-2fa1-11d2-883f-0016d3cca427"
}
```

`protocolVersion` is the wire version this build speaks; a client on a
different one fails closed rather than negotiating. `version` comes from
`package.json` at compile time, so the binary reports what it actually is
rather than what a config file claims.

`serverId` is fresh per service start. The reference production runs one
service with three workers (`SIGNALING_WORKERS`) on ports 3001 to 3003, each
answering with the first worker's id, so repeated calls report that one id
until the service restarts. The deploy probes every worker's port directly and
then checks the same exact version, protocol, and id through public Caddy
before succeeding.

Services on several ports are supported too: configure more than one
`signaling_ports` entry, and the deploy probes every configured port directly
and rejects duplicate ids before checking the public route. See "Several
workers" for what is shared and the routing the proxy must do; a worker that
stops stops renewing its doors, which enter their grace (Protocol 8).

Each signaling worker reads `connection_limit` from `DATABASE_URL` (1–256,
default 10). Budget that many PostgreSQL connections for its request pool, one
for its door channel (the `LISTEN` on `door_<SERVER_ID>`), and four more in
each worker that runs the ledger (only the first, with a port per worker).
The startup schema check uses one short-lived connection and closes it before
the serving pools start. At the default, the hosted three workers with the
ledger can therefore use 37 serving connections in total, 45 if all three ran
it.
Reserve additional connections for migrations, administration and other
services.

The response carries no socket or door counts and no identities. It says
which build is running and nothing about who is using it.

## WebSocket API

Clients connect to `/ws`, so a local connection starts with:

```text
ws://localhost:3001/ws
```

The URL carries no identity key; a query such as `?protocol=8`, which clients
sent before the cutover, is ignored. The server sends an `authChallenge` on
open, and the client replies with its signing identity and a proof bound to
that socket ("Authentication" below). Every frame but `pong` carries
`protocolVersion: 8`. After login, a client holds or knocks at doors
([Protocol 8](#protocol-8-the-words-and-pin-door)) and may ask for relay
grants (`relay-challenge`, `relay-grant`, `relay-return`, each with
`fromPeerId` and a UUIDv4 `requestId`), which are counted per socket. Admitted
upgrades containing the former `publickey` parameter close immediately with
code 1003 and the version refusal. Both reference Caddy loggers drop request
URIs.

### Signing identities

The same challenge accepts Ed25519, ML-DSA-65 and SLH-DSA-SHA2-192s. An Ed25519 identity sends its 32-byte public key and a 64-byte signature. A post-quantum identity sends a one-byte suite identifier and a 64-byte SHA-512 commitment to its suite and public key. Its proof supplies the suite, full public key and signature. The verifier checks the commitment and authenticates a SHA-512 digest of the host and socket nonce with the signing context `p2party/signaling/login-proof/v1`. Reconnecting requires a fresh proof. Changing the signing algorithm creates a different peer identity.

Set `SIGNALING_IDENTITY_SUITES` to a comma-separated list such as `ML-DSA-65,SLH-DSA-SHA2-192s` to refuse Ed25519 at login. With no override, a signaling worker offers Ed25519 and enables both post-quantum suites when its native worker is pinned through `LEDGER_V2_WORKER` and `LEDGER_V2_SHA512`. A signaling-only host can use those same two settings. Each signaling process opens two bounded native verification processes independently of testnet payments. A busy verifier asks the client to retry. An unsupported or disabled suite cannot authenticate.

The SDK owns the canonical encoding, fingerprint domain and proof parser. To update the standalone verifier, run `tools/sync-contact-verifier.sh <sdk.tgz> <release-sha512>` with the published SDK archive and its verified checksum. The server bundles the resulting ESM entry and uses its public declarations for type checking.

### Heartbeat and timeouts

Once a socket has a peer id, the server sends `{"type":"ping"}` every 10 seconds
and marks the socket not-alive. A `pong` clears the mark. If it is still unset
5 seconds later, or still unset when the next ping is due, the server closes the
socket ([`src/utils/handleInterval.ts`](src/utils/handleInterval.ts)).

Bun's own socket limits sit behind that: `idleTimeout` 60 seconds,
`maxPayloadLength` 1 MiB and `backpressureLimit` `MAX_SOCKET_BACKLOG_BYTES`
([`src/wsServer.ts`](src/wsServer.ts)). The 60-second idle timer is
the backstop for a connection that sends nothing at all; in practice the
10-second ping loop closes a dead socket first.

The ping loop starts once the socket has logged in, and a `pong` is accepted
only from a socket that holds the proof and names its own peer id
(`handlePong.ts`, `door/handleDoorMessage.ts`). A socket that has not completed the challenge therefore
cannot answer its first ping, and is closed roughly 10 to 15 seconds after
connecting.

### Enforced bounds

A frame is at most 64 KiB (`MAX_DOOR_MESSAGE_CHARS`, `src/door/protocol.ts`),
and every frame must have exactly its documented keys: a missing, extra or
mistyped field closes the sender with 1003. The door bounds are in
[Protocol 8](#protocol-8-the-words-and-pin-door).

A frame that fails validation closes the socket without an `error` frame;
`error` frames come only from a refused login. Their `error.message` is fixed
text chosen by the server, never a library's error text or a caught error
object. The close codes are:

| Code   | Reason sent                                                            | Meaning                                                                                                                              | Client retries |
| ------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------- |
| `1003` | `Unsupported signaling protocol version; this server speaks version 8` | The frame declares another `protocolVersion`, or none (only `pong` carries none)                                                     | no             |
| `1003` | `Malformed protocol-8 <message>`                                       | The frame breaks the exact protocol-8 shape for its `type`                                                                           | no             |
| `1008` | `Challenge response signature cannot be verified`                      | The signature does not verify for the socket's key                                                                                   | no             |
| `1011` | `Could not initialize WebSocket identity`, `Signaling handler failed`  | A server-side fault                                                                                                                  | yes            |
| `1013` | rate, queue, admission and authentication-deadline reasons             | A limit in "Admission and database security"                                                                                         | yes            |
| none   |                                                                        | A stale challenge, a malformed signature encoding or a verifier exception; a frame before login; an oversized frame; a handler fault | yes            |

The SDK's reconnect ladder stops on 1003, 1008 and 1010 from the server and
retries every other close. The constants are in
[`src/utils/socketAuth.ts`](src/utils/socketAuth.ts) and, for the version
mismatch, beside `SIGNALING_PROTOCOL_VERSION` in
[`src/utils/signalingProtocol.ts`](src/utils/signalingProtocol.ts).

## Authentication

The server sends a fresh 32-byte nonce on each admitted socket.

```json
{
  "type": "authChallenge",
  "challenge": "<64 lowercase hex>",
  "protocolVersion": 8
}
```

The client signs the UTF-8 bytes of `p2party-signaling-auth-v2`, one zero byte,
the UTF-8 bytes of its lowercased WebSocket URL.host (including any non-default
port), one zero byte, then the 32 raw nonce bytes. The server reconstructs these bytes using its configured `SIGNALING_HOST`.
An Ed25519 key signs them directly.

```json
{
  "type": "challenge",
  "publicKey": "<signing identity in lowercase hex>",
  "challenge": "<same 64 lowercase hex>",
  "signature": "<socket proof in lowercase hex>",
  "protocolVersion": 8
}
```

After proof, the server derives the peer id and charges the identity's socket
budget (`MAX_CONNECTIONS_PER_IDENTITY`). Nothing is written to the database.
It replies with

```json
{
  "type": "challenge",
  "peerId": "<derived uuid>",
  "challengeId": "<fresh uuid>",
  "protocolVersion": 8
}
```

The heartbeat starts on verified sockets.

The `challengeId` is the socket's session: a door's open proof binds it, and
the door tables name it (`holderSocket`, `arrivalSocket`). Several sockets may
share one key; none replaces another.

### Shutdown

On SIGTERM or SIGINT a worker stops accepting connections and closes its
sockets with retryable code 1012 in 20 batches spread over
`SHUTDOWN_STAGGER_MS` (half a second), so their clients do not reconnect to
the other workers all at once. The doors its sockets held enter their grace;
a worker that dies without closing them stops renewing their rows, and they
enter the grace within 35 s. All of it is bounded by `SHUTDOWN_DEADLINE_MS`
(5 seconds, within systemd's default stop timeout).

A bounded FIFO orders frames on each connection.
Each socket retains at most 64 queued signaling frames and at most 768 KiB of
their serialized bytes, one frame at 512 KiB beside 64 at 4 KiB; exceeding either bound closes it with overload
code `1013`. All of a worker's sockets together may queue
`MAX_QUEUED_INBOUND_BYTES` (128 MiB). Past that total, the fair share is the
limit divided by the number of sockets with frames queued, and every socket
holding more than its share stops being read, so its client meets TCP
backpressure; the socket whose frame happened to cross the limit is not
singled out. A socket at or below its share is never stopped or closed by
this budget. Stopped sockets are read again once the total is back to half;
one whose 10-second grace ends while the total is still over and it is
still over its share is closed with `1013`, otherwise it is read again. With
n sockets holding frames the share is 128 MiB / n: eight flooders that fill
the budget are stopped at 16 MiB each, and an honest socket with a few KiB
queued beside them goes on. One source can hold only as many sockets as the
admission limits let it open, 32 an address (`MAX_CONNECTIONS_PER_IP`), 85 a
/24 or /48 and 255 a /16 or /32 per origin pool
(`MAX_SHARE_PERCENT_PER_AGGREGATE`, `MAX_SHARE_PERCENT_PER_COARSE_PREFIX`),
each at most 768 KiB: 24 MiB from one address, 64 MiB from one aggregate and
191 MiB from one coarse prefix, everything over each socket's share stopped
and, past the grace, closed. What honest sockets pay: with every socket of a
full table holding frames the share is 77 KiB, so an honest socket that
queued large door frames in a stall may be stopped as well, and is closed
only if it is still over its share when its grace ends. This explicit FIFO is required because Bun accepts asynchronous
WebSocket message handlers but does not promise per-socket await ordering.
Only an exact `pong` from a logged-in socket naming its own peer id
bypasses that FIFO.

## Protocol 8: the words-and-PIN door

A one room is kept by its members. Its optional words-and-PIN door is held by one member's signaling socket. The server relays a PIN handshake between the holder and each arrival. It keeps no member list, and no locator in any table or log. The door itself and its knocks live in three UNLOGGED PostgreSQL tables, under a daily HMAC of the locator ([What the server stores](#what-the-server-stores)). An arrival the door admitted is remembered only by its own worker, with its socket. The design note and wire specification is `research/plans/2026-12-02/08-one-room-spec.md`, sections 2, 3 and 5, in the project's research notes. The owner moved the door state from worker memory into the database on 5 December. The spec still describes the in-memory design.

Every socket speaks protocol 8; protocol 7 and its room mesh were removed at the site's cutover. Login, `ping`, `pong` and the relay frames keep their protocol-7 shapes with `protocolVersion: 8`. Login writes nothing to PostgreSQL. The socket's identity is its key, and several sockets may share one key up to `MAX_CONNECTIONS_PER_IDENTITY`. Byte fields are unpadded base64url. The locator is 128 hex digits.

| Frame                      | Direction           | Fields                                                                                       |
| -------------------------- | ------------------- | -------------------------------------------------------------------------------------------- |
| `doorOpen`                 | holder → server     | `requestId` (UUIDv4), `locator`, `doorKey` (Ed25519, 32 B), `proof` (64 B), `replace?: true` |
| `doorOpened` / `doorHeld`  | server → holder     | `requestId`, `locator`; `doorHeld` adds the key that holds the door, `doorKey`               |
| `doorRefused`              | server → holder     | `requestId`, `locator`, `reason`: `proof` or `limit`                                         |
| `doorReplaced`             | server → old holder | `locator`, `doorKey`: the key that took the door                                             |
| `doorClose` / `doorClosed` | holder ↔ server     | `requestId`, `locator`                                                                       |
| `doorKnock`                | arrival → server    | `knockId` (16 B), `locator`                                                                  |
| `doorKnocked`              | server → holder     | `knockId`, `locator`                                                                         |
| `doorAccept`               | holder → server     | `knockId`: the PIN handshake succeeded; not forwarded                                        |
| `doorAbsent` / `doorBusy`  | server → arrival    | `knockId`, `retryAfterSeconds`                                                               |
| `doorFrame`                | either end, relayed | `knockId`, `seq` (0–63, in order from 0), `data` (1 B to 16 KiB)                             |
| `doorEnd`                  | either end, relayed | `knockId`, `reason`: `done`, `refused`, `busy` or `gone`                                     |

`proof` is the door key's Ed25519 signature over `"p2party/door-open/v1\0" ‖ host ‖ "\0" ‖ challengeId ‖ "\0" ‖ locator ‖ "\0" ‖ requestId` in UTF-8. `host` is `SIGNALING_HOST` and `challengeId` comes from this socket's login answer. A proof that does not verify gets `doorRefused {proof}`. It is verified by libsodium (`crypto_sign_verify_detached`, the instance the login proof uses), not by Bun's native Ed25519: on 5 December 2026 Bun's accepted a forged proof under a small-order door key, which libsodium refuses, as it refuses a small-order or non-canonical R and a non-canonical S (`tests/door/doorMode.throwaway.test.ts`).

- **Registration.** A free locator is registered. The table's unique key settles any race between registrations. A door held under another key gets `doorHeld` with that key. A door held under the same key gets `doorHeld` too, unless the request carries `replace`. In that case the door moves to a new instance and the old holder receives `doorReplaced`. A losing registration changes nothing. A socket holds at most 16 doors. The 17th gets `doorRefused {limit}`.
- **`replace` and membership.** The server cannot know who is in the room. The proof shows only that the socket holds the door key, and a member the room removed keeps that key until the room turns the door on again with a new key and new words. So a `replace` from any socket that proves the key succeeds. The server guarantees two things. First, the holder it displaced always receives `doorReplaced`, naming the key that took the door: on its own worker, through the sibling link, or through the database from another host, even when the replacing socket closes during its registration (the door then enters its grace under the key). Second, a socket that closed before its registration was written registers nothing and displaces nobody. A holder that receives `doorReplaced` without having passed the door on (`door-pass`) should treat it as a squat. The SDK rotates the door's key and words on every removal, and that rotation is the real fix (security review of 5 December 2026, finding 3).
- **UTC midnight.** A door's row is keyed by its tag of the day, and the tag changes at 00:00 UTC. In the last 10 minutes of each day the holder's worker registers the next day's tag of every door it holds, in batches of up to 1,000 rows per statement, under the door's own instance. A door opened in those 10 minutes is carried before its `doorOpened`, and so is a door whose registration was written as the day turned: it is carried into the new day and moved there before its `doorOpened`, not at the next heartbeat (security review of 6 December 2026, L2). From then on another key's `doorOpen` on the next day's tag gets `doorHeld`, so the door is never free at the turn of the day. At midnight the holder keeps the same instance with its knocks. A knock computed with either day's tag reaches the same holder, and the previous day's row stays for one more minute for knocks read just before midnight. A door whose worker missed the whole window, or whose rows were lost in a database crash, is registered again at the next heartbeat. That is also one batched statement, so a crash that empties every door is repaired in one round trip (security review of 5 December 2026, finding 1). A heartbeat or carry that fails is reported in the worker's log as a count by error code, at most once a minute, with no door named.
- **The door clock.** Every worker's door days follow PostgreSQL's clock, not its own: a worker reads `clock_timestamp()` when door mode starts and every minute, and moves its clock onto it by the midpoint of the round trip ([`src/door/clock.ts`](src/door/clock.ts)). The day of every tag, the carry window and the sweep's cut-off come from that clock, so a worker whose clock runs minutes or a day off neither computes the next day's tags early nor sweeps the previous day's rows while other workers still knock with them, which would have freed those tags for another key (security review of 6 December 2026, L1).
- **Grace.** When the holder's socket closes, the door's key is kept for 120 s. A worker that dies stops renewing its doors' rows every 5 s, so its doors enter the same grace within 35 s. During the grace only the same key opens the door, with or without `replace`, and knocks get `doorAbsent`. Within 5 s after the grace the next sweep deletes the row. `doorClose` deletes it at once.
- **Knocks.** A knock is recorded against the door instance it read. The holder's worker delivers it only if its holder still holds that instance, so a knock that crossed a handoff gets `doorAbsent`. A knock lasts until `doorEnd`, until either socket closes (the other end gets `doorEnd {gone}`), or for 60 s. Each end may send 64 frames and 256 KiB. A frame out of order or past a bound ends the knock for both ends with `gone`. The server forwards `data` unread.
- **Online-guess limits.** A source (an IPv4 address or an IPv6 /64) may knock 10 times a minute, and its /24 or /48 60 times, at any doors. Charges are kept per door. After 3 charged knocks at one door in 10 minutes, a source with n charges there waits 500 ms × 2^(n−3), up to 5 minutes, after its last knock or charge before each knock at that door. Its /24 or /48 meets the same backoff at that door, its charges counted like one source's, so a /48 that hands each knock to a fresh /64 is worth one source there, not 65,536. A charge costs the source at the door it failed at and nowhere else: a hostile holder that refuses every PIN slows an honest source at its own door only, and repeated failures by one network do not slow arrivals from other networks (security review of 6 December 2026, L3 and M4). The door is named in these tables by an HMAC of its locator under a key drawn per process, which no table or log holds. A door takes 4 knocks at once and 30 a minute. Of its 4 open knocks, one /24 or /48 may hold one at a time; another knock from it gets `doorBusy` with `retryAfterSeconds: 2`. Past any of these limits the knock gets `doorBusy`. No door, or one in its grace, gives `doorAbsent` with `retryAfterSeconds: 30`.
- **Which knocks are charged.** A knock is charged as a refusal against its source only when it reached a holder, ended without the holder's acceptance (`doorAccept`, or the holder's own `doorEnd {done}`), and ended on the arrival's account. Acceptance is a conditional update of the knock's row, keyed by the door instance.
  - Charged: the holder refuses the PIN (`doorEnd {refused}`); the arrival ends the knock with any reason, including an unaccepted `done`; the arrival closes its socket; the arrival breaks the frame order or bounds; the knock times out after the holder sent at least one frame, or without the arrival ever sending one, which held one of the door's slots for a minute with no answer (security review of 6 December 2026, M4).
  - Not charged: the knock never reached a holder; the holder ends it with `busy` or `gone`; the holder's socket closes; the holder's door closes, moves or is taken over; the holder's worker is lost; the knock times out after the arrival sent its side of the handshake and the holder never answered. An accepted knock is never charged.
  - The charge lands at once, before the source's next knock can be admitted, and is given back if the knock's row shows the holder had accepted it (security review of 5 December 2026, finding 12).
- **`doorBusy` is not an answer about the door.** A source past its own limits gets `doorBusy` before the server looks for the door, so `doorBusy` says "wait", never "the door is here" or "it is not". An arrival waits `retryAfterSeconds` and knocks at the same instance again. It moves to the next-ranked instance only on `doorAbsent`. Falling through on `busy` or `gone` would hand an arrival to whoever holds the locator at a lower rank, a squatter included (finding 2; `tests/door/doorMode.throwaway.test.ts`). What it costs to make a door answer `busy` to honest arrivals:
  - Abandoned handshakes are charged, so a source settles at about one knock a minute (10 refusals in the window, about 61 s apart). Each such knock holds one of the door's slots for at most 60 s, and one of the holder's 2 handshakes in flight for at most 30 s (SDK).
  - Before this review a /48 escaped the backoff by handing each knock to a fresh /64, and one network could fill all 4 slots. Now its charges at a door are counted at the /48 too, like one source's, and it holds one slot at a time. A knock that sits on a slot for the full minute without a frame is charged as well (6 December, M4). Holding the holder's 2 handshakes needs two networks (/24s or /48s), and holding the server's 4 slots needs four, each paying that door's backoff continuously; arrivals from any other network are not slowed by it.
  - The holder's busy answers no longer charge honest arrivals, so they do not back off.
  - The holder's own window of 30 refusals per 5 minutes (SDK, `doorEnd {busy}`) caps the guesses at a door. Spending it makes the door answer `busy` for the rest of the window, and the owner kept that trade-off on 5 December.
- **Relay grants.** The server checks eligibility at every relay request, and again before it issues a grant. An arrival may draw on door relay grants while its knock is open after the holder's `doorAccept`, as long as the door keeps the instance the knock read, and the door's holder may while one of its doors has such a knock. A door is a locator, a key and a proof, tied to no room, so holding one earns nothing until somebody is entering through it (security review of 6 December 2026, H1); the SDK's holder never asks. When that knock ends with `done` while the door still has that instance, the arrival is admitted. Its socket may then draw on the grants for as long as it stays open, whatever becomes of the door: a one-use link's door closes as soon as it admitted its guest, and the guest's link may still run over the relay. The arrival's socket and its admission are the proof. The admission lives in the memory of the arrival's worker with the socket, no table holds it, and it ends when the socket closes; another socket of the same key starts with nothing. A close, a handoff or a takeover changes or removes the door's instance: the holder that lost it and the knocks still open under it lose their eligibility, and arrivals already admitted keep theirs. The turn of the day changes nothing, because the carried row keeps the instance. Any other socket is refused `invalid_account` before the grants are reached. An arrival whose knock is pending, refused, abandoned or ended without the holder's acceptance gets nothing, and so does a holder nobody is entering. An arrival may ask as soon as its holder accepts, before the acceptance is recorded, so a socket with a knock still open that is not yet eligible is asked again every 100 ms for up to 2 s before it is refused.
- **Grant budgets and accounts.** Door grants are counted per source: 4 an hour for an IPv4 address or an IPv6 /64, and 8 for its /24 or /48, whatever socket, login or signing key asks (security review of 6 December 2026, H1), and in the same budget as the address's grants on the HTTPS path: one limiter in the issuer counts both ([`src/relay/sourceGrants.ts`](src/relay/sourceGrants.ts)). Before, each socket had its own budget, so every reconnection got a fresh one, and 13 sockets from one address took the operator's whole relay. One person with the words and the PIN still cannot use up what arrivals from other networks need (finding 12), and an admitted arrival that stays on the relay renews its grant within its source's budget. Each grant lasts 900 s and counts for its hour even when returned early. A grant belongs to the socket it was issued over: when that socket closes, its worker returns it with its credential, as a client would, so coturn ends its allocations at once and the row records the return. The operator's capacity is guarded, as for every account, by the work puzzle, whose difficulty grows with the grants in use. The worker asks under an account of the socket's own, an Ed25519 key it draws when the socket first asks and keeps in memory only, so a grant row in `p2party_relay.grants`, a logged table, holds SHA-512 of a key nothing else knows. No table maps it to a door, a tag, a locator or an address, so a backup or a replica of the grant table links no grant to any room or network (finding 4); the per-source counts live only in the issuer's memory. A grant's allocation may reach any public address that is not the relay's own; limiting it to the address the grant is meant for needs a change to the project's coturn build and is not made yet ([relay peers](deploy/README.md)). An UNLOGGED table for door grants was the alternative. It would have split the operator's capacity count and the grant return path over two tables, and crash recovery would have emptied the count while coturn still honoured the grants it had issued.
- **Where door grants come from.** The worker that holds the socket decides whether it may draw a grant, as above; the operator's grant issuer issues it, through the same HTTPS account path every visitor uses ([`src/door/relayIssuer.ts`](src/door/relayIssuer.ts)). A server that runs the relay role itself calls its issuer in process. The relay role runs in one process, and the hosted operator runs it on its TURN host, so there the signaling workers set `P2PARTY_RELAY_ISSUER` to the relay host's issuer on the private network, such as `http://10.0.0.3:5942`, with `P2PARTY_ORIGIN` the same origin as the relay host's, which the account proofs bind. A server of another origin, such as a staging server beside the operator's own, sets `P2PARTY_RELAY_ISSUER_ORIGIN` to the relay host's origin instead; it defaults to `P2PARTY_ORIGIN`, and is refused without `P2PARTY_RELAY_ISSUER`. Each request names that origin's host and carries the socket's address in `X-Real-IP` (an IPv6 /64 as its first address); the relay host trusts it only from the addresses in its `TRUSTED_PROXY_ADDRESSES`, as it does its proxy's. The relay host must accept Ed25519 accounts, which it does unless `SIGNALING_IDENTITY_SUITES` leaves Ed25519 out. Nothing else is shared: no secret beyond what a visitor uses, and no new service. When the issuer cannot be reached, the socket is answered `relay_busy` with a retry time.
- **Limits are counted in worker memory.** Per-source counts of knocks sit on the socket's worker, as the 0.12.0 admission limits do; door grants are counted by the issuer, a single process, so their counts are whole wherever the socket is. On the hosted deployment Caddy places each /24 or /48 on one worker port (`SIGNALING_PORT_PER_WORKER=true`), so a source's counts and its aggregate's are whole there. On a shared port the per-minute and per-hour counts are divided by the workers, as every per-source limit is, and charges are counted by the worker that saw them. Across several hosts of one origin, a source's counts are per host, so a source gets at most the number of hosts times its budget. This is acceptable because the caps that protect a PIN do not depend on placement. The per-door limits are counted on the holder's worker, which every knock for that door reaches wherever it arrives, and the holder's own window is in the holder's browser. Both are whole for each door. An UNLOGGED counter table would add a write per knock and keep IP-derived buckets in the database.

**Several workers and hosts.** The door table is the one authority. A knock reads the door's row and goes to the holder's worker as `["K", knockId, tag, instance]`. That worker turns the knock away (`["N", …]`) unless its holder holds that instance. Frames and ends follow as `["F", …]` and `["X", …]`, and a takeover tells the old holder's worker `["R", instance]`. A sibling on the same host gets these over the Unix-socket link. Any other worker gets them as `DoorSignal` rows and a `NOTIFY` on its own channel, `door_<SERVER_ID>`, committed asynchronously and drained in order. Every worker and host sharing the database must hold the same `DOOR_TAG_SECRET`.

**Instances.** The client chooses the instance. It ranks the signal-role entries of the signed directory by `SHA-512("p2party/pick-for-room/v1\0" ‖ locator ‖ origin ‖ "\0" ‖ operator key)`, highest first. The holder opens at rank 0, and arrivals knock at ranks 0 to 2. A holder whose instance dies reopens at the next rank with the same door key, and that instance accepts it at once. [`tests/door/pickForRoom.ts`](tests/door/pickForRoom.ts) is the reference implementation and pins vectors for the SDK.

## Client compatibility

This build speaks protocol version 8 only, in the exact shapes above. There is
no negotiation and no fallback for an older or newer client. A frame carrying
any other `protocolVersion`, or none, closes the socket with code `1003` and
the reason `Unsupported signaling protocol version; this server speaks
version 8`, before anything else about it is checked, so a client of another
version (SDK 0.23.0 and earlier speak 7) learns that is the cause. The reason
names only the server's version.

## What the server stores

Signaling keeps door mode's three UNLOGGED tables and nothing else; the
protocol-7 tables (`Peer`, `Room`, their membership, `PendingSignal`,
`Worker`, `IdentityCount`, `CreationWindow`, `Challenge`) are dropped by the
migration `20261207000000_retire_signaling_v7`. The schema is
[`prisma/migrations`](prisma/migrations); Prisma is the migration runner only.

- **Door mode's three UNLOGGED tables** (`prisma/migrations/20261206000000_door_tables` and `20261206000100_door_lineage`,
  [`src/door/store.ts`](src/door/store.ts)). PostgreSQL writes them to no WAL, so no replica, WAL archive or base backup holds them, and crash recovery empties them. `pg_dump` copies their rows unless it is given `--no-unlogged-table-data`, which every dump of this database must pass ([backups](deploy/README.md#database-backups)). None holds a locator: a door is keyed by `locatorTag`, HMAC-SHA-512 of the locator under `HKDF-SHA-512(DOOR_TAG_SECRET, "p2party/door-tag/v1", "day\0" ‖ UTC day)`, which changes at every UTC midnight. Rows of an earlier day match no tag and are swept a minute after midnight. The day keys are not a forward-secret ratchet. Every worker and host must derive the same day key, and all they share apart from the database is `DOOR_TAG_SECRET`, a static value from the vault that every host's environment file holds and every starting worker reads. Anyone who can read that value can run a ratchet forward from its start, so erasing old day keys in memory would add nothing. Real forward secrecy would need a mutable key that every host advances in step, that no vault, environment file or database keeps, and that a rebuilt host copies from a live one, and the hosts share no channel for that but the database. Past tags are protected instead by living only in these UNLOGGED tables for a day, and by no logged table holding a door-derived value (`src/door/tags.ts`).
  - **`Door`**: `locatorTag`, `day`, `instanceId` (new at every registration that opens or takes over a door; unique per day, since the next day's row carried before midnight shares it), `holderWorker` and `holderHost`, `holderSocket` (the holder's socket session, null in the grace), the door `key`, `since`, `seenAt` (renewed every 5 s by the holder's worker) and `graceUntil`. A takeover, a grace and a close act on both rows of an instance at once.
  - **`DoorKnock`**: `knockId`, `locatorTag`, `instanceId`, the arrival's worker and socket session, `state` (`open` or `accepted`) and `expiresAt`, for at most 60 s.
  - **`DoorSignal`**: knocks and frames queued for a worker on another host, deleted when it drains them, at the latest after 60 s.

  Every worker sweeps the three every 5 s. An arrival a door admitted is in no table: its worker remembers the admission with the arrival's socket and forgets it when the socket closes ([Protocol 8](#protocol-8-the-words-and-pin-door), "Relay grants"). Set `DOOR_TAG_SECRET` (at least 32 bytes) to the same value on every worker and host. Without it the signaling role refuses to start.

  A door session's relay grants add rows to `p2party_relay.grants` (a logged table) under an account that is SHA-512 of a per-socket key held only in worker memory. They name no door and no address; the per-source grant counts are in the issuer's memory only ([Protocol 8](#protocol-8-the-words-and-pin-door), "Grant budgets and accounts").

## Deployment

[`deploy/`](deploy/README.md) provisions and updates the reference deployment. None of it is
required to run the server; a self-hoster needs only Bun, Postgres, and a TLS
terminator in front. The reference deployment's TLS policy, its client
requirements and its rollout are in [Public TLS](deploy/README.md#public-tls).

[`deploy/terraform`](deploy/terraform) (Hetzner Cloud + Cloudflare) declares
four servers on one private `10.231.0.0/24` network — PostgreSQL, coturn,
signaling behind Caddy, and a WireGuard gateway — with per-host firewalls
(Postgres accepts 5432 and SSH from the subnet only), a shared egress allowlist,
and the DNS records for the signaling, TURN and STUN names. Run it through
`deploy/tf`, which loads credentials from `deploy/.env`.

[`deploy/ansible`](deploy/ansible) configures those hosts
(`playbooks/site.yml`) and ships releases (`playbooks/deploy.yml`, wrapped by
`deploy/deploy.sh`). Every playbook first requires, on the control machine
and before contacting any host, the ansible-core the playbooks were tested with
and the Bun `package.json` pins. A deploy then builds `p2party_linux_x64` from
this repo with `bun run build:linux`, on the control machine, and refuses to
continue unless the binary exists and its build record matches it and names
that Bun, and unless the signaling host's own Bun is that pin, all before it
changes anything on a host. While the old release keeps serving, it installs
the audited manifest and frozen lockfile into isolated migration tooling,
copies the schema and migrations, stages the new binary (byte for byte the one
built), environment file and units, and validates a candidate
Caddy configuration; a failure there leaves production untouched. Only then does
it stop and disable every signaling worker, run the Prisma CLI on the host and,
if that errors, end the play with the recovery steps (deploy/README.md, "A
failed or interrupted migration"), Prisma's output in a root-only log, the
workers stopped and the previous binary in place. After the migration it
installs the staged files, narrows the Caddy upstream list, enables and starts
the workers, verifies the version, protocol version and per-process `serverId`
on every instance directly, retires obsolete units, and only then checks that
public Caddy answers with one of those exact `serverId`s.
[`tests/deploy.contract.test.ts`](tests/deploy.contract.test.ts) pins that
ordering.

Systemd therefore never starts a binary against a schema it was not built for
during a deploy: the old binary is stopped and disabled before the schema
changes, and the new one is installed only after. From the stop until the new
binary is installed, and after a failure in between, a marker file makes
`initial-setup.yml` refuse to start a unit. The binary also refuses by itself.
Before opening its listener it reads the migration history on its own
connection, within 8 seconds, and exits with one `p2party: refusing to start`
line, naming what it found and what to run, when the database does not answer
or cannot be reached, is empty, lacks a migration the build ships, has one it
does not ship, or holds a failed migration; systemd retries after 5 seconds while the refusal persists. It then opens its door channel, within 10 seconds. A 0.1.4 binary has no such check; never
start one on a database past its own newest migration.

Production sets `signaling_ports: [3001]`, one service, with
`signaling_workers: 3` processes on that port (see "Several workers"). Where
several workers share a database, stop every worker of an older release before the first
worker of this release starts, as the schema check requires anyway. Caddy terminates TLS, proxies the WebSocket, sets HSTS and a
content-security policy, and logs with client IPs masked to /24 and /48.
Request URIs, headers and the duplicate raw `client_ip` field are removed from
access logs and from Caddy's default logger, which records upstream errors, so
the public-key query parameter is retained in neither. The STUN host answers
address lookups. Its Ansible playbook configures coturn in `stun-only` mode,
disables traffic logging and verifies that a browser can discover its public
address. When an operator enables the relay role, signed-in clients can request,
redeem and return limited TURN grants through signaling frames. Sponsored seats
use the invitation operator’s HTTPS grant endpoint. [STUN and relay deployment](deploy/README.md)

Both playbooks that provision the signaling host install a journald drop-in
(`templates/journald-retention.conf.j2`, `MaxRetentionSec=7day` and
`MaxFileSec=1day`) and restart journald. journald deletes only archived journal
files, and the active file is archived at least daily, so a journal entry is
kept for about eight days at most. The drop-in applies to every unit on the
host, not only the workers and Caddy. Caddy's access log is not in the journal:
it is a file under `/var/log/caddy` kept for `logging.log_retention_days` days
(14 by default, 30 in the production group variables). Nothing in this
repository configures rsyslog: if the host also copies the journal into syslog
files, their retention follows that host's logrotate settings, is not covered
by this change, and must be checked on the host.

A rendered configuration is checked before it replaces a running one, and a
failed check fails the play with the running service untouched. Caddyfiles go
through `caddy validate` (a candidate file in `deploy.yml`, the template's
`validate` in `initial-setup.yml`). Validation runs as root and opens every log
file the Caddyfile names, so the playbooks create those files owned by the
`caddy` user before validating and enforce that ownership again afterwards.
coturn has no configuration check mode, so `setup-coturn.yml` renders a
candidate and asserts that it has no unrendered template text, a shared secret
of at least 32 characters, a realm, positive quotas, bandwidth limits and
allocation lifetime, and that it logs nowhere, before installing it; the
candidate, which holds the secret, is removed whether or not the checks pass.
The playbook also fails, naming the flag, if the coturn unit or
`/etc/default/coturn` passes `-l`/`--log-file`, `--syslog`, `-n` or a `-c`
other than `/etc/turnserver.conf`, any of which would override the template.

### STUN address discovery

The coturn host runs with `stun-only`. It answers address lookups. The signaling workers relay the PIN handshake of a door, and the blind stores exchange padded introduction records. Room messages, attachments and voice use WebRTC channels between participating browsers. Networks that block every such path cannot complete the connection. [Coturn configuration](https://github.com/coturn/coturn/blob/master/examples/etc/turnserver.conf) · [ICE, RFC 8445](https://www.rfc-editor.org/rfc/rfc8445)

## Privacy boundary

The signaling server sees each client's signing algorithm and public key at
login, and its address. For a room whose door is on, it sees the holder's
address and online times, the door's locator while it relays (it keeps only a
daily HMAC of it), each arrival's address and time, the outcome of each PIN
handshake and the sizes and timing of its frames, never their content. It
keeps no member list and sees no member who entered by another door. What
each party learns is tabled in `research/plans/2026-12-02/08-one-room-spec.md`,
section 9.

Its operator logs name a peer only by an eight-hex-digit tag: an HMAC of the
peer id under a key drawn at each process start and never stored. A tag links
log lines within one process lifetime; it is not the peer id or public key. A
caught error is logged by its class and, for a database error, its code, never
its message or fields: a Prisma error's message can quote the query's
arguments. No log line names a locator or a door tag. Refusals the server
raises itself log their fixed sentence.

It does not see application message or file content. No frame type carries an
application payload and no handler forwards one: messages and files travel over
the peers' DataChannels, end-to-end encrypted by
[`p2party-js`](https://github.com/p2party/p2party-js).

Private groups can use a separate
blind rendezvous service to exchange encrypted introductions. Both hosted
stores currently have one operator, who can observe connection addresses and
timing. A hosted private group can share one revocable link across admissions and host changes. Each guest gets a separate sponsored checkout. Peers carry the conversation after they connect. An independent
security audit remains outstanding. [Blind rendezvous](deploy/rendezvous/README.md)

## Partial file storage and transfer relays

Select `swarm` in the same `P2PARTY_ROLES` list as any other roles on this instance. Set `P2PARTY_SWARM_CONFIG` to a private JSON file. The data directory holds SQLite state and the operator's signing and routing keys. Keep the directory across restarts. Two operators need distinct keys and disks. The example runs the storage service for one operator.

```json
{
  "origin": "https://pieces-a.example",
  "directory": "/srv/p2party/swarm",
  "clients": ["https://share.example"],
  "storage": {
    "admission": "<replace with 32 random bytes encoded as base64url>",
    "storageBytes": 12000000000,
    "slots": 8,
    "uploadBytesPerSecond": 4194304,
    "downloadBytesPerSecond": 4194304
  }
}
```

The operator configuration expresses disk space and rates in bytes. At admission each operator reserves one 2 MiB piece per stripe, including the final padded stripe. Pledging a full-sized 10 GB transfer requires 5,001,707,520 bytes of piece capacity on **each** host, plus filesystem and SQLite overhead. Set the quota below available disk space to leave room for the database and WAL. Upload bandwidth is the operator's outgoing traffic. There is no reserved download allocation. A signed receipt binds the manifest, bytes, operator and expiry. Each helper receives a limited assignment when it volunteers.

To combine services, add the corresponding fields to the same JSON file. To separate what the operators learn, put the following services under different administrations. The local demonstration runs each role as its own process.

| Field          | Configuration and responsibility                                                                                                                                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `forward`      | `admission`, `targets` mapping an alias to the next gateway origin, `grantBytes`, `hourlyBytes`, `grantSeconds`, `slots` and `bytesPerSecond`. This hop sees the connecting address and padded traffic.                                                             |
| `gateway`      | `targets` is an allowlist of upstream HTTPS origins. An intermediate gateway may target another gateway. An exit may target storage and the mailbox. Get the public HPKE configuration from `/service/swarm/v1/gateway-key` and pin it in the client configuration. |
| `issuer`       | `admission` and `ticketsPerHour` govern blind introduction tickets. The key is stable across restarts. Obtain its public part at `/service/swarm/v1/issuer-key`.                                                                                                    |
| `mailbox`      | Set `issuer` to the canonical issuer origin, `origin` to this mailbox and `key` to the pinned public ticket key. Fixed-size encrypted offers and answers expire after two minutes.                                                                                  |
| `metricsToken` | Optional private capability for aggregate byte and request counters at `/service/swarm/v1/metrics`. Counts reset on process restart.                                                                                                                                |

Serve a public `/swarm-config.json` on the application origin. The local launcher generates a working example. Its `operators` list pairs each origin with its public key from `/service/swarm/v1/operator`. Each `routes` entry has a `forwarder` (origin, shared relay admission and alias) and an ordered array of `hops` (gateway origin and pinned public key). The `introductions` field has the ticket policy and pilot ticket admission. Keep storage upload credentials, TURN seats, operator private keys and metrics tokens out of this public file. A user who chooses direct storage contact exposes their network address to those operators.

For TURN bulk service, set `P2PARTY_TURN_PROFILE=bulk` on the ordinary relay role. Set its `P2PARTY_BULK_TURN_` options for `GRANT_SECONDS`, `BYTES_PER_SECOND`, `CAPACITY_BYTES_PER_SECOND`, `ALLOCATIONS`, `ACCOUNT_GRANTS_PER_HOUR`, `SOURCE_GRANTS_PER_HOUR` and `AGGREGATE_GRANTS_PER_HOUR` as appropriate. The advertised admission and coturn limits use the same configuration. A browser can authorize seats on two operators so that a replacement relay path can connect before the previous grant is returned.

## Security

See [SECURITY.md](SECURITY.md) for private vulnerability reporting. Protocol
changes should include adversarial tests and must preserve exact version and
socket-identity binding.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.
Participation is governed by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## License

Apache License 2.0. See [LICENSE.md](LICENSE.md).
