# P2Party Testnet 1

This is a public development network for experimenting with native post-quantum transfers. The 128 genesis units have weight one and no monetary value. A single signaling validator orders transfers. Anyone can query units and receipts or submit a correctly signed transfer. The testnet has no public mint.

| Setting                  | Value                                                                |
| ------------------------ | -------------------------------------------------------------------- |
| JSON-RPC                 | `https://signaling.p2party.com/rpc`                                  |
| Health                   | `https://signaling.p2party.com/rpc/health`                           |
| Native ledger ID         | `0x09a0ffa8e6af6aeb11d26671c6c76648965d60509cc3b7a1a4b454b6ec73c760` |
| Ethereum client chain ID | `1345474644` (`0x50325054`)                                          |
| Genesis SHA-256          | `38d42d50a5a6d5ceb43fd6f63235e542716b1df5ccff59161c5fd7810aed17c6`   |
| Signing suites           | 1 = ML-DSA-65, 2 = SLH-DSA-SHA2-192s                                 |

Every receive commitment is single-use. Generate a fresh wallet key and nonce locally. To request one test unit, open a public issue titled **Testnet unit request** on the public p2party-js issue tracker with the version-2 **public payment request** exported by the wallet. Keep the private key and nonce in your wallet. The operator first upgrades the selected genesis unit to its own format-2 commitment, then pays the public request and returns the final output ID. Use that ID to verify the result and spend it. [Public testnet guide](https://github.com/p2party/p2party-js/blob/master/docs/testnet-1.md) · [Request a test unit](https://github.com/p2party/p2party-js/issues/new) · [Public genesis](https://p2party.com/downloads/testnet-1/genesis.json) · [Genesis checksum](https://p2party.com/downloads/testnet-1/genesis.json.sha256)

Download the npm package or its source archive from the P2Party website. Each file has a companion SHA-256 checksum. [Wallet package](https://p2party.com/downloads/testnet-1/p2party-ledger-client-0.2.0-testnet.2.tgz) · [Package checksum](https://p2party.com/downloads/testnet-1/p2party-ledger-client-0.2.0-testnet.2.tgz.sha256) · [Client source](https://p2party.com/downloads/testnet-1/p2party-ledger-client-0.2.0-testnet.2-source.tar.gz) · [Source checksum](https://p2party.com/downloads/testnet-1/p2party-ledger-client-0.2.0-testnet.2-source.tar.gz.sha256)

## Operator grants

Build the wallet library from its lockfile in `clients/evm` using `npm ci && npm run build`. On the operator's controller select one unspent input from the public genesis. Pipe the decrypted custody file to the grant command. Save the recipient’s format-2 public request as a JSON file. The command checks the live chain and upgrade rules before signing. An interruption between the ownership upgrade and the payment can be recovered by running the same command for the same input and request. It returns the confirmed receipt, including after a later spend. The old suite-and-commitment command can retrieve a historical grant. Put only the public receipt in the issue.

```sh
ansible-vault view --vault-password-file "$VAULT_PASSWORD_HELPER" "$TESTNET_CUSTODY_VAULT" |
  node deploy/testnet/grant-unit.mjs "$GENESIS_UNIT_ID" "$PUBLIC_REQUEST_FILE"
```

To exercise the grant without opening a vault or contacting the public validator, run `npm --prefix clients/evm run build` and `node --test deploy/testnet/grant-unit.test.mjs` from the repository root. The fixtures check both signatures, recovery after lost replies and a retry after the recipient spends the unit.

## Roadmap

Testnet 1 exercises algorithm selection, exact receipt recovery, double-spend protection and native currency access through ethers and viem. Distributed proof-of-stake ordering, independent validators, staking and recovery policies, denominations that can be split or joined, and mainnet supply decisions are future work. Testnet balances have no entitlement to future issuance. [Native verifier](https://github.com/p2party/libdemos/tree/master/ledger)
