# Deploying p2party-server

The reference deployment uses one signaling worker, PostgreSQL, Caddy and
coturn. Copy the tracked example inventory and vault files to their ignored
operational paths, encrypt the vault, and configure SSH access before deploying.
Never commit the resulting credentials, inventory, Terraform state or logs.

For supported Ubuntu upgrades and controlled host reboots, see [Ubuntu package maintenance](ansible/fleet-maintenance.md).

The production inventory supplies the private subnet through `private_network`. Each service uses its inventory host's `private_ip`, or its `ansible_host` when SSH already uses the private address. Before changing the PostgreSQL certificate or client access rules, the playbook verifies that the database address is assigned to that host. A wrong address would prevent verified clients from reconnecting after a restart.

Run a release from a Git checkout of the server repository.

```bash
ansible-galaxy collection install -r deploy/ansible/requirements.yml
bun install --frozen-lockfile
bun run check
bun run format:check
./deploy/deploy.sh
```

The wrapper builds this repository's Linux binary, provisions verified database
TLS, then on the signaling host:

1. prepares the release while the old one keeps serving: installs migration
   tooling from this release's `package.json` and `bun.lock` (a registry
   fetch), copies the schema and migrations, stages the new binary, its
   environment and units in `/var/lib/p2party-release-staging/`, and
   validates the candidate Caddy configuration. For each configured port,
   systemd loads the staged environment and runs the staged binary's
   `--check-config` as the service account with network access isolated.
   A failure stops the deploy here. Check the workers' current health and
   the failed task. Earlier TLS provisioning may already have run;
2. writes `/var/lib/p2party-migration-failed`, then stops and disables every
   signaling worker (`p2party-signaling*.service`) before changing the schema;
3. applies pending migrations as the service account. PostgreSQL allows 10
   seconds to acquire a lock and 120 seconds for each statement. systemd
   allows 300 seconds for the full CLI run, then terminates the process group
   and kills any survivors after 10 seconds;
4. only if they succeed, installs the staged binary, environment file and
   units, removes the marker, installs the Caddy configuration, then enables and
   starts the desired workers and verifies their version through Caddy.

With several signaling hosts, a failure on one ends the play on all of them
(`any_errors_fatal`), so no migration runs while a worker anywhere still serves.
Clients are cut off from step 2 until the new workers start. The migration CLI
lives under the root-owned `/var/lib/p2party-migration-tooling` directory; it is installed from the
release's audited `package.json` and frozen `bun.lock` rather than fetched as an
independent CLI dependency tree. Its working directory remains the server
directory containing `prisma.config.ts` and `prisma/`.

The binary also checks the schema itself. Before it opens its listener it reads
Prisma's migration history, on its own connection, within 8 seconds, and exits
with one `p2party: refusing to start` line when the database does not answer,
cannot be reached, is empty, lacks a migration the build ships, has one it does
not ship, or holds a failed migration. It then opens its door channel (a
`LISTEN` on `door_<SERVER_ID>`) within 10 seconds. The service retries after
5 seconds with no fixed retry count. The deploy waits up to 28 seconds per
worker for the schema check, the door channel and the restart. The worker
pool allows 5 seconds to acquire a connection, 8 seconds per SQL statement and
10 seconds to receive its response.

Deploy the server before updating clients. Verify that every direct worker
and the public `/health` endpoint report the version in the release’s
[`package.json`](../package.json), `status: "ok"` and `protocolVersion: 8`.
The [deployment play](ansible/playbooks/deploy.yml) checks the build version
and signaling protocol. The signaling environment sets `SIGNALING_HOST` to the public
WebSocket authority from `domains.signaling`. Clients include this authority
in the login signature.

## Deploy offline text and optional Web Push

For an existing production installation, release the server first, then update the introduction workers, then upload the website. The ordinary `./deploy/deploy.sh` command above installs the canonical Linux binary. The separate `rendezvous.yml` play checks that exact binary against the installed one before updating the two validator hosts. Run the full play. A Caddy-only reload leaves the gateway workers on the previous build.

The [gateway template](ansible/templates/rendezvous.caddy.j2) already routes `/service/text/v1`, its acknowledgment endpoint and both public feeds on each host. Each host has separate limits. Upgrade all gateway workers before enabling acknowledgment in clients. The gateway initializes its tables in the existing `p2party_rendezvous` schema using the introduction login. PostgreSQL must have `fsync` enabled. No separate Prisma migration is needed for these tables. The ordinary signaling release still runs its own migration checks.

