# Changelog

All notable changes to `@p2party/ledger-client` are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/), and the package adheres to [Semantic Versioning](https://semver.org/). The `-testnet` suffix marks a build for the valueless public testnet; its number counts builds of the same version.

The client's source lives in the `p2party-server` repository, and the validators import that source directly. Each version is released on its own: on npm as `@p2party/ledger-client@<version>`, and as the same tarball, `p2party-ledger-client-<version>.tgz`, with its SHA-512 checksum on the GitHub release tagged `ledger-client-v<version>`. 0.7.2-testnet.1 is on GitHub only. The server's own releases do not carry the client. [How to install it](README.md#install)

## [0.7.2-testnet.2] - 2026-12-06

The same code as 0.7.2-testnet.1, and the first version on npm.

- Install it with `npm install @p2party/ledger-client@0.7.2-testnet.2 --save-exact`. Installing from npm needs no `allow-remote` setting. Packages that use the client depend on its exact npm version.
- npm and the GitHub release carry the identical tarball: npm's `dist.integrity` is the SHA-512 in the `.sha512` file on GitHub, in base64. The README shows how to compare them.
- `package.json` no longer marks the package private, which made npm refuse 0.7.2-testnet.1, and publishes it with public access.
- GitHub Actions packs each version from its tag, creates its GitHub release and stages the same tarball on npm with provenance. The owner approves each version on npm with two-factor authentication.
- To check a rebuild against a release, the README compares the uncompressed tarballs. The compressed bytes depend on the zlib in the Node build that packs them: the same contents packed with Homebrew's Node 26.14.0, which uses the system zlib, and with an official Node build differ after gzip.

## [0.7.2-testnet.1] - 2026-12-06

The first release on GitHub. Its code is 0.7.1-testnet.1's, which was tagged but never offered as a download, except that three error messages now name the ledger instead of the network's former name: "Unsupported ledger move", "Payment expiry is outside the ledger's window" and "Height exceeds the ledger's consensus clock". Nothing matches on their text. Compared with 0.7.0-testnet.1, the last download on p2party.com, it has no runtime npm dependencies (see 0.7.1-testnet.1 below).

- Install the package from its GitHub release URL. The checksum beside it is SHA-512 in the `sha512sum` format. npm 12 needs `allow-remote=root` to install from a URL. The p2party.com downloads stop at 0.7.0-testnet.1.
- The package carries this changelog.
- `native.sha512` pins the SHA-512 of the two compiled WebAssembly files. They are the same bytes as in 0.7.0-testnet.1.
- `native/build-wallet.sh` checks the OpenSSL source archive by SHA-512.
- The README calls the network the testnet and links the genesis file's SHA-512 checksum; the SHA-256 link it gave no longer resolves.

## [0.7.1-testnet.1] - 2026-12-03

The client uses native typed arrays for wire bytes and `TextEncoder` for signing contexts. It has no runtime npm dependencies. Node 26 and current browsers use the built-in hex methods. Older browsers keep strict hex parsing. The ledger wire format and EVM hashes are unchanged.

## [0.7.0-testnet.1] - 2026-11-30

Wallet developers can import the compiled receipt proof verifier, `verifyLogInclusion` from `@p2party/ledger-client/receipt`, in browsers and Node. It is the validator's C implementation in a 6,969-byte WebAssembly module.

## [0.6.0-testnet.1] - 2026-11-30

The client exports the signature suite registry, `signatureSuites`, and reads the network's suite policy with `demos_getSuitePolicy`.

## [0.5.0-testnet.1] - 2026-11-30

Funded networks can pin a payout envelope in genesis. `payoutCapacity` gives the suite-specific capacity, and `signPayoutSeries` signs longer lists in several payments with recoverable change.

## [0.4.0-testnet.1] - 2026-11-30

`signPayout` signs an atomic payout of up to 1,024 ordinary credits on separately funded ledgers. `payoutOutputId` gives a recipient's unit ID from the receipt.

## [0.3.0-testnet.1] - 2026-11-30

From height 4 of the testnet, `signPaymentV2` spends any unspent unit to either generation of public receive request in one payment.

## [0.2.0-testnet.2] - 2026-11-30

The same executable code as 0.2.0-testnet.1, with new installation and signing examples.

## [0.2.0-testnet.1] - 2026-11-30

Native ownership claims and binary payments for the testnet's height-4 upgrade.

## [0.1.0-testnet.0] - 2026-11-27

The first client: chain ID, ledger height and indexed balances through ethers and viem HTTP providers, and native transfers signed with a post-quantum key over the full owner commitment.
