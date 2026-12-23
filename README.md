# p2party-server

**Signaling, introductions and relay access for peer-to-peer WebRTC rooms.** A browser can find a room by its words and PIN, or use a private link to meet another member. The server carries admission messages. Members keep the signed roster and encrypt the room’s text and files for each recipient.

[Run locally](#run-a-local-signaling-server) · [Interfaces](#interfaces) · [Operator reference](OPERATOR.md) · [Deployment](deploy/README.md) · [Browser SDK](https://github.com/p2party/p2party-js)

## Choose an operator role

| Role        | What it provides                                                                                                                                          |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `signal`    | Protocol-8 WebSocket doors for words-and-PIN admissions and the fallback path for invitation links. PostgreSQL coordinates workers holding the same door. |
| `introduce` | Sponsored two-peer bookings, signed discovery stores and [encrypted text feeds](deploy/rendezvous/README.md#offline-room-text) for offline pickup.        |
| `lookup`    | Publishes the operator's STUN endpoints. A browser can ask a STUN service which address it sees.                                                          |
| `relay`     | Advertises TURN service and issues short-lived, resource-limited grants for eligible connections. The TURN service carries encrypted packets.             |
| `ledger`    | Testnet wallet RPC, transaction verification and receipt history. A room operator can run signaling and introductions independently of the ledger.        |

Select roles with `P2PARTY_ROLES`. A public deployment advertises its endpoints and operator key in a signed descriptor. Two store keys on the same operator’s hosts share an administrative boundary. The introduction gateway can observe the addresses and timing of a booking. [Directory configuration](OPERATOR.md#operator-directory) · [Introduction operator](deploy/rendezvous/README.md) · [Privacy boundary](OPERATOR.md#privacy-boundary)

## Run a local signaling server

Use Bun 1.4.5 and PostgreSQL 14 or newer. In a fresh checkout, create a disposable PostgreSQL database owned by your development user. The example environment file documents a Docker command for a local instance. The connection string below matches that example. Substitute your own local database credentials if they differ.

```sh
bun install --frozen-lockfile
```

From the same terminal, start one signal worker. Generate a fresh door-tag secret for this local run. A deployed cluster needs the same persistent secret on all of its workers.

```sh
export DATABASE_URL='postgresql://p2party:password@localhost:5432/p2party?schema=public&sslmode=disable'
export SIGNALING_HOST=localhost:3001
export P2PARTY_ROLES=signal
export SIGNALING_BIND_HOST=127.0.0.1
export DOOR_TAG_SECRET="$(openssl rand -hex 32)"
bun run db:generate
bun run db:migrate
bun run start
```

In a second terminal, check the listener. `GET /health` identifies the software and protocol the running worker serves. The browser connects to `ws://localhost:3001/ws` using the matching protocol and an authenticated identity.

```sh
curl -fsS http://127.0.0.1:3001/health
```

For a signed directory entry, set `P2PARTY_ORIGIN` to the canonical public HTTPS origin and give the operator a persistent state directory. The deployment guide covers TLS, TURN, database migrations, multiple workers, health checks and rollback. [Local configuration](OPERATOR.md#local-setup) · [PostgreSQL tests](OPERATOR.md#testing-against-postgresql) · [Production deployment](deploy/README.md)

## Interfaces

| Interface                              | What an integrating client does                                                                                                                |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /.well-known/p2party-server.json` | Read the signed operator descriptor, validate its origin and choose a role. The SDK's `loadDirectory` handles verification.                    |
| `GET /health`                          | Check the running version, protocol and worker identity.                                                                                       |
| `/ws`                                  | Open an authenticated WebSocket, answer the login challenge, keep the connection live, then exchange the door records supported by protocol 8. |
| `GET /service/terms`                   | Inspect an introduction operator’s terms and available booking modes before offering it to a user.                                             |
| `POST /service/text/v1`                | Submit one encrypted record for offline pickup. A validator keeps its copy until delivery is acknowledged or 24 hours pass.                    |
| `GET /service/text/v1/<after>`         | Fetch a page from the public feed, starting with cursor 0. Recipients recognize their records locally.                                         |
| `POST /service/text/v1/ack`            | Present the secret for a delivered record to remove its encrypted copy on this host.                                                           |
| `GET /service/text/v1/cleared/<after>` | Read cleared commitments so volunteer stores can remove matching copies.                                                                       |
| `POST /rpc` and `GET /rpc/health`      | Submit supported testnet JSON-RPC requests or check ledger health on a ledger-role instance.                                                   |

For a browser plugin that needs to find operators or inspect ICE routes, start with the network package. For packet types, login proofs, signaling bounds and door behavior, use the operator reference. [Network client](https://github.com/p2party/p2party-js/tree/master/packages/net) · [WebSocket API](OPERATOR.md#websocket-api) · [Authentication](OPERATOR.md#authentication) · [Protocol 8](OPERATOR.md#protocol-8-the-words-and-pin-door)

## What the server can see

The [offline text feed](deploy/rendezvous/README.md#offline-room-text) has no sender, recipient or room fields. Every reader of a validator gets its public sequence. The gateway can link a delivery acknowledgment to the uploaded record. It sees network addresses, request timing and ciphertext lengths. These can reveal connections between people, especially during quiet periods.

An operator can separately enable [PWA Web Push](deploy/rendezvous/README.md#optional-pwa-web-push). The relay sends empty notifications. It can observe the subscription endpoint, request addresses and timing.

A signaling door can associate its holder with an arrival and observe connection times. Its short-lived door records use PostgreSQL UNLOGGED tables. A STUN operator sees the address that asked for a lookup. TURN sees allocations, endpoints, timing and volume. A direct WebRTC peer learns its counterpart's address. The SDK’s fixed-size session data frames obscure exact plaintext length within a bucket. Frame counts and timing remain observable. [Stored data](OPERATOR.md#what-the-server-stores) · [Encrypted traffic and EU operator responsibilities](OPERATOR.md#encrypted-traffic-and-an-eu-operators-responsibilities) · [SDK security model](https://github.com/p2party/p2party-js/blob/master/docs/protocol-v4-security.md)

The [signaling capacity study](https://p2party.com/blog/how-many-people-one-server-holds/) reports socket memory, reconnect behavior and signaling frame throughput. For client-side admission and file transfers, see the [room benchmarks](https://github.com/p2party/p2party-js/blob/master/docs/benchmarks.md).

## Operations and development

| Task                                               | Reference                                                                                                                                                              |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Configure origins, authentication and limits       | [Origins](OPERATOR.md#origins) · [Signing identities](OPERATOR.md#signing-identities) · [Admission and database security](OPERATOR.md#admission-and-database-security) |
| Size a deployment and diagnose connection pressure | [Workers](OPERATOR.md#several-workers) · [Socket table](OPERATOR.md#socket-table) · [Slow readers](OPERATOR.md#clients-that-stop-reading)                              |
| Operate or upgrade the service                     | [Deploy](deploy/README.md) · [Health](OPERATOR.md#health-and-version) · [Shutdown](OPERATOR.md#shutdown) · [Compatibility](OPERATOR.md#client-compatibility)           |
| Integrate the optional testnet                     | [Ledger](src/ledger/README.md) · [Ledger client](clients/evm/README.md) · [RPC limits](OPERATOR.md#ledger-rpc-limits)                                                  |
| Build, test or review a change                     | [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Roadmap](ROADMAP.md) · [Security reporting](SECURITY.md) · [Apache 2.0](LICENSE.md)                     |

<details>
<summary>Operator reference by topic</summary>

- <a id="how-an-arrival-finds-a-rooms-door"></a>[How an arrival finds a room's door](OPERATOR.md#how-an-arrival-finds-a-rooms-door)
- <a id="production-and-public-testnet"></a>[Production and public testnet](OPERATOR.md#production-and-public-testnet)
- <a id="requirements"></a>[Requirements](OPERATOR.md#requirements)
- <a id="local-setup"></a>[Local setup](OPERATOR.md#local-setup)
- <a id="testing-against-postgresql"></a>[Testing against PostgreSQL](OPERATOR.md#testing-against-postgresql)
- <a id="operator-directory"></a>[Operator directory](OPERATOR.md#operator-directory)
- <a id="configuration"></a>[Configuration](OPERATOR.md#configuration)
- <a id="origins"></a>[Origins](OPERATOR.md#origins)
- <a id="admission-and-database-security"></a>[Admission and database security](OPERATOR.md#admission-and-database-security)
- <a id="several-workers"></a>[Several workers](OPERATOR.md#several-workers)
- <a id="socket-table"></a>[Socket table](OPERATOR.md#socket-table)
- <a id="clients-that-stop-reading"></a>[Clients that stop reading](OPERATOR.md#clients-that-stop-reading)
- <a id="ledger-rpc-limits"></a>[Ledger RPC limits](OPERATOR.md#ledger-rpc-limits)
- <a id="dependency-policy"></a>[Dependency policy](OPERATOR.md#dependency-policy)
- <a id="health-and-version"></a>[Health and version](OPERATOR.md#health-and-version)
- <a id="websocket-api"></a>[WebSocket API](OPERATOR.md#websocket-api)
- <a id="signing-identities"></a>[Signing identities](OPERATOR.md#signing-identities)
- <a id="heartbeat-and-timeouts"></a>[Heartbeat and timeouts](OPERATOR.md#heartbeat-and-timeouts)
- <a id="enforced-bounds"></a>[Enforced bounds](OPERATOR.md#enforced-bounds)
- <a id="authentication"></a>[Authentication](OPERATOR.md#authentication)
- <a id="shutdown"></a>[Shutdown](OPERATOR.md#shutdown)
- <a id="protocol-8-the-words-and-pin-door"></a>[Protocol 8: the words-and-PIN door](OPERATOR.md#protocol-8-the-words-and-pin-door)
- <a id="client-compatibility"></a>[Client compatibility](OPERATOR.md#client-compatibility)
- <a id="what-the-server-stores"></a>[What the server stores](OPERATOR.md#what-the-server-stores)
- <a id="deployment"></a>[Deployment](OPERATOR.md#deployment)
- <a id="stun-address-discovery"></a>[STUN address discovery](OPERATOR.md#stun-address-discovery)
- <a id="privacy-boundary"></a>[Privacy boundary](OPERATOR.md#privacy-boundary)
- <a id="security"></a>[Security](OPERATOR.md#security)
- <a id="contributing"></a>[Contributing](OPERATOR.md#contributing)
- <a id="license"></a>[License](OPERATOR.md#license)

</details>
