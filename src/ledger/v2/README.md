# Check a ledger v2 move locally

The checker determines whether a signed move is valid under the chain policy, time and ownership records you supply. An accepted reply contains the move identifier, witness hash and output identifiers. It runs offline. Public Testnet 1 has its own deployed verifier and receipt history. [Network status](https://p2party.com/explorer/testnet/) · [V2 rules and reference vectors](https://github.com/p2party/libdemos/tree/7ef6b89f95c5b240dd39df20632fb0da9708c2af/ledger)

## Run a check

On Linux x86-64 the preview 2 executable has SHA-512 `48d9a22134dde6fd68fba0658f97edc3842bbcfcf5e288a7c12126e776465c1db4f30b3e68cb579a7bbd7eff4eaae905c324156ff738dae11a8131f5c595a16f`. On other supported systems use the digest of a trusted build. [Published preview 2](https://github.com/p2party/libdemos/releases/tag/ledger-worker-v2-preview.2)

You need a build of the v2 `demos-ledger-worker`, the SHA-512 of that particular executable from your trusted build or release manifest, and the expected 64-byte rules digest. The digests use lowercase hex. The 259-vector development rules have this digest.

```text
8da203c0ec75da7f6279683f2449abe69affd8b4634855ec217d0a12989fef66fe8e38fac7930fd1942a49c3e95479ba41661da2962fb9a49b6802e80a322b1d
```

Set `WORKER` to an absolute path, `WORKER_SHA512` and `RULES_DIGEST` to those trusted values, and `VECTORS` to the reference `ledger/vectors/v2.json`. The first command selects a public payment example. You can substitute your own JSON object with the same four fields. Times and amounts are unsigned decimal strings. Keys, commitments, IDs and the signed move are lowercase hex with no prefix.

```sh
jq '.vectors[0] | {policy, now_ms, auths, wire}' "$VECTORS" > move.json
bun run ledger:v2:verify "$WORKER" "$WORKER_SHA512" "$RULES_DIGEST" < move.json
```

| Exit | Result                                                                            |
| ---- | --------------------------------------------------------------------------------- |
| 0    | `accepted` with the move ID, witness hash and ordered output IDs                  |
| 1    | `rejected` with the native move rejection code                                    |
| 2    | No verdict. Check the input format, executable, rules pin or worker availability. |

A live node must obtain the policy from its own genesis, the time from the consensus rules, and ownership records from a consistent state. A caller choosing its own records can demonstrate a signature, but cannot establish that the input remains unspent. Agreement about ordering and durable state transitions are separate roadmap items. [Validator roadmap](../../../ROADMAP.md#native-ledger)

For each accepted move, the server independently derives the output identifiers from the move ID and output index. The TypeScript implementation can also reconstruct an ownership commitment from the chain, suite and hashes of the nonce and public key, then reconstruct the exact statement an input owner signs. The tests compare these values against native payments using all four suites. The owner construction adapts the earlier voting-unit commitment to a chain-specific payment. [Implementation](commitments.ts) · [D. Karoukis, _Publicly verifiable delegative democracy with secret voting power_, §3 (2023)](https://arxiv.org/abs/2302.14421v2)

## Embed or test the pool

`createVerifierPool({ executable, sha512, rulesDigest, size })` creates one to sixteen read-only processes. It hashes a private executable copy and checks the compiled rules on every new process. The pool sends one request per worker at a time. At capacity `checkMove` raises `VerifierBusyError` immediately. A timeout, short reply, bad reply or local cryptographic fault discards the worker and retries the same read-only check once. A second failure raises an exception. `close()` stops active checks and reaps every worker. A node must withhold its vote on a local failure. [Pool](verifierPool.ts) · [IPC fields and result types](frames.ts)

```sh
P2PARTY_TEST_V2_WORKER="$WORKER" P2PARTY_TEST_V2_SHA512="$WORKER_SHA512" \
  P2PARTY_TEST_V2_VECTORS="$VECTORS" bun test tests/ledger/v2Worker.test.ts
```

The real-worker test covers all 259 reference cases and compares every identifier of accepted moves. It also checks the same signed payment under another chain ID. Disposable test processes exercise wrong pins, capacity, exit, timeout, partial replies and shutdown. The pool has no signing keys. In the native worker's separate custody mode, ML-DSA uses the 32-byte seed encoding and SLH-DSA stores its three seed elements plus the derived public root. [Massimo et al., RFC 9881, §6 (2025)](https://www.rfc-editor.org/rfc/rfc9881#section-6) · [Bashiri et al., RFC 9909, §7 (2025)](https://www.rfc-editor.org/rfc/rfc9909#section-7)

For a detached signature, call `pool.verifySignature({ suite, context, message, publicKey, signature })`. The context is a byte string and the message is a 64-byte digest. A verified signature returns `true`. An invalid signature, suite or key length returns `false`. Local process or provider failures raise an error. The four-suite tests confirm that changing the context bytes invalidates each otherwise valid payment signature.
