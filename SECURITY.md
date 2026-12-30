# Security policy

## Reporting a vulnerability

Please do not open a public issue for an undisclosed vulnerability.

Email `security@p2party.com` with:

- the affected commit or deployed endpoint;
- reproduction steps or a proof of concept;
- the expected security impact; and
- whether you want attribution.

Use synthetic keys, room identifiers, and databases in reproductions. Do not
attach a live identity secret, TURN secret, `.env` file, or user database. Ask
`security@p2party.com` for the current encryption key before sending sensitive
artifacts.

Maintainers will acknowledge receipt, coordinate validation and remediation,
and agree on a disclosure timeline with the reporter. Please allow time for a
fix to reach supported deployments before publishing details.

## Supported version

This branch accepts signaling protocol 8. Deploy the matching server before
updating clients. See the [package manifest](package.json) for the version.

## Cryptographic scope

The server authenticates signaling sockets and authorizes same-room signaling.
The message protocol and cryptographic implementation live in `p2party-js`.
Neither repository has completed an independent third-party security audit;
avoid claims to the contrary.

Visibility depends on the admission path. A signaling operator sees connections
using the same door. An introduction operator can observe booking timing and
network addresses. TURN exposes relay use to its operator. See the
[privacy boundary](OPERATOR.md#privacy-boundary). Reports
that cross the signaling and message-cryptography boundary may still be sent to
`security@p2party.com`; include the affected repository and commit.

## Operational limits

Connection, authentication, message and room admission are bounded; new peer
records are written only after proof of key possession. These limits reduce
resource abuse but do not prove that identities represent distinct people.
Proof of work and passkeys are not part of the production signaling protocol.

Workers sharing a door must use the same PostgreSQL database and door-tag
secret. See [running several workers](OPERATOR.md#several-workers). Every
encrypted PostgreSQL connection verifies its certificate. The supplied
deployment provisions and distributes a database CA over authenticated SSH.
Use `sslmode=disable` only for a disposable local database.