Web Push is optional. For a first installation on an existing gateway host, [generate the private settings](rendezvous/README.md#optional-pwa-web-push) once outside the checkout, set the exact website origin and operator contact, and install the file before updating the workers. From `deploy/ansible` with `ALERTS_ENV` set to the absolute path of that local file, the following command preserves any existing key file.

```bash
ansible -i inventory/production.yml --vault-password-file ./vault_pass_production.sh \
  signaling_production --become -m ansible.builtin.copy \
  -a "src=${ALERTS_ENV:?Set ALERTS_ENV} dest=/etc/p2party-rendezvous/alerts.env owner=root group=root mode=0600 force=no"
```

The optional systemd environment file is separate from the generated `introduce.env`. Keep it out of Git and website builds. If you only change `alerts.env` later, restart the gateway workers one at a time. The playbook cannot detect a change to an externally managed file. Without this file the text feeds still work, and the alerts endpoint returns 404.

After running `./deploy/deploy.sh`, run the following from the server repository root. If the previous production release used `P2PARTY_RENDEZVOUS_PUBLIC_RECEIVERS`, export the same absolute path again to preserve the paid checkout inventory.

```bash
cd deploy/ansible
export P2PARTY_RENDEZVOUS_BUILD="$PWD/builds/rendezvous-$(git rev-parse --short HEAD)"
bash ../rendezvous/build.sh "$PWD/builds/p2party_linux_x64" "$P2PARTY_RENDEZVOUS_BUILD"
ansible-playbook -i inventory/production.yml --vault-password-file ./vault_pass_production.sh playbooks/rendezvous.yml
```

Plan for a brief pause in introductions while workers switch binaries and for the [Caddy reload](#caddy-reloads-and-open-websockets). After the play, check the text and cleared feeds on both hosts at the maximum cursor so the reads return zero records. The optional key check verifies a public key without sending an alert. Replace the origins for a different installation.

```bash
bun --no-env-file -e '
for (const host of ["validator-1.p2party.com", "validator-2.p2party.com"]) {
  for (const feed of ["", "cleared/"]) {
    const response = await fetch("https://" + host + "/service/text/v1/" + feed + "9223372036854775807", {redirect: "error"})
    if (response.status !== 200 || response.headers.get("content-type") !== "application/octet-stream" || (await response.arrayBuffer()).byteLength !== 0) throw Error(host + "/" + feed)
  }
  console.log(host, "both text feeds ready")
}'

# Run only when Web Push is enabled.
bun --no-env-file -e '
const origin = "https://p2party.com"
const response = await fetch("https://validator-1.p2party.com/service/alerts/v1/key", { headers: { Origin: origin }, redirect: "error" })
if (response.status !== 200 || response.headers.get("access-control-allow-origin") !== origin || !/^[A-Za-z0-9_-]{87}$/.test((await response.json()).publicKey)) throw Error("Web Push unavailable")
console.log("Web Push key ready")'
```

## Public testnet release

Ledger validation is optional in 0.2.1. To enable P2Party Testnet 1, add these variables under `signaling_production.vars` in the private operational inventory used by both setup and release. Replace the two controller source paths with absolute paths to the reviewed files. Keep the same configuration for subsequent releases. [Public genesis](https://p2party.com/downloads/testnet-1/genesis.json) · [Grant procedure for operators](testnet/README.md) · [Native Linux build](https://github.com/p2party/libdemos/actions/runs/46044375561)

```yaml
ledger_enabled: true
ledger_chain_id: "0x09a0ffa8e6af6aeb11d26671c6c76648965d60509cc3b7a1a4b454b6ec73c760"
ledger_rpc_chain_id: 1345474644
ledger_cors_origins: ["*"]
ledger_verifier_src: "/absolute/path/to/demos-ledger-verify"
ledger_verifier_source_commit: "fc8db3f038a8f7200dd5b0b188cc5eeee9473459"
ledger_verifier_sha512: "339cc68ac5889da1429c354612e8524baf53b0a6ad178c2463baac8c207ee45707fb362c3feeff1d1b8216d603acbf44244e7a7749073a06ba59c9ef96607dda"
ledger_genesis_src: "/absolute/path/to/p2party-server/deploy/testnet/genesis.json"
ledger_genesis_sha512: "a9443fab2e12ee5ab356836a96f554f87b958c6543314e1835150fa5fae8c9a1b8946228a1e6103c5dd32eb68deb59c2887d7b9c287eb5b8c52f85707b8f5f44"
```

The native release workflow tests the shipped binary, including failure of its signature provider. The signaling CI runs its PostgreSQL, worker and wallet integration tests with both the production verifier and the previous v1 helper.

The play checks the controller files, installs them beneath root-owned, content-addressed paths in `/opt/p2party-ledger`, and exercises both signature suites as the worker. The staged binary checks its environment offline. A separate read-only database preflight checks initialization permission on a new node, or the stored chain identity and table access on an existing node. Both run before workers stop. Successful startup initializes or reopens the durable `p2party_ledger` schema. Include it in database backups. The release then checks `/rpc/health` through each worker and Caddy. Disabling the option on a subsequent release closes the routes and preserves stored history. [RPC limits and configuration](../src/ledger/README.md)

## Which Bun, and where it is checked

`package.json`'s `packageManager` is the one place the Bun version is written
(`bun@1.4.5`); CI's `setup-bun` reads it from there (`bun-version-file`), and
`group_vars/all/vars.yml` reads it into `bun.version`. Bun itself does not
enforce `packageManager` or `engines`, so `deploy.yml` requires that exact
version in three checks that run before it changes anything on any host, in
this order, and compares the staged binary afterwards:

1. **On the control machine.** `playbooks/local-preflight.yml`, the first play
   of every playbook here, requires `bun --version` on `PATH` to equal the pin,
   because `bun build --compile` embeds the Bun that runs it, and refuses a pin
   for which `bun.release_sha512` records no hashes. It also requires the
   ansible-core these playbooks were tested with: `ansible_core_tested`
   (2.22.0) or a later patch release of that minor line, below 2.23. Its tasks
   run once, on this machine only, without facts; the play also matches every
   host of the run, so a `--limit` that leaves `localhost` out does not skip
   it. It runs with `--skip-build` too.
2. **The binary's build record**, `deploy.yml`'s second play, also on this
   machine only. The build installs dependencies from the frozen lockfile before
   compiling so an older local installation cannot enter the binary. It then writes a record beside
   the binary, `builds/p2party_linux_x64.build.json`: the Bun that built it
   (the pre-flight has just required the pin), the commit, whether the tree
   had changes (`dirty`), and the binary's SHA-512. Every deploy then requires
   that the record exists and is valid JSON, matches the binary's SHA-512 and
   names the pin; a binary built by hand, rebuilt after its record, or built
   with another Bun is refused, and so is a missing or damaged record. A
   `--skip-build` deploy also requires both the recorded and current worktrees
   to be clean and their commits to match. Before provisioning, a currently
   serving package version must match the candidate binary byte for byte.
   Use a new version for changed bytes. After restart, the deploy hashes the
   installed file and each systemd worker's live executable before checking
   its health response.
3. **The signaling host runtime** comes from the pinned Linux release archive
   for the host architecture. Preparation checks its SHA-512 against the table
   below and runs the installed binary as the worker to verify its version.
   The package installer has a separate unprivileged account and cache. It
   downloads dependencies from the npm registry, the pinned `@ondemos/core` tarball
   from GitHub Releases, and Prisma's engine from `binaries.prisma.sh`. It has no database environment or credentials.

Then, in the deploy play's prepare block, after the binary is staged and before
any worker is stopped, the staged file's SHA-512 (read with `stat`, symlinks not
followed) must equal the built binary's. Root owns the staging directory and
its parent. The service account can traverse the directory and execute the
binary. systemd reads the root-only environment file before starting it.
Configuration validation checks the PostgreSQL URL and CA file, signing
authority, port and admission limits.
The check exits before opening a connection or changing the schema.

To install the pinned Bun on the signaling host, download the release zip for
its architecture from release `bun-v1.4.5` and check it before unpacking. The SHA-512 values below were recomputed from the two exact release archives after checking their SHA-256 values against `SHASUMS256.txt.asc`, whose signature is
good for "Robobun <robobun@oven.sh>", key fingerprint
`F3DCC08A8572C0749B3E18888EAB4D40A7B22B59` (checked on 2026-11-26 in an empty
keyring, with the key from <https://github.com/robobun.gpg>; `robobun` is the
account that publishes the Bun releases, and GitHub lists that key,
`8EAB4D40A7B22B59`, for it):

| Bun     | Zip                     | SHA-512                                                                                                                            |
| ------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `1.4.5` | `bun-linux-x64.zip`     | `c1973e0ad1aa564e174a878f717360f6b081ada9e146e87fa4b25ddefaa9075453953e251951fa9952392db25306ab343b6c45e9a46bce7ee4e840f2be3fe000` |
| `1.4.5` | `bun-linux-aarch64.zip` | `8ae714c3e180c5a20adbf5d08ae3b323dcd69e2a1fa7689a3762bdaf573f5f9b6f50ecd3fc8b7222d1d9a307730a013a1a497805e8f3ce43feae37ecc2c7c88f` |

Initial setup and deploy install the verified executable at
`/opt/p2party-bun/1.4.5/bin/bun`. When changing Bun, update the two archive
hashes in `group_vars/all/vars.yml` and this table. An offline site can set
`bun_release_base_url` to an archive mirror with the same directory layout.
The mirror must serve the exact signed-release bytes.

`bun.lock` is Bun's text lockfile with `lockfileVersion` 2. In a local test Bun
1.4.0 installed from it and Bun 1.3.14 refused it (`UnknownLockfileVersion`).

## Host software

Host distribution packages keep receiving vendor security updates.

- **Bun** is installed by the pinned, checksum-verified archive task shared
  by signaling setup and deployment.
- **Caddy** (signaling host): the `caddy` package from Caddy's Cloudsmith
  `stable` repository, pinned to `caddy_version` in `group_vars/all/vars.yml`
  and held there (see [Public TLS](#public-tls)). Caddy 2.11.9, the latest
  release on 2026-11-26 and still on 2026-12-05 (checksum-verified), accepts the
  rendered `templates/Caddyfile.j2` (`caddy validate`), and a silent WebSocket
  through its `reverse_proxy` block stayed open for 75 seconds on 2.11.9; 2.11.6
  introduced one-minute stall timeouts. Since 2.11.6 Caddy also answers 431 to
  request headers over 16 KiB.
- **coturn** starts with Ubuntu's package at first boot. The setup playbook builds
  upstream 4.19.2 as a native package for the host's Ubuntu release, from that
  release's own coturn packaging: `deploy/coturn/build-deb.sh` pins the
  packaging of Ubuntu 24.04 (Noble) and 26.04 (Resolute) and refuses any other.
  The builder verifies the pinned
  upstream source and Ubuntu packaging hashes, compiles in a temporary chroot
  and runs the upstream protocol tests while the address service continues serving.
  On existing hosts, run `playbooks/upgrade-coturn.yml` with the production
  inventory and vault. Use `--tags prepare` to build and `--tags activate`
  to install the package. Activation saves the previous package and protected
  configuration, restarts coturn, checks its executable, TLS and STUN, and
  restores the previous installation if a check fails.
- **PostgreSQL** on new database hosts uses the signed PGDG `postgresql-19`
  package. Upgrade an existing PostgreSQL 17 cluster during a separate
  maintenance window. [PostgreSQL major upgrade and recovery](postgresql-upgrade.md)

### First exercised at the release deploy

These parts of this release could not be run on the hosts before the deploy,
only locally as described:

1. The checks above. Locally, the pre-flight ran against this machine (also
   under a `--limit` that leaves `localhost` out, with a stand-in host that
   was never contacted), the host check against a scratch home (passing for
   1.4.5, refusing 1.4.4 and a missing Bun), and the build-record and
   staged-hash tasks, taken verbatim from `deploy.yml`, against a scratch
   repository and staging directory (refusing a missing, truncated or stale
   record, a binary built with 1.4.4 and a staged symlink); on the signaling
   host they have not run.
2. The migration tooling install now includes TypeScript 7, a native compiler shipped as one
   package per platform (`@typescript/typescript-linux-x64` on the host), since
   the tooling installs development dependencies.
3. Prisma 7.10.1's `migrate deploy`, run by the host's Bun, on a database whose
   migration history Prisma 7.9.0 wrote. Locally, on PostgreSQL 18.7, 7.10.1
   applied this release's three migrations after 7.9.0 had applied 0.1.4's two,
   and `migrate resolve --applied` and `--rolled-back` behaved as described
   below. For the production database major upgrade, see the [database procedure](postgresql-upgrade.md).
4. The `p2party_linux_x64` binary. The deploy builds it with the control
   machine's Bun, which the pre-flight requires to be the pin, records that Bun
   beside it and stages it only if the staged bytes are the built ones. A
   linux-x64 build with the `build:linux` flags was made locally with Bun 1.4.5
   but not started; a macOS build with the same flags passed its schema check
   and answered `/health`.
5. `caddy validate` and the reload on the host's own Caddy version.
6. On the operator's machine: `prisma generate` inside `bun run build:linux`
   runs under the `node` on `PATH` when there is one (Prisma's command starts
   with `#!/usr/bin/env node`; without one, Bun runs it). Prisma 7.10.1 needs
   Node 20.19 or a later 20.x, 22.12 or a later 22.x, or 24.0 or newer; this
   release was built with Node 26.13.1. Every playbook now requires
   ansible-core 2.22.0 or a later 2.22 patch release (the pre-flight).
7. The next `./deploy/tf init -upgrade` and plan against the real state, with
   hcloud 1.70.2 and Cloudflare 5.29.0. Local tests use isolated provider mocks and synthetic state. See
   [Terraform after this release](#terraform-after-this-release) first.

## Public TLS

Every public site on the signaling host imports one TLS policy, `(p2party_tls)`
in `templates/Caddyfile.j2`: the signaling site and the two introduction sites
that `templates/rendezvous.caddy.j2` renders (`validator-1` and `validator-2`
in production). It accepts TLS 1.3 only and, by default, one key exchange: the
post-quantum hybrid X25519MLKEM768. A client that cannot offer it cannot
connect. One variable, `tls_require_post_quantum_key_exchange` in
`group_vars/all/vars.yml` (`true`), selects it. `false` also accepts classical
X25519, still over TLS 1.3 only. Production explicitly selects this compatibility setting.
Caddy 2.11.9 knows one hybrid group, X25519MLKEM768, which is also the one
browsers offer.

### What a client needs

Production clients need TLS 1.3 with either X25519MLKEM768 or X25519. On 5 December 2026 these clients were run against a
local Caddy 2.11.9 rendered from these templates with `tls internal`, serving
the three site names:

| Client                                                                                                                    | Result                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Chromium 159.0.8154.6, Firefox 159.0, WebKit 27.2 (headless, Playwright)                                                  | Page load on all three sites and a WebSocket on `/ws`; an upgrade on any other path refused. Chromium reported X25519MLKEM768 |
| Safari 27.2 on iOS 18.7 (iPhone 15 Pro, 5G)                                                                               | Offers X25519MLKEM768: measured against Cloudflare, not against these hosts                                                   |
| Bun 1.4.5: `fetch`, `WebSocket`, `node:tls` and the server's directory descriptor fetch on macOS; `fetch` on Ubuntu 24.04 | Accepted                                                                                                                      |
| Node 24.8.0 (OpenSSL 3.5.2), 24.11.1 and 25.2.1 (OpenSSL 3.5.4) and 26.14.0 (OpenSSL 4.1.1)                               | Accepted                                                                                                                      |
| curl 8.23.0 (OpenSSL 4.1.1); OpenSSL 3.5 `s_client`                                                                       | Accepted                                                                                                                      |
| Go 1.26 `crypto/tls` with its default settings (Caddy 2.11.9 as a proxy client)                                           | Accepted                                                                                                                      |
| Ubuntu 24.04's Python 3.12 and curl 8.5.0 (OpenSSL 3.0.13), and so Ansible's `uri` on the hosts                           | Refused                                                                                                                       |
| Node 22.19.0 (OpenSSL 3.0.17) and 20.11.1 (OpenSSL 3.0.13)                                                                | Refused                                                                                                                       |
| macOS's `curl` 8.7.1 and `openssl` (LibreSSL 3.3.6)                                                                       | Refused                                                                                                                       |

So SDK consumers on Node 22 or older, and any tool on OpenSSL before 3.5, cannot
reach the hosted servers while the hybrid is required. Every check the playbooks
make of a public site runs `files/read-json.mjs` under the host's pinned Bun,
as the service account, instead of `uri`: it verifies the certificate against
the host's store and Bun's own, uses no proxy and fails on any answer but 200.
The server's own outbound HTTPS is Bun's `fetch`.

**Let's Encrypt.** HTTP-01 uses port 80 and is not affected. A TLS-ALPN-01
validation is answered through the site's TLS policy, so the validator must
offer the hybrid. Boulder's validation client uses Go's `crypto/tls` without
naming curves (`va/tlsalpn.go`), and Go offers X25519MLKEM768 by default since
1.24; a Go 1.26 client with default settings was accepted above. Caddy also
falls back to the other challenge type when one fails. A real issuance and
renewal against Let's Encrypt with the strict policy has not been run.

### Certificates: P-384, not Ed25519

`key_type p384` makes every certificate key ECDSA P-384. Ed25519 was asked for
and cannot serve a public site: Chromium 159, Firefox 159, WebKit 27.2 and
curl 8.7.1 each refused a local site with an Ed25519 certificate and loaded the
same site with P-384 (measurement record `2026-12-05-tls-posture` in the
research reports). Let's Encrypt issues ECDSA P-256 and P-384 and RSA
subscriber certificates only, and recommends that clients requesting ECDSA
default to 384 bits ([Let's Encrypt, 3 December 2026](https://letsencrypt.org/2026/12/03/crypto-algorithms)).
Post-quantum certificates are planned there with ML-DSA through Merkle Tree
Certificates, aiming at general availability in early February 2027
([Let's Encrypt, 3 June 2026](https://letsencrypt.org/2026/06/03/pq-certs));
they are planned here too and not built.

Caddy does not re-key a certificate it already holds when `key_type` changes,
on reload or restart. It requests the new key type at the next renewal (tested
with Caddy 2.11.9's internal issuer). On 2026-12-05 the production certificates
were P-256: signaling expires on 2027-01-19 and both introduction sites on
2027-02-28, so they renew around 2026-12-20 and 2027-01-29. Until then the
check script's P-384 line fails. To re-key sooner, on the signaling host, for
each name: move `/var/lib/caddy/.local/share/caddy/certificates/*/<name>` out
of Caddy's storage and run `systemctl restart caddy` (a reload keeps the cached
certificate). The restart closes every open WebSocket, and handshakes for those
names fail for the few seconds Let's Encrypt takes to issue.

### The pinned Caddy

`caddy_version` (2.11.9) is the release the policy was verified on.
`tasks/install-pinned-caddy.yml` installs exactly that release from Caddy's
repository and holds the package, so `apt upgrade` and
`playbooks/fleet-apt-maintenance.yml` leave it alone. `tasks/require-pinned-caddy.yml`
refuses to render any Caddy configuration on another release: in
`initial-setup.yml` before the Caddyfile, in `deploy.yml` before the candidate,
and in `rendezvous.yml` before the introduction sites. `rendezvous.yml` also
refuses to install the introduction sites until the installed Caddyfile defines
the shared policy, since a site file that imports a missing policy would stop
Caddy at its next start. To move the pin, run the new release locally with
the rendered templates against the clients in the table above and
`tools/check-public-tls.sh`, change `caddy_version`, then run the
`caddy_package` step below; installing another version restarts Caddy.

### Caddy reloads and open WebSockets

A Caddy reload unloads every proxy and starts new ones. Measured on Caddy
2.11.9, the pinned release: without `stream_close_delay`, the WebSockets an
unloaded proxy carries close at once, with code 1001, whichever site the
reload changed. With it, they stay open for that long and are then closed,
also with 1001; a socket that ends sooner is never cut. A forced reload
(`systemctl reload caddy`) behaves the same.

From 0.12.2 every proxy of the signaling site sets `stream_close_delay 10m`
(`templates/Caddyfile.j2`), so a reload, whether `rendezvous.yml --tags
caddy_config`, a deploy's Caddyfile, or a site added or removed, closes the
signaling WebSockets open at that moment ten minutes later instead of at once,
and their clients reconnect then. The setting of the configuration being
unloaded decides. The reload that installs 0.12.2's Caddyfile still closes
them at once, once. A restart of Caddy closes them at once whatever the
setting, and a deploy that restarts the signaling workers ends them at the
workers. The introduction sites and the relay grant path proxy processes that
serve no WebSocket.

### Rollout

From `deploy/ansible`, with the production inventory and vault. A Caddy
restart closes every WebSocket Caddy proxies (code 1001), and so does a
reload until 0.12.2's Caddyfile is installed
([Caddy reloads and open WebSockets](#caddy-reloads-and-open-websockets));
clients reconnect. Check a host with OpenSSL 3.5 from the
control machine after each step:

```bash
export OPENSSL=/opt/homebrew/opt/openssl@3/bin/openssl
../../tools/check-public-tls.sh strict signaling.p2party.com
```

1. Pin Caddy: `ansible-playbook playbooks/initial-setup.yml --limit signaling_production --tags caddy_package`.
2. The Caddyfile with the policy, which makes the signaling site strict:
   `ansible-playbook playbooks/initial-setup.yml --limit signaling_production --tags caddy_config`.
   Check `signaling.p2party.com`, then open a room on the site from a desktop
   browser and from the iPhone.
3. The introduction sites: `ansible-playbook playbooks/rendezvous.yml --tags caddy_config`.
   Check `validator-1.p2party.com` and `validator-2.p2party.com`.
4. The release, since the server writes the relay's coturn configuration:
   `../deploy.sh`, then `ansible-playbook playbooks/hosted-relay.yml`, which
   refuses a build other than the one the signaling host now runs. Check the
   relay with `../../tools/check-public-tls.sh relay turn.p2party.com 443`.
5. The website: see [Frontend HTTPS and TLS](#frontend-https-and-tls).

**Production compatibility.** The production inventory accepts classical X25519 for browsers that cannot negotiate the hybrid. The hybrid is preferred when both peers offer it. This applies to signaling and the two introduction stores. To apply the setting immediately on every site of the
host, still TLS 1.3 only:

```bash
ansible-playbook playbooks/initial-setup.yml --limit signaling_production --tags caddy_config -e tls_require_post_quantum_key_exchange=false
```

Keep the override in `group_vars/production/vars.yml` and check the sites with `tools/check-public-tls.sh fallback <name>`.

### TURN over TLS

coturn accepts TLS 1.3 only, through `no-tlsv1_2`, in both configurations: the
hosted relay's, which the server writes (`src/relay/supervisor.ts`), and the
standalone address service's (`templates/turnserver.conf.j2`). Neither names a
curve, so OpenSSL's default applies: on the relay host's OpenSSL 3.0, X25519;
on OpenSSL 3.5, the hybrid first and X25519 for clients without it. The hybrid
is not required there: whether browsers' TURN over TLS clients offer it is not
established. `hosted-relay.yml` and `setup-coturn.yml` check that the running
listener completes a TLS 1.3 handshake and refuses TLS 1.2; `hosted-relay.yml`
restores the previous owner if it does not, and `setup-coturn.yml` stops with
the new configuration in place. The coturn upgrade's activation requires a TLS
1.3 handshake and restores the previous package otherwise.

On 2026-12-05 coturn 4.19.2-p2party4 built for Ubuntu 26.04 by `build-deb.sh`,
run in a disposable VM with the configuration the server writes, accepted a
client offering only X25519MLKEM768, chose it for a client offering both,
accepted X25519 alone and refused TLS 1.2 (OpenSSL 3.5.5). Once the relay host
runs 26.04, check from a desktop browser forced onto TURN over TLS (an
`RTCPeerConnection` with only the `turns:` URL and `iceTransportPolicy: "relay"`)
while capturing the ClientHello on the relay, to learn whether browsers offer
the hybrid there.

### Moving the relay host to Ubuntu 26.04

OpenSSL 3.5, which offers the hybrid, ships in Ubuntu 26.04 LTS (Resolute,
openssl 3.5.5); 24.04 has 3.0.13. Ubuntu offers the in-place upgrade from 24.04
to 26.04.1. Upgrading in place keeps the host's addresses, DNS records,
private network address, certificates and configuration. Plan for the relay
to be down from the reboot until step 4 has installed the package built for
26.04. Not run yet.

1. Release 0.12.1 runs on the relay (step 4 above), and
   `tools/check-public-tls.sh relay turn.p2party.com 443` passes.
2. Take a provider snapshot:
   `hcloud server create-image --type snapshot --description "p2party-coturn before 26.04" p2party-coturn`.
   Record its ID privately.
3. On the relay host, over the management route, in `tmux`:
   `sudo do-release-upgrade`. Keep the local versions of changed configuration
   files (`/etc/turnserver.conf`, sshd, ufw). Remove no obsolete package when
   asked: the running relay's coturn package is the project's own. Reboot.
4. From `deploy/ansible`: `ansible-playbook playbooks/hosted-relay.yml --tags prepare`
   builds `coturn_4.19.2-1p2party4~resolute1` for the new release, then
   `ansible-playbook playbooks/hosted-relay.yml` installs it and starts the
   relay; it restores the previous owner if the listener checks fail.
5. Check: `tools/check-public-tls.sh relay turn.p2party.com 443` now reports the
   hybrid accepted and chosen, and a room forced onto TURN connects.
6. Terraform needs no change: the server's `image` is a creation attribute that
   still reads `ubuntu-24.04`. Do not edit it; that replaces the server.

**Rollback.** `hcloud server rebuild --image <snapshot-id> p2party-coturn`
restores the disk and keeps the addresses. The server then reports the
snapshot as its image: before the next Terraform apply, check that the plan
does not replace `hcloud_server.p2party_coturn[0]`.

### Not yet run on the hosts

Locally, on 2026-12-05: the templates rendered by Ansible and validated by
Caddy 2.11.9 in both worker modes and with the rollback value, a local Caddy
serving them to the clients in the table, the pinned Caddy installed from
Caddy's repository and held in an Ubuntu 24.04 VM, and the `deploy.yml` reads
run there under the pinned Bun (arm64), against a loopback worker and a strict
Caddy site. Not yet on the hosts:

1. The `caddy_package` and `caddy_config` steps on the signaling host, and a
   Let's Encrypt issuance or renewal under the strict policy.
2. The `deploy.yml` reads on the x64 signaling host.
3. The TLS 1.3 listener check against the live relay, and 0.12.1's relay
   configuration there.
4. The move of the relay host to Ubuntu 26.04.
5. The Cloudflare minimum TLS version (`./deploy/tf plan`, then apply).

## A failed or interrupted migration

When `prisma migrate deploy` fails or is interrupted, the play ends with
"Report the failed migration and how to recover", whose message is the steps
below. Every signaling worker is then stopped and disabled, and the previous
binary is still in place, so nothing serves. The migrate task is hidden from the
Ansible output. systemd reads the database URL from a root-only environment
file on the host. The play writes Prisma's output to
`/var/log/p2party-migration-failure.log`, readable by root only, with the
database password replaced by `<redacted>`. The log can contain database row
values. A migration that timed out can have committed statements. Inspect its
history before choosing a recovery command. A successful deploy removes both
staged environment files and any previous migration error log.

Prisma does not run a migration in a transaction, and a statement can commit
without Prisma recording the migration as finished. Each migration this release
adds runs again cleanly after a failure at any statement: the index and the
claim-owner columns are created only if missing, and the re-key is one
idempotent statement (`tests/db/migrationRerun.throwaway.test.ts` checks every
statement boundary). The two migrations released in 0.1.4 are unchanged.

1. Read why it failed: `sudo cat /var/log/p2party-migration-failure.log` on the
   signaling host and, when Prisma recorded a failed migration, that row's
   `logs` column in `"_prisma_migrations"`.
2. Fix the cause: a lock another session held, the database unreachable, a full
   disk.
3. Once the deploy and its migration have stopped, inspect the migration
   history on the PostgreSQL host. Open the application's database using
   the configured port and database name (shown here with the example values):

   ```bash
   sudo -u postgres psql -X -p 5432 -d p2party
   ```

   ```sql
   SELECT migration_name FROM public._prisma_migrations
   WHERE finished_at IS NULL AND rolled_back_at IS NULL ORDER BY started_at;
   ```

   `migrate status` can show later pending migrations and omit the failed
   one. A successful query returning zero rows means there is no unfinished
   migration to resolve. If the history table is absent, confirm the target
   database and that the first migration never started. A connection or
   permission error must be corrected before deciding.

   For each unfinished migration added in this release, use its exact name
   on the signaling host, as `p2party`, from `~p2party/server`, with
   `DATABASE_URL` exported as the play builds it:

   ```bash
   /opt/p2party-bun/1.4.5/bin/bun /var/lib/p2party-migration-tooling/node_modules/prisma/build/index.js \
     migrate resolve --rolled-back <migration name>
   ```

   The next deploy runs that migration again. For a failed migration from
   0.1.4, check and reconcile any partial effects before retrying. Use
   `migrate resolve --applied <migration name>` only after verifying that
   every statement took effect.

4. Run `./deploy/deploy.sh` again. It applies the migration and only then
   installs and starts the new binary.

From the moment a deploy starts stopping workers until it has installed the new
binary, and after any failure in between, the file
`/var/lib/p2party-migration-failed` exists on the signaling host and holds these
steps (or, if the deploy ended after a successful migration, an instruction to
run it again). `playbooks/initial-setup.yml` (also run by `site.yml`) refuses to
enable or start a signaling unit while it exists, and prints it, although it
still renders `.env` and the unit files first; a deploy that installs the new
binary removes it. A partial worker stop or interrupted install has its own
recovery message. Inspect the affected units, fix the failed task, and rerun
`./deploy/deploy.sh` to finish the cutover.

**Returning to 0.1.4.** The migration failure marker records the history check,
the previously running units and the original binary's SHA-512 when verified.
If both 0.1.4 migrations completed, **no re-key or later migration ever started**,
and the previous 0.1.4 file is still installed, compare
`sha512sum ~p2party/server/p2party-server` with that recorded digest. Run the
marker’s `sudo systemctl enable --now <previous-unit...>` command on each
signaling host. Check every previous port with
`curl -fsS http://127.0.0.1:<port>/health`. Remove the marker only once each
worker again reports 0.1.4. Keep Prisma’s failed row for the next upgrade.
If the re-key or a later migration has a recorded attempt, the old binary
requires a verified pre-upgrade database restore and matching release. If
the state is unknown, keep workers stopped and perform forward recovery.

## STUN address discovery

The production playbook installs coturn with `stun-only` and verifies STUN binding. Its firewall admits connections on the discovery ports. A browser can learn its public endpoint here and use ICE to reach another browser. Restricted networks may require the participant to switch networks. [Upstream configuration](https://github.com/coturn/coturn/blob/master/examples/etc/turnserver.conf)

### Limited relay package

The Ubuntu 24.04 build adds a fixed expiry, a shared bandwidth budget and an
early return to coturn's REST credentials. The current package reports
`4.19.2-p2party4`. To repeat the measurement on a disposable Ubuntu host
with `python3-aioice`, run
`sudo unshare --net python3 deploy/coturn/test-rest-deadline.py /usr/bin/turnserver 900 --single-grant-capacity`.
The script creates its own sockets and certificate inside the empty namespace.

On 3 December 2026 the earlier `4.19.2-p2party2` arm64 package (SHA-256
`e175744310a660996df84a64a07bc5982f0843e9be51fc3d18faf65fb9c43ce4`)
passed this test in one Ubuntu 24.04 VM. Two UDP and two TLS allocations
shared a credential. Counting the four-byte TURN channel header, they offered
48,000 bytes per second in each direction and delivered 32,000 each way in
each of two measured seconds. All four fit in
a relay with 32,000 bytes/s of total capacity. A second grant could allocate
after the first group's allocations closed.

A refresh three seconds before the 900-second deadline received three seconds.
The test exchanged 45 messages in both directions near expiry. All five
post-expiry attempts delivered zero payload, and a fresh grant carried data.
These measurements cover the native package on the VM. Browser fallback and
connections between physical networks require separate measurements.

The `4.19.2-p2party4` arm64 package has SHA-512
`aaba5b8435e173494ce27c9594cb0dcecec11a03ff25690ba0133398bfd10e7fee45d2f783f1b9f03821c91e204fdb1a2335567f7b9eda7a533d52c950a38985`.
On 3 December, a fresh namespace in one Ubuntu 24.04 VM delivered 32,000
bytes/s each way in both measured seconds from the 48,000 bytes/s offered
across two UDP and two TLS allocations. Returning the grant retired all
four allocations in 282 ms. Its password was subsequently refused over both
transports and the next room delivered data. A second grant ran for the
full 900 seconds. A late refresh received its three remaining seconds.
The peers exchanged data in both directions 44 times near expiry, delivered
zero payloads after expiry, and delivered again with a fresh grant.

The compiled Linux ARM64 server passed the 11 grant and supervisor tests
with that same relay binary and a disposable PostgreSQL in an isolated
namespace. A signed named-room request and a sponsored introduction each
obtained and returned a grant. Browser fallback, confirmation of direct
delivery by both peers, and a connection between physical networks still
require end-to-end verification.

The server can serve doors, hosted booking requests and the relay from the
same process. Set `P2PARTY_ROLES=signal,introduce,lookup,relay`,
an absolute `P2PARTY_STATE_DIR`, `COTURN_URLS` and a randomly generated
`COTURN_SECRET` of at least 32 bytes. For a TLS endpoint set
`P2PARTY_TURN_CERT` and `P2PARTY_TURN_KEY` to absolute paths. UDP and TLS
share the realm and the budget. Set `COTURN_REALM` when their hostnames
differ. The supervisor reads the packaged executable at `/usr/bin/turnserver`.

The introduction endpoint accepts a live seat from its primary origin. Set
`RENDEZVOUS_ORIGINS` to the two public HTTPS store origins and
`RENDEZVOUS_STORE_PORTS` to the two existing local stores. A signaling client
uses the authenticated socket's challenge ID when signing the grant request.
Both clients solve a fresh puzzle before the server issues credentials. Four
grants per rolling hour can be issued to an account, and, whatever the
account, key or seat, four to one client address (IPv4, or IPv6 /64) and eight
to its /24 or /48. The socket of an arrival a door admitted may draw door
grants for as long as that socket stays open, and a door holder's socket
while somebody is entering through its door; a socket's grants are returned
when it closes ([Protocol 8](../README.md#protocol-8-the-words-and-pin-door)).
With the secret unset, doors and sponsored introductions still open and a
relay request receives `relay_busy` with a retry time.

An allocation may not reach private, loopback, link-local, shared,
documentation, benchmarking, multicast or reserved addresses, the unspecified
addresses, the NAT64 prefixes `64:ff9b::/96` and `64:ff9b:1::/48`, or the
relay's own `P2PARTY_TURN_RELAY_IP` and `P2PARTY_TURN_LISTEN_IP`
([`src/relay/peer-policy.conf`](../src/relay/peer-policy.conf),
[`src/relay/supervisor.ts`](../src/relay/supervisor.ts)). Two allocations on
one relay therefore cannot reach each other through it: two browsers that
both need this relay to reach each other cannot connect. A door's link takes
the relay at the guest's end only. A grant's allocation may still reach any
other public address: limiting it to the address the grant is meant for needs
a change to the project's coturn build, not made yet.

The hosted relay host sees its HTTPS grant requests from the signaling host's
Caddy, not from the client. `proxied-relay.caddy.j2` writes the client's
address into `X-Real-IP`, overwriting any the client sent, and
`hosted-relay.yml` sets `TRUSTED_PROXY_ADDRESSES={{ network.signaling }}` on
the relay host, the one address its firewall lets reach the issuer. Without
both, every client would share one budget, the proxy's.

The relay role runs in one process, on the TURN host, and the signaling
workers ask it for their door sockets' grants. `signaling.env.j2` sets
`P2PARTY_RELAY_ISSUER=http://{{ network.coturn }}:{{ operator_relay_http_port }}`:
the worker that holds a door socket decides whether it may draw a grant, and
asks the relay host over the same account path and firewall rule as Caddy,
naming the public origin's host and sending its client's address in
`X-Real-IP`. A socket's grants are returned the same way when it closes.

Every process that signs the relay into an operator descriptor, the
signaling host, the introduction workers and the relay host, publishes the
relay host's public addresses with its TURN URLs (`roles.relay.addresses`,
`P2PARTY_RELAY_ADDRESSES`). `tasks/relay-addresses.yml` reads them from the
relay host's facts before each environment is written: the IPv4 address its
allocations relay from (`hosted_relay_public_ip`, or the default IPv4
address, as `P2PARTY_TURN_RELAY_IP`), and its global IPv6 address. Set
`hosted_relay_addresses` to a list to publish others.

The issuer signs v2 work with HMAC-SHA-512 and verifies the SHA-512 of the
domain, the full challenge digest and an eight-byte big-endian nonce.
The temporary TURN password uses HMAC-SHA-512 in both Bun and native coturn.
Browsers receive an opaque password and perform their ordinary ICE and STUN
integrity checks. SHA-256 puzzle timings from the earlier experiment apply
only to that earlier format.

After confirming direct delivery, a named client can send `relay-return`
with the grant's username and password on its authenticated signaling socket.
A hosted client can post `{"returnUsername":"…"}` to its issuing
`/service/relay-grant` endpoint with the grant password as its bearer token,
including after its introduction seat expires. The relay disables forwarding,
closes every allocation sharing the grant and releases its bandwidth. The
issuer makes the slot available once the native relay acknowledges release.
Another worker can finish an interrupted return. Each early return still
counts toward the account's rolling issue limit. For a self-hosted upgrade
with outstanding v1 account records, the busiest old account bounds the
remaining allowance until those records age out of their one-hour window.

## Upgrading to 0.2.0

`deploy.yml` stops every 0.1.4 worker before it migrates, so no 0.1.4 worker
serves after the identity re-key. Where workers are run by other means, do the
same: stop every 0.1.4 worker before migrating and before the first 0.2.0 worker
starts, and run all workers under one database role. A 0.2.0 worker counts
another as live only through its named PostgreSQL session, which 0.1.4 does not
open, so it would clear a running 0.1.4 worker's routing claims.

## Database backups

Signaling protocol 8 keeps its doors in three UNLOGGED tables: `Door`, `DoorKnock` and `DoorSignal` (`prisma/migrations/20261206000000_door_tables`). PostgreSQL writes them to no WAL. A replica, a WAL archive and a physical base backup (`pg_basebackup`) therefore never hold them, and crash recovery empties them. A logical dump copies their rows unless it is told not to, so every dump of the signaling database passes `--no-unlogged-table-data`:

```sh
pg_dump --no-unlogged-table-data --format=custom \
  --file="p2party-$(date -u +%F).dump" "$DATABASE_URL"
```

The dump still creates the three tables, empty. A restore needs nothing more: each holder's worker registers its doors again within five seconds (`src/door/registry.ts`). A dump made without the flag holds door tags, door keys, worker host names and socket session ids from the last two minutes. Treat it as a log and delete it.

No door table names a locator. A door is keyed by an HMAC-SHA-512 of its locator under a key derived from `DOOR_TAG_SECRET` (`vault_door_tag_secret`) and the UTC day, and rows of an earlier day are swept. Keep that secret out of the backup storage: a dump together with the secret could test a guessed locator. The relay grants of door sessions are rows of the logged `p2party_relay.grants` and so are in every backup, but their accounts are SHA-512 of random per-socket values that only worker memory held. They name no door, and the secret does not help to link them to one.

### Before deploying 0.13.0

Set `vault_door_tag_secret` (at least 32 bytes, `openssl rand -base64 48`) in the vault. `signaling.env.j2` renders it as `DOOR_TAG_SECRET`. Every worker and every host sharing the database must hold the same value, or a knock on one will not find a door registered on another. It is required: a signaling service without it, or with a shorter one, refuses to start, and `--check-config` fails. The migrations `20261206000000_door_tables` and `20261206000100_door_lineage` create the three tables and let a door's instance own its next day's row. Like every migration, they run with every worker stopped. The release built at the site's cutover also applies `20261207000000_retire_signaling_v7`, which drops every protocol-7 table: from then on SDK 0.23.0 clients are refused with 1003, so deploy it together with the site that ships the protocol-8 SDK.

## Cutover to protocol 8 (0.13.0)

In this order, from `deploy/ansible` with the production inventory and vault:

1. The relay host runs 0.12.2 or later, rolled out in the order its
   changelog entry gives, so that the signaling workers' door grants are
   counted per client address.
2. `vault_door_tag_secret` is in the vault ([Before deploying 0.13.0](#before-deploying-0130)).
3. A phone test is planned right after the deploy. For 0.13.0 the owner chose to skip [staging](#staging) (6 December 2026): the test ran on production on an iPhone on mobile data, straight after the site upload.
4. Before the deploy, read both operator keys (with Bun, whose TLS offers
   the hybrid the sites require):

   ```bash
   for site in validator-1 signaling; do
     bun -e "console.log((await (await fetch('https://$site.p2party.com/.well-known/p2party-server.json')).json()).operator.key)"
   done
   ```

   They differ until this release: validator-1 signs with the introduction
   workers' key, the signaling service with its own.

5. The release built from the CUTOVER commit, together with the site that
   ships the protocol-8 SDK: `../deploy.sh`. It also points the signaling
   service at the introduction workers' key ([One operator key](#one-operator-key)).
   Then the same two reads print one key, and `/health` says
   `protocolVersion: 8`.
6. At once, the introduction workers, which serve validator-1 and
   validator-2 and which `deploy.sh` does not deploy. Until this step they
   run the release before, whose descriptor says protocol 7 and has a relay
   role without `addresses`. SDK 0.24.0 refuses such a descriptor, so every
   link's join loses its private path, and step 7's `--write` stops with
   "no verified descriptor from https://validator-1.p2party.com".
   `rendezvous.yml` requires the server binary installed in step 5, byte
   for byte, so give it the one `deploy.sh` built:

   ```bash
   bash ../rendezvous/build.sh "$PWD/builds/p2party_linux_x64" "$PWD/builds/rendezvous-0.13.0"
   P2PARTY_RENDEZVOUS_BUILD="$PWD/builds/rendezvous-0.13.0" ansible-playbook playbooks/rendezvous.yml
   ```

   If the last full run of `rendezvous.yml` was given
   `P2PARTY_RENDEZVOUS_PUBLIC_RECEIVERS`, give it the same file again:
   without it `paid.env` loses `RENDEZVOUS_RECEIVERS`, and the play
   restarts the signaling service. The play reads the relay host's
   addresses from its facts (over SSH, reading only) and writes them into
   the workers' `P2PARTY_RELAY_ADDRESSES`. It stops both workers, then
   starts and checks them one at a time, so introductions pause until the
   first is back. On this machine it verifies validator-1's signed
   descriptor with this checkout's `verifyDescriptor`. It restarts the
   testnet replica and reloads Caddy once, which closes the WebSockets Caddy
   proxies ten minutes later
   ([Caddy reloads and open WebSockets](#caddy-reloads-and-open-websockets)).
   It leaves the operator key, the store keys and their generations as
   they are. If it stops partway, fix the cause and run it again: it
   restarts only what changed, and reloads Caddy again.

   Then validator-1's descriptor says protocol 8, lists the relay's
   addresses and has the signaling service's key. validator-2 serves the
   same document, signed for validator-1's origin: the workers publish one
   directory entry, at the first store origin, and that is the one the SDK
   and the site read.

7. The site's bundled directory, which names the signaling instance by its
   key: in the site repository, `node scripts/serverDirectory.mjs --write`,
   then build and upload the site (`npm run upload`, which runs
   `serverDirectory.mjs --check` first).

### One operator key

An invitation link's door is held at the signal instances whose operator key
is the key of the link's introduction stores. On the hosted operator the
stores, validator-1 and validator-2, sign with the introduction workers' key,
and until 0.13.0 the signaling service signed with a key of its own, so a
link had no door. Now one key signs both: the introduction workers' key,
which invitations, group consents and lookup hints already name.

`tasks/operator-key.yml` copies `operator_key_source`
(`/var/lib/p2party-introduce/operator-ed25519.pem`) to
`signaling_operator_key_file`
(`{{ app.home }}/server/operator/introduction-operator-ed25519.pem`), mode 0600,
owned by the signaling account, and `signaling.env.j2` names the copy in
`P2PARTY_OPERATOR_KEY_FILE`. `deploy.yml` and `initial-setup.yml` copy it
before they write the environment. The task refuses to run when the source
key does not exist: no run creates an operator key. On a new host the
introduction workers create theirs at their first start, so run
`initial-setup.yml` and `deploy.yml` once with `-e hosted_relay_enabled=false`,
then `rendezvous.yml`, then both again.

The signaling service's former key stays where it was,
`{{ app.home }}/server/operator/operator-ed25519.pem`, untouched. To roll
back, set `signaling_operator_key_file: ""` in `group_vars/production/vars.yml`
and deploy: the environment then names no key file, and the service signs
with its former key again. Links then have no door again.

The relay host keeps a third key, in `/var/lib/p2party-relay`. Nothing
fetches its descriptor, so it does not matter for doors.

**Later: the key in the vault.** The key exists only on the signaling host.
A rebuilt host would create a new one, and every invitation that names the
old key would lose its door. The next step is a vault variable,
`vault_operator_key` (the PKCS#8 PEM), written by one task to every service
that signs: the introduction workers, the signaling service, the relay host
and staging. `operator_key_source` then names the vault, not a file on the
host. It takes the owner copying the key from the host into the vault once.
Until then, back up `/var/lib/p2party-introduce/operator-ed25519.pem` with
the host.

## Staging

`playbooks/staging.yml` runs a second p2party server and the website on the
signaling host, at `https://staging.p2party.com`, for trying a release from a
phone, on its mobile network, before it ships. It runs beside production and
apart from it: its own account (`p2party-staging`), unit
(`p2party-staging.service`), loopback port (5960), database
(`p2party_staging`, on the database host, owned by a login of its own that may
hold 8 connections and connect to no other database: [Database
access](#database-access)), door secret (made on the host, not in the vault),
state directory and Caddy site.
It shares two things with production. It signs with a copy of the operator's
one key ([One operator key](#one-operator-key)), so that the invitations the
staging site makes find their doors at the staging server. And its door
relay grants come from the production relay host's issuer
(`P2PARTY_RELAY_ISSUER_ORIGIN=https://signaling.p2party.com`), so they count
against the same per-address budgets as production's, and the relay host must
run 0.12.2 or later. The settings are `staging` in
`group_vars/production/vars.yml`. Terraform takes no part: its local inputs
do not match production, so never run `terraform apply` for staging.

**Caddy reloads close production's WebSockets, ten minutes later.** The run
that installs the staging site and the run that removes it each reload Caddy,
and a reload closes the signaling WebSockets open at that moment ten minutes
later, production's included, because every proxy sets `stream_close_delay
10m` ([Caddy reloads and open
WebSockets](#caddy-reloads-and-open-websockets)); their clients reconnect
then. Before 0.12.2's Caddyfile is installed, the same reload closes them at
once. Choose a quiet time for those two runs. The playbook reloads Caddy only
when the site file changed, so a run that updates the server or the website
closes nothing in production.

**It runs with the operator key; remove it after the test.** The staging
server holds a copy of the operator's one key, which also signs the operator
descriptors, group consents and lookup hints. It needs the key: an
invitation's door is found by the key of the link's introduction stores, and
staging uses production's stores. Whoever runs code in the staging process
can therefore sign as the operator for as long as staging exists. The
playbook narrows who that can be. It builds only a commit on a reviewed
branch, `staging.reviewed_branches` in `group_vars/production/vars.yml`
(`master` and `fix/door-review-server`): the tip of one of them, or a commit
it contains, as this machine's repository holds them (`refs/heads/`, never
the remote's), so a commit fetched from the public origin that nobody
reviewed is refused before anything is built. The server runs under its own
account, the key mode 0600 in its 0700 state directory, with
`ProtectSystem=strict`, `ProtectHome` and `NoNewPrivileges`, and its database
login reaches no production database. What remains: a flaw in the reviewed
commit, which staging exposes with the key before the release ships, and
whoever can move one of those local branches chooses what staging runs.
Staging is meant to exist for one phone test: run it, try the release, and
remove it the same day ([Removal](#removal)).

### Steps

From `deploy/ansible` with the production inventory and vault, after the
relay host runs 0.12.2 or later:

1. **DNS, by hand.** In Cloudflare's `p2party.com` zone, add a CNAME record
   `staging` with target `signaling.p2party.com` and proxy status **DNS
   only** (grey cloud), as `validator-1` and `validator-2` are. Caddy obtains
   the name's certificate from Let's Encrypt at its first reload, and the
   certificate's key is the P-384 key every site here uses. Check with
   `dig +short staging.p2party.com`, which prints `signaling.p2party.com.`
   and its address.
2. **The server.** At a quiet time (this run installs the Caddy site):

   ```bash
   ansible-playbook playbooks/staging.yml -e staging_ref=fix/door-review-server
   ```

   It refuses a commit that is on none of the reviewed branches, and changes
   nothing then. It extracts the commit with `git archive` into a new private
   directory (Ansible's `tempfile`, mode 0700, in this machine's temporary
   directory, never a fixed path another user could make first), builds its
   Linux binary there with the pinned Bun, and on the signaling host creates
   the account and the database, applies [Database access](#database-access)
   to every database, copies the operator key, installs the release, applies the
   commit's migrations with the Prisma CLI that `deploy.yml` installed
   (refusing if its release differs from the commit's), starts the unit and
   installs the Caddy site. It then reads `https://staging.p2party.com/health`
   (protocol 8) and the descriptor, whose key must be the introduction
   workers', and removes the build directory, whether or not the run succeeded.

3. **The website**, in the site repository on `feat/one-room` with Node 26
   (`PATH="/opt/homebrew/bin:$PATH"`). The site bundles the directory a
   room's doors use (`src/content/server-directory.json`, read by
   `src/lib/siteServers.ts`), and `VITE_SERVER_DIRECTORY` replaces it at
   build time. The staging directory lists the staging server, from its
   signed descriptor, and validator-1, whose entry names the introduction
   stores' key:

   ```bash
   git show HEAD:src/content/server-directory.json > /tmp/p2party-bundled-directory.json
   node scripts/serverDirectory.mjs --write https://staging.p2party.com
   node -e '
   const fs = require("fs");
   const staging = JSON.parse(fs.readFileSync("src/content/server-directory.json", "utf8"));
   const bundled = JSON.parse(fs.readFileSync("/tmp/p2party-bundled-directory.json", "utf8"));
   const stores = bundled.instances.filter((i) => i.origin === "https://validator-1.p2party.com");
   const directory = { ...staging, instances: [...staging.instances, ...stores] };
   const keys = new Set(directory.instances.map((i) => i.operator.key));
   if (keys.size !== 1) throw new Error("staging and validator-1 sign with different keys");
   fs.writeFileSync("/tmp/p2party-staging-directory.json", JSON.stringify(directory));
   '
   git restore src/content/server-directory.json
   VITE_INVITE_ORIGIN=https://staging.p2party.com \
   VITE_SERVER_DIRECTORY="$(cat /tmp/p2party-staging-directory.json)" \
     npm run build
   ```

   No key leaves the host. The staging server signs its descriptor there
   with its copy of the operator key; `serverDirectory.mjs` fetches it and
   verifies the signature with the SDK's `loadDirectory` before it writes
   the entry; the entry, and so the bundle, holds only the public key and
   the server's URLs. The validator-1 entry is the one the branch already
   bundles: validator-1 speaks protocol 7 until the cutover, and the SDK's
   `loadDirectory` refuses its descriptor until then. `VITE_INVITE_ORIGIN`
   makes every invitation link name the staging site;
   `VITE_INTRODUCTION_STORES` stays unset, so links use the production
   introduction stores.

4. **The website on the host.** From `deploy/ansible` again, with the
   absolute path of the build:

   ```bash
   ansible-playbook playbooks/staging.yml -e staging_ref=fix/door-review-server \
     -e staging_site_build=/path/to/p2party.com/dist
   ```

   The Caddy site is unchanged, so Caddy is not reloaded.

5. **Check.** Open `https://staging.p2party.com` on the phone over its
   mobile network, create a room, and open its invitation on a second
   device. On the host: `journalctl -u p2party-staging -f` and
   `systemctl status p2party-staging`.

### Removal

At a quiet time (this run reloads Caddy):

```bash
ansible-playbook playbooks/staging.yml -e staging_state=absent
```

It stops and disables the server and deletes the release, the environment
(the database password and door secret), the state directory with the copy
of the operator key, and the website, first, so that a later step that fails
leaves no key behind. It then removes the unit, removes the Caddy site and
reloads Caddy, drops the database (closing its sessions) and its login, and
removes the account and its group. Then delete the `staging` DNS record by
hand. Two things stay: the server's lines in the journal, which age out with
the journal's retention, and the certificate in Caddy's storage, until it
expires; it names only `staging.p2party.com`.

## Database trust

For a release on an already provisioned database, run `./deploy/deploy.sh --application-only` from the repository root. The signaling service authenticates the private database IP against its installed, root-owned CA and requires at least 30 days of validity on the CA and leaf. It checks the release's Prisma migration status with the service credentials before stopping any worker. Pending or failed Prisma migrations require the full deployment. The ledger still applies its own transactional, genesis-pinned schema at startup. Database host administration and certificate renewal use the full deployment or the provisioning playbook.

`playbooks/postgres-tls.yml` creates a private database CA and a server certificate
with the configured private IP in its SAN. Only the public CA certificate is
copied to signaling hosts over SSH. PostgreSQL rejects plaintext private-network
connections before legacy HBA rules; clients use `verify-full` and the pinned CA.
The playbook checks certificate chain, IP, private-key match and expiry before
restarting services. Run provisioning monthly for leaf renewal. CA rotation is
explicit and requires protected operational backups of the CA key.

The first rollout changes database TLS configuration and may restart PostgreSQL.
Schedule that rollout accordingly. Local development uses the explicit
`sslmode=disable` URL in `.env.example`; production must retain verified TLS.

## Database access

Every service logs in to PostgreSQL with a login of its own, and `pg_hba.conf`
lets any login on the private network try any database. Which database a
login may open is decided by the CONNECT privilege, which
`tasks/database-access.yml` sets for the whole cluster:

| Database                              | Logins that may connect                                                                                                                                                                                                                            |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vault_postgres_db_name` (production) | its owner `vault_postgres_user` (the signaling workers, their ledger and the migrations), `p2party_rendezvous` (the introduction workers), `p2party_rendezvous_paid` (the first signaling worker's paid introductions), `p2party_turn` (the relay) |
| `p2party_hazel_validator2`            | its owner, the Hazel replica                                                                                                                                                                                                                       |
| `p2party_staging`                     | its owner, the [staging](#staging) server                                                                                                                                                                                                          |
| `postgres`, `template1`               | superusers only                                                                                                                                                                                                                                    |

PUBLIC holds neither CONNECT nor TEMPORARY on any database, so a login that is
not listed for a database, such as the staging server's or the replica's for
the production database, can neither connect to it nor create temporary
tables or call functions there. No service creates temporary tables, so no
login is granted TEMPORARY; an owner keeps its own. The replica's and the
staging server's logins may also hold at most 8 connections each
(`CONNECTION LIMIT`, set by `tasks/owned-database.yml` when it creates them
and on every run): a staging build that leaks its pool stops at 8 and cannot
use up the `max_connections` of 100 that production's signaling and
introductions share. A new service login must be added to `database_logins`
in the task, or the task refuses to run (below).

**Which playbook applies it.** Every playbook that creates a login runs the
task right after it does, before the service that logs in with it starts:
`install-postgres.yml`, `rendezvous.yml`, `hosted-relay.yml` and `staging.yml`.
The first `staging.yml` run therefore applies it to production before the
staging server starts. To apply it to production alone, from `deploy/ansible`
with the production inventory and vault:

```bash
ansible-playbook playbooks/install-postgres.yml --tags database_access
```

That runs this machine's toolchain check and the one task. Every other task of
the playbook is skipped (its plays still gather facts), and PostgreSQL is not
restarted.

**Safe to run while production serves.** The task changes privileges only, in
one transaction. PostgreSQL checks CONNECT when a session starts and never
again, so every session open at the time keeps working, even one whose login
loses access, and the listed logins open new ones as before. A connection
limit refuses new connections above it and closes none. Run again, the task
changes nothing and reports ok. Before it changes anything, it refuses, naming
them, when a login that can log in owns no database and is not listed, since
that login could connect to nothing afterwards: list it in `database_logins`
if a service uses it, or make it `NOLOGIN`.

## Frontend response headers

The active website uses one canonical HTTPS URL per page. The edge redirects public HTML index aliases to their directories, preserves queries, and marks `dev.p2party.com` with `X-Robots-Tag: noindex` so search engines use the published site. The wallet keeps its separate opener and signing policies.

[`terraform/p2party_frontend_headers.tf`](terraform/p2party_frontend_headers.tf)
manages the five response headers documented by the frontend: CSP,
Permissions-Policy, Referrer-Policy, HSTS and X-Content-Type-Options. The rule
matches only `p2party.com` until `frontend_response_headers_all_app_hosts` is
set (see [Frontend HTTPS and TLS](#frontend-https-and-tls)); signaling continues
to set its own headers in Caddy. Both management and activation default to
`false`, so an ordinary server deploy does not change the frontend edge policy.
The apex DNS record must be proxied through Cloudflare for the rule to run. This
rule is the only source of HSTS that Terraform manages; the zone HSTS setting
is left unmanaged on purpose (see [Frontend HTTPS and TLS](#frontend-https-and-tls)).

The same ruleset assigns `Cross-Origin-Opener-Policy: same-origin` to the
signing document at `/wallet/`, its direct index and offline download paths.
An ordinary site page that opens the wallet in another tab loses its window
reference when the wallet loads. The help, public history, and room pages keep
the default opener policy. The wallet matches receipts locally and uses a
dedicated worker for public history, so it can refresh without an opener.
Verify the header on `/wallet/` and `/wallet/index.html`, and its absence on
`/rooms/` and `/wallet/help/`.

The configuration requires Terraform 1.17.2 or newer (`required_version` in
`terraform/p2party_main.tf`). `terraform test` runs the offline provider-mock
plans covering the default-off behavior, disabled initial rules, existing-rule
preservation, and that each opt-in changes only its own resource. Run them from
a clean copy of the committed tree. In `deploy/terraform` itself,
`terraform test` loads the ignored `terraform.tfvars`, whose rollout flags make
the default-off tests fail. From the repository root, after
`./deploy/tf init -upgrade` has installed the providers this configuration
names (the ignored `.terraform.lock.hcl` records the versions installed before;
`-upgrade` replaces them):

```bash
tf_test_dir="$(mktemp -d)"
git archive HEAD deploy/terraform deploy/ssh_public_keys deploy/ansible/files/install-postgresql.sh | tar -x -C "$tf_test_dir"
cp deploy/ssh_public_keys/operator_key_{1,2,3}.pub "$tf_test_dir/deploy/ssh_public_keys/"
terraform -chdir="$tf_test_dir/deploy/terraform" init -backend=false \
  -plugin-dir="$PWD/deploy/terraform/.terraform/providers"
terraform -chdir="$tf_test_dir/deploy/terraform" test
rm -rf "$tf_test_dir"
```

The copy holds no state, variables file or credentials, and every provider is
mocked, so nothing contacts Cloudflare or Hetzner.

The CSP permits same-origin scripts and WebAssembly compilation, without
allowing inline JavaScript. **Deploy and test a CSP-compatible frontend before
activating it.** Earlier prerenders contained inline React hydration scripts
that this policy blocks. Do not weaken `script-src` to make an older build pass.
Inline styles remain permitted for the frontend's existing React style usage.

Cloudflare has one zone entrypoint ruleset for
`http_response_headers_transform`; this Terraform resource owns its complete
rule list. Before enabling management:

1. Give the existing zone-scoped token **Zone → Transform Rules → Edit** in
   addition to its DNS permissions. The corresponding API permission is
   `Zone Transform Rules Write`; read access is required to inspect the phase.
   Keep the token in ignored `deploy/.env`, never a tracked Terraform file.
2. Inspect the response-header phase in Cloudflare and every Terraform state
   that might own it. The opt-in data source reads existing rules and refuses a
   differently named ruleset or any additional rule references. A 403 is an
   unresolved ownership check, not evidence that no rules exist.
3. If the phase is absent, set `manage_frontend_response_headers = true` in
   ignored `terraform.tfvars` while keeping `frontend_response_headers_enabled
= false`. If it exists, preserve its rules and reconcile ownership first.
   Importing a populated phase into this configuration and applying
   would otherwise remove its other rules; the precondition refuses that case.
   A phase already created from this exact configuration may be imported with
   `./deploy/tf import 'cloudflare_ruleset.frontend_response_headers[0]'
'zone/<zone-id>/<ruleset-id>'` after checking its contents.
4. Run `./deploy/tf init -lockfile=readonly`, `./deploy/tf validate`, then
   `./deploy/tf plan -out=tfplan`. Review the entire plan, including unrelated
   infrastructure drift, before applying it. Plan files and JSON plan output can
   contain credentials or infrastructure details; retain them only in ignored,
   private local storage. A newly created rule is disabled until activation.
5. Deploy the frontend build whose browser checks pass with these exact headers.
   Then set `frontend_response_headers_enabled = true`, review a fresh plan, and
   apply that reviewed plan. Verify all five headers on `/`, `/r`, and a blog
   route, then test a room join, text/file delivery and reload recovery against
   the public frontend.

For rollback, set `frontend_response_headers_enabled = false` and review/apply
the resulting rule update. Keep management enabled; `prevent_destroy` protects
the entire phase ruleset against accidental removal. A browser that already
received HSTS retains it until expiry, so disabling the rule does not undo that
browser policy immediately.

On 2026-09-09, after updating the token permissions, the response-header phase
was confirmed empty and frontend `deploy-2026-09-09.2` was verified live with
CSP-compatible prerenders. The reviewed full plan created the enabled ruleset:
one resource added, none changed or destroyed. Both flags are now enabled in
the deployment's ignored `terraform.tfvars`; the full post-apply plan reported
no changes and both checks passed.

Public browser checks confirmed all five headers on 15 pages and their assets,
with no CSP violations or uncaught page errors. Separate room checks passed
WebRTC text and byte-exact file delivery, reload recovery with the received
file retained, and same-identity tab replacement under the actual edge policy.

See Cloudflare's [response-transform API workflow](https://developers.cloudflare.com/rules/transform/response-header-modification/create-api/)
and the [version 5 provider ruleset schema](https://registry.terraform.io/providers/cloudflare/cloudflare/5.29.0/docs/resources/ruleset).

## Terraform after this release

This release requires Terraform 1.17.2 or newer, moves hcloud to `~> 1.70` and
Cloudflare to `~> 5.29.0`, and no longer names the `hashicorp/null` provider,
which no resource here uses. Before the first `./deploy/tf init -upgrade`:

1. Back up the state (`deploy/terraform/terraform.tfstate`) to private storage.
2. Check that the state holds no instance of that provider:

   ```bash
   ./deploy/tf state list | grep -E '(^|\.)null_'
   ```

   If this prints nothing, continue with `./deploy/tf init -upgrade` and a
   reviewed plan. If it prints anything, stop, and do not plan or apply: those
   instances are in the state but in no configuration. Terraform keeps the
   `null` provider required by the state, installs it without a version
   constraint, and the next plan destroys them. A `null_*` resource has nothing
   outside Terraform, and with its resource block gone none of its destroy-time
   provisioners run (Terraform's provisioner documentation, "Remove a resource
   block containing a destroy-time provisioner"), so the deliberate way out is
   to remove each one from the state, address by address, after reading it:

   ```bash
   ./deploy/tf state show '<address>'
   ./deploy/tf state rm '<address>'
   ```

   Then list the state again (it must print nothing) and continue.

## Cloudflare provider 5

The server uses Cloudflare provider 5.29.0. The six DNS record addresses
have Terraform `moved` blocks. Their fully qualified DNS names, addresses,
TTL and proxy settings are preserved. The two phase rulesets retain their
resource addresses. Each opted-in phase lists zone rulesets, reads their
rules by ID and blocks the plan when another owner or rule is present. A
synthetic migration from the 4.52.10 schema preserved all six DNS IDs and
the header ruleset with all five policies. Both plans produced zero creates,
changes or deletes. A loopback API fixture added a dashboard rule and the
real 5.29.0 provider refused the plan.

**Existing state.** Use the current 4.x checkout for the following inventory
before switching to the new configuration. Keep the backup private. Terraform
state can contain credentials.

```bash
umask 077
backup="$(mktemp ~/p2party-before-cloudflare-v5.XXXXXXXX)"
./deploy/tf state pull > "$backup"
test -s "$backup"
./deploy/tf state list
```

1. Record the IDs and current values of the managed Cloudflare DNS records
   and rulesets. If `cloudflare_zone_settings_override.frontend_tls[0]`
   exists, read its `initial_settings` using
   `./deploy/tf state show 'cloudflare_zone_settings_override.frontend_tls[0]'`.
   Save the original `always_use_https` and `min_tls_version` values in
   `frontend_tls_previous_settings` in the private variables file. Confirm the
   current values in Cloudflare. If the originals cannot be established,
   reconcile that state before migrating.
2. For a state containing the old TLS override, remove only its Terraform
   ownership with the **4.x** checkout. This command leaves the zone settings
   in place. A state with no override skips this command and both imports.

   ```bash
   ./deploy/tf state rm 'cloudflare_zone_settings_override.frontend_tls[0]'
   ```

3. Switch to this checkout and run `./deploy/tf init -upgrade` and
   `./deploy/tf validate`. For a previously managed override, keep
   `manage_frontend_tls_settings = true` and import the two existing
   settings. Use the actual zone ID.

   ```bash
   ./deploy/tf import 'cloudflare_zone_setting.frontend_tls["always_use_https"]' '<zone-id>/always_use_https'
   ./deploy/tf import 'cloudflare_zone_setting.frontend_tls["min_tls_version"]' '<zone-id>/min_tls_version'
   ```

4. Save and review a normal refreshed plan against the actual state. Confirm
   each existing DNS ID moves in place, existing rulesets retain their IDs,
   and no DNS record, ruleset or unrelated host is created, replaced or
   deleted by the provider migration. Review any changes separately before
   applying that saved plan. Restore the state backup only after reconciling
   remote changes and acquiring the normal state lock.

The v5 setting resource leaves the remote value in place on deletion. The
configuration restores both original values when the operator sets
`manage_frontend_tls_settings = false` while keeping
`frontend_tls_previous_settings`. A never-managed zone keeps that object
null. Destruction is protected against accidentally clearing both inputs.

## Frontend HTTPS and TLS

On 2026-09-09 the apex and dev answered 200 over plain HTTP, www redirected
both HTTP and HTTPS requests to `http://p2party.com/`, and apex, www, cdn and dev
accepted TLS 1.0 and 1.1. On 2026-11-26 the apex still answered 200 over HTTP
and `https://www.p2party.com/` still redirected to `http://p2party.com/`. The www
redirect comes from the www S3 bucket, not from Cloudflare.
[`terraform/p2party_frontend_tls.tf`](terraform/p2party_frontend_tls.tf) and
the header rule above declare the fix in three opt-ins, each defaulting to
`false` so an ordinary server deploy changes none of it:

- `manage_frontend_www_redirect`, then `frontend_www_redirect_enabled`: a
  single-redirect rule sends every `www.p2party.com` request to
  `https://p2party.com` with the same path and query (301), at the edge, before
  the request reaches the bucket. Browsers keep the URL fragment, so an
  invitation's capability survives the redirect. The rule is created disabled;
  the second flag activates it.
- `manage_frontend_tls_settings`: Always Use HTTPS on and minimum TLS 1.3, as
  zone settings, so they apply to every proxied record in the zone, including
  any added after 2026-09-09 (then: apex, www, dev, cdn). Takes effect on apply.
  Cloudflare chooses the edge certificate (ECDSA P-256 on 2026-12-05) and offers
  X25519MLKEM768 by default; it also accepts classical X25519, and this
  setting does not make the hybrid mandatory.
- `frontend_response_headers_all_app_hosts`: the existing header rule matches
  `p2party.com`, `www.p2party.com` and `dev.p2party.com` instead of the apex
  only. cdn is excluded: it serves SDK files to other sites.

**HSTS has one source, the header rule.** The zone HSTS setting is not managed
here and should stay off in the dashboard. Cloudflare's public documentation
gives no accepted range for that setting's max-age, so the rule's two-year value
could fail part-way through an apply. It also does not say what happens when a
response already carries `Strict-Transport-Security`, so two values could be
sent. As a result cdn sends no HSTS header of its own. Browsers that have
visited the apex over HTTPS apply its `includeSubDomains` to cdn as well.

**What this does not fix.** The four proxied hostnames are CNAMEs to S3 website
endpoints, which serve HTTP only and do not listen on port 443. Cloudflare
therefore fetches every page and script from S3 over unauthenticated HTTP across
the internet. Anyone on that path can read or replace the app's JavaScript
before Cloudflare serves it over HTTPS. These settings protect only the hop
between the visitor and Cloudflare. Closing the other hop needs an origin that
terminates TLS with a certificate Cloudflare verifies, and then the zone SSL
mode set to Full (strict). One option is a TLS-terminating CDN in front of the
bucket, for example CloudFront with origin access. That requires the S3 REST
endpoint instead of the website endpoint, which loses the website endpoint's
index documents and redirect rules, so `/r`, directory indexes and the www
redirect must then be handled by CloudFront or Cloudflare rules. The other is
serving the files from Cloudflare itself, for example Pages, so that no public
origin hop remains. This Terraform does not manage the SSL mode. Do not switch
it to Full or Full (strict) while the origin is an S3 website endpoint: with
nothing on port 443, both modes fail.

**Acceptance criteria before retiring this risk:** Inventory the origins of the
apex, www, wallet and CDN. For every HTML, script, worker and WASM route,
demonstrate edge-local serving or certificate-validated HTTPS on every origin
hop, with no HTTP fallback. In staging, an untrusted or wrong-name origin
certificate must fail closed, including on cache misses. Compare uncached
assets to an independently obtained release digest. Exercise `/r/` with an
invitation fragment, deep links, directory indexes, www redirects, wallet
loading, CDN imports, and service-worker update and offline reopen. Record
the results and rollback path before cutover. Browser HTTPS alone does not
verify the origin path.

Before enabling any of them:

1. Website redirects require **Zone → Single Redirect → Edit** on the project zone.
   The separate zone-wide TLS settings require **Zone → Zone Settings → Edit**
   only if enabling that policy. Keep the token in ignored `deploy/.env`.
2. Inspect the `http_request_dynamic_redirect` phase (Rules → Redirect Rules)
   and every Terraform state that might own it. A 403 on the phase-specific
   lookup or ruleset dry run means the token lacks access. If the existing
   project ruleset is outside this state, verify its current rules and import
   the matching ID into `cloudflare_ruleset.frontend_redirects[0]` before planning.
   Keep any additional or independently managed rules in their owning configuration.
   The `./deploy/tf` wrapper checks the live redirect phase before planning or
   applying a rollout, including a saved plan. It reads the phase versions
   directly because a zone-wide ruleset list can omit phases that the token
   cannot inspect. On 2026-09-09 the zone had no
   ruleset in that phase. As with the header rule, the opt-in data source
   refuses a differently named ruleset or any additional rule, and a 403 is an
   unresolved ownership check. Also look for a Page Rule that forwards www; it
   was unreadable on 2026-09-09.
3. Deploy a CSP-compatible build to dev, or remove the dev record and bucket,
   before step 8. The dev page recorded on 2026-09-09 was a January 2025 build.

Roll out one opt-in per reviewed plan, from the repository root, after
`./deploy/tf init -lockfile=readonly` and `./deploy/tf validate`. Each plan
must show only the change named, apart from drift you have reviewed:

4. Set `manage_frontend_www_redirect = true` in ignored `terraform.tfvars`, then
   `./deploy/tf plan -out=tfplan` and `./deploy/tf apply tfplan`. One ruleset
   is added with both rules disabled.
5. Set `frontend_www_redirect_enabled = true`, plan, apply (one ruleset updated
   in place). The first rule adds a slash to public page directories before the S3 website origin can drop a query string. The second rule upgrades HTTP on the apex and redirects www to the HTTPS apex. Both rules apply only to the two website hostnames. Check that `http://p2party.com/r?x=1`, `https://www.p2party.com/r?x=1` and
   `http://www.p2party.com/r?x=1` answer 301 with
   `location: https://p2party.com/r/?x=1`. Check a static download and the Apple association at their original paths over HTTPS.
   The same rule covers the about, changelog, developers, security, self-hosting
   and token pages. For example, the query from `/security?lang=en` should
   reach `https://p2party.com/security/?lang=en`.
6. Before the zone settings, take stock, because they reach every proxied
   record and not only the four above. In the dashboard, list the DNS records
   whose proxy status is Proxied and confirm each one can serve HTTPS at the
   edge. In the zone's analytics, check which TLS versions clients of
   `cdn.p2party.com` use: other sites load the SDK from there, and TLS 1.0,
   1.1 and 1.2 clients lose access in step 7. Write down the current Always Use HTTPS
   and Minimum TLS Version values (SSL/TLS → Edge Certificates); confirm the
   HSTS setting there is off.
7. In the same change, set `frontend_tls_previous_settings` to the two values
   just recorded and `manage_frontend_tls_settings = true`. Review the two
   `cloudflare_zone_setting` entries and apply the saved plan. Check that
   `http://p2party.com/`, `http://dev.p2party.com/` and `http://cdn.p2party.com/`
   answer 301 to HTTPS; that a TLS 1.2 handshake to each of the four hostnames
   is refused (`openssl s_client -tls1_2`, or
   `tools/check-public-tls.sh fallback p2party.com`, whose P-384 line fails on
   Cloudflare's certificate); and that HTTPS responses on the apex still
   carry exactly one
   `strict-transport-security: max-age=63072000; includeSubDomains; preload`.
8. Set `frontend_response_headers_all_app_hosts = true`, plan, apply (the header
   ruleset updated in place). Verify all five headers, including that single
   HSTS value, on dev pages; record which headers the edge-generated www
   redirect carries; then repeat the header rule's browser checks on dev.

If step 7 fails part-way, check both values in Cloudflare against the
private `frontend_tls_previous_settings` object and read both
`cloudflare_zone_setting.frontend_tls` entries in Terraform state. Fix the
reported error and plan again. To restore the original settings, keep the
recorded object, set `manage_frontend_tls_settings = false`, and apply a
reviewed plan that writes both original values. Verify both in Cloudflare.
Keep the object in the private configuration while Terraform owns them.

To roll back the www redirect or expanded headers, set
`frontend_www_redirect_enabled = false` or
`frontend_response_headers_all_app_hosts = false` and review the update. The
rulesets retain their destruction protection. Browsers cache the 301.
Browsers that received HSTS keep it until it expires. Fix the www bucket's own
redirect to `https` as well, so disabling the edge rule does not bring the
downgrade back.

The offline tests in [Frontend response headers](#frontend-response-headers)
also cover these defaults, the disabled first redirect, the redirect phase
ownership checks, the unmanaged zone HSTS setting, the host list, and that each
flag changes only its own resource. Run them from a clean copy as shown there.
