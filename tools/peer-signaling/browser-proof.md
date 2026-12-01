# A volunteer introduces two browsers

Alice and Carol already know each other’s public contact keys. Each has a live WebRTC data channel to Blair, who volunteers to forward an introduction. Can Alice and Carol open a direct channel, keep their offer and answer confidential on both hops, and continue chatting after Blair leaves?

Three separate headless Chromium processes completed that sequence on one machine. In the recorded run, Blair forwarded 5,194 bytes for a fresh p2party session handshake and 131,112 bytes for the encrypted WebRTC offer and answer. Alice and Carol opened their direct channel in 164 ms from the start of the offer. After Blair disconnected, both exchanged and verified a message using the same p2party session on the direct channel. [Recorded run](./browser-result.json)

## What Blair can observe

Blair has two DTLS connections and knows the adjacent peers’ addresses, which two connections it forwarded between, timings, record lengths and direction. Blair can also recognize **both public X25519 identities and their Ed25519 cross-signatures** in the SDK’s handshake. Each sender’s public key and signature appeared together in one forwarded handshake record. Reusing these identities across introductions allows a returning participant to be recognized.

The offer and answer travel inside protocol-v4 encrypted application frames. Each includes a visible root committing to a randomly padded SDK chunk. Blair’s observer found none of the tested plaintext SDP markers for session headers, ICE credentials, candidates or fingerprints. Private signing keys, session secrets and the decrypted descriptions stayed with the endpoint that created or received them. The marker checks only establish what appeared in this particular trace. [SDK handshake implementation](https://github.com/p2party/p2party-js/blob/c2637ed20b230a78a6e3fece0a4c3b852c338521/src/handlers/handshakeCore.ts)

## The cost of the introduction

| Phase in the recorded run    | What was measured                                                                                                                                                                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bootstrap                    | Creating the two starting links in parallel took 147 ms.                                                                                                                                                                                  |
| Authenticate Alice and Carol | Fresh protocol-v4 hybrid ML-KEM-768 session through Blair took 16 ms. Two records carried 2,564 bytes from Alice and three carried 2,630 bytes from Carol.                                                                                |
| Negotiate the direct link    | The 694-byte offer and 692-byte answer each required 65,556 bytes at Blair’s data-channel interface. Each direction carried one tagged root and one tagged padded SDK frame.                                                              |
| Lose a forwarder             | Dropping the encrypted answer while both links stayed open surfaced the 1,200 ms deadline after 1,203 ms. Closing both links after a separate offer surfaced a channel error in 2 ms. The caller closed each unsuccessful direct attempt. |
| Chat while Blair is offline  | Alice and Carol verified 38 and 41 plaintext bytes, respectively sent in opposite directions, in 17 ms total. Blair saw zero additional frames.                                                                                           |

Blair received and forwarded 136,306 application bytes during the successful introduction. Counting both receipt and transmission gives 272,612 bytes across Blair’s two channel interfaces. SCTP, DTLS, UDP/IP, acknowledgments and retransmissions add costs beyond these counts. The large difference between approximately 700 bytes of SDP and 65,556 forwarded bytes per direction comes from the SDK’s fixed-size application records. A reviewed signaling encoding that preserves the required privacy properties is worth measuring before introducing payments.

Three other runs with Bun 1.4.4 and the same SDK and Chromium measured 13–18 ms for the handshake and 160–165 ms from offer through channel open. The browser processes ran on the same host, with one volunteer and one introduction at a time. Mobile radios, wide-area latency, TURN, background tabs, routing load and concurrent introductions require separate measurements.

## Replay the local proof

The runner uses Bun, Playwright with its matching installed Chromium, and an SDK checkout with dependencies installed and its matching `src/cryptography/libcrypto.wasm`. The browser fixture imports the real SDK session and its binary WebRTC transport. Bundling happens in memory. All three pages are served on a temporary loopback HTTP port. The WebRTC connections use UDP host candidates owned by this machine, and the runner checks the actual selected ICE pairs for all three links. The runner prints aggregate counts, durations and assertions.

With the server, `p2party-js` and `p2party.com` checkouts alongside each other, run this from the server repository.

```sh
bun --no-env-file tools/peer-signaling/browser-proof.mjs
```

For another checkout layout, point `P2PARTY_SDK` to the SDK root and `P2PARTY_PLAYWRIGHT` to the installed Playwright module.

```sh
P2PARTY_SDK=/path/to/p2party-js \
P2PARTY_PLAYWRIGHT=/path/to/node_modules/playwright/index.mjs \
bun --no-env-file tools/peer-signaling/browser-proof.mjs
```

The recorded run used Bun 1.4.5, Playwright 1.65.1 and Chromium 159.0.8154.6. Use the SDK revision in the result to reproduce its handshake and application record sizes. The temporary browser profiles disappear when the run finishes. [Runner](./browser-proof.mjs) · [Browser fixture](./browser-peer.mjs)

## What a deployed service still needs

The trusted bootstrap supplies both starting links, the volunteer route, each endpoint’s pinned Ed25519 key and DTLS certificate fingerprint, and a fresh channel identifier. The p2party session itself is newly established through Blair. Only the two starting links use the fixture coordinator for SDP exchange. Alice and Carol check the final direct certificate fingerprints against their pins.

A first-time visitor still needs an invitation or another authenticated introduction, reachable links and a way to choose a volunteer. The normal signaling path remains a possible fallback when the deadline fires. A billing design also needs a definition of delivered service that survives collusion. This proof forwards bytes without issuing credits, recording payments or routing through production.
