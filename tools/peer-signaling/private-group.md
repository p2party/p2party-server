# What the signaling server sees in a private group

The peer-coordinated group delivers live text without creating a room on the signaling worker. Each newcomer exchanges one private invitation and one reply with the coordinator. The browsers verify the signed roster before opening direct connections to newly certified members. The coordinator introduces the guests. **Join with direct connections** authorizes guest-to-guest links with other consenting members. If a pair cannot connect, or a guest chooses **Join through coordinator only**, a signed group message can pass through the coordinator and the recipient supplies its own signed receipt. Eight people use seven physical connections in a star or 28 in a complete mesh. A signed majority of both the old and new rosters certifies each membership change. A disconnected coordinator is replaced by the agreed successor. Peers that independently lost a verified link to an ordinary member can also confirm that person's removal with the coordinator. Admission and role changes create no ledger transactions. [Control protocol and failure cases](https://github.com/p2party/p2party.com/blob/master/docs/rolling-group-membership.md)

The rolling test adds people one at a time through the actual website controls. It checks that every pair has a reciprocal DTLS connection, sends a different message from each browser, verifies the sender label and waits for every intended recipient to acknowledge delivery. It closes the founding browser context, checks that the remaining members agree on exactly one successor, and requires the successor to admit a fresh guest. It then closes an ordinary guest and checks that the remaining roster can resume sending. [Browser test](https://github.com/p2party/p2party.com/blob/master/e2e/rolling-private-group.mjs)

## How we observe signaling

The three-person host-forwarded test starts three isolated Chromium contexts. Each person uses the actual room controls. The test passes each private invitation, reply and contact card out of band to the intended recipient. It sends a different random message from each participant, waits for both recipients to display it and checks the authenticated sender on each copy. On the sending browser, it also waits for the sender's own message to appear. The client adds that copy after every intended peer returns an authenticated delivery acknowledgment.

The named-room case starts with a normal v5 login. The host opens **Connection** and chooses **Host a private group**. The other two cases start from **Create a room → Host a private group** on the website, or a downloaded single-file client. Each case gets an unmodified signaling worker and a new database with the production migrations. A loopback TCP observer forwards browser traffic byte for byte and counts HTTP upgrade requests and successful WebSocket handshakes. PostgreSQL counters also detect registrations and membership insertions that disappear before the next snapshot. The test discards the database afterward. [Server fixture](./private-group.test.ts) · [Browser interactions](https://github.com/p2party/p2party.com/blob/master/e2e/private-group.mjs)

For the named entry, the test matches the host's v5 authentication and opaque room locator against the sole database identity and membership. It checks every outbound host frame against the usual login, room, roster and heartbeat fields. Private guests must make zero signaling HTTP requests and zero WebSocket attempts. When the guests allow a direct connection, the test closes the entire host browser context and requires a fresh message in each direction between the surviving guests. When they keep their addresses private from each other, it checks that each guest has one physical WebRTC connection to the host. Certificate fingerprints locate both ends of each test connection and stay in memory.

On the website, the web host still sees the requests for the application. In the downloaded-client case, an attempted HTTP(S) request from any of the three browsers fails the test. The tests run without configured STUN discovery or TURN relay servers. Peers still use ICE connectivity checks. A direct guest connection reveals each guest's network address to the other guest. These loopback tests measure what this signaling service receives and what the browsers display.

## Peer-coordinated groups

These separate runs use isolated profiles on one machine. In the complete meshes every member sent one text to the whole group. The browser test closed the founder's entire context, checked a common new coordinator, repeated delivery, admitted another guest, then closed an ordinary guest and repeated delivery again. The privacy-star case deliberately kept direct guest links off. Its surviving guests lost their only path when the coordinator closed.

| Starting point and topology                  | Concurrent members | Physical links | Recipient deliveries before departure | After founder loss / after new admission / after ordinary guest loss | Accepted signaling sockets | Guest memberships written |
| -------------------------------------------- | -----------------: | -------------: | ------------------------------------: | -------------------------------------------------------------------- | -------------------------: | ------------------------: |
| Inside a named room, full mesh               |                  4 |              6 |                                    12 | 6 / 12 / 6                                                           |                          1 |                         0 |
| Homepage, full mesh                          |                  3 |              3 |                                     6 | 2 / 6 / 2                                                            |                          0 |                         0 |
| Saved client, full mesh                      |                  8 |             28 |                                    56 | 42 / 56 / 42                                                         |                          0 |                         0 |
| Homepage, guests connect only to coordinator |                  4 |              3 |                                    12 | No surviving physical path                                           |                          0 |                         0 |

All nine profiles used across the eight-person saved-client run made zero HTTP requests. None of the four local database tests above used a configured STUN or TURN server. In a separate stock Chromium run from the saved file, only the founder enabled p2party's STUN lookup. Four people exchanged all 12 intended deliveries over three physical links.

We repeated the two four-person topologies on the published website with stock Chromium on one internet connection. To identify forwarding, the test counts actual outgoing data-channel records during one additional guest broadcast. It excludes the coordinator’s own acknowledgment to the sending guest and samples no payloads.

| External STUN enabled on | Physical links | Deliveries across four broadcasts | Acknowledgments for the additional guest broadcast | Coordinator records sent to the two other guests |
| ------------------------ | -------------: | --------------------------------: | -------------------------------------------------: | -----------------------------------------------: |
| All four people          |              6 |                                12 |                                                  3 |                                                0 |
| Founder only             |              3 |                                12 |                                                  3 |                                                4 |

In the full mesh, the founder's abrupt departure took 16.36 seconds to certify, after which the group admitted a new guest. Both public cases observed zero signaling HTTP requests and WebSockets from all guest profiles. The site served its static files in both cases. Success rates across independent residential and cellular networks have yet to be measured.

## Three-person host-forwarded results

The three isolated browser contexts shared one machine. Each of the three participants sent one message to both peers. The last column counts deliveries of two new messages exchanged after closing the entire host context.

| How the host starts                                            | WebRTC neighbors (host, guest 1, guest 2) | Accepted v5 sockets | Registered identities / memberships | Deliveries with host | Deliveries after host left |
| -------------------------------------------------------------- | ----------------------------------------- | ------------------- | ----------------------------------- | -------------------- | -------------------------- |
| Inside an ordinary named room, both guests allow a direct link | 2, 2, 2                                   | 1                   | 1 / 1                               | 6                    | 2                          |
| Website's Create menu, both guests use the host to forward     | 2, 1, 1                                   | 0                   | 0 / 0                               | 6                    | Host required              |
| Downloaded single-file client, both guests allow a direct link | 2, 2, 2                                   | 0                   | 0 / 0                               | 6                    | 2                          |

Every selected ICE pair used host candidates in this local run. The downloaded file made zero HTTP requests in all three browser contexts. Neither guest opened a signaling socket in any case. Database insert counters recorded zero guest identities, zero guest memberships and zero queued signaling messages across the three cases.

## Run the checks

With the site built and served by its local preview, set `PRIVATE_GROUP_APP_URL` to that preview and `P2PARTY_TEST_POSTGRES_URL` to the disposable loopback PostgreSQL cluster. The database helper creates only fresh random test databases. Specify `P2PARTY_SITE_CHECKOUT` when the website repository is outside its usual sibling directory.

```sh
bun --no-env-file test tools/peer-signaling/private-group.test.ts
```

The summaries contain aggregate request counts, physical peer degree, ICE candidate types, recipient deliveries and database row counts. The fixture keeps room names, addresses, contact cards, invitations, identity keys, message contents and fingerprints out of the results.

The website checkout also runs the published Create flow with a stock Chromium browser. Each participant explicitly enables p2party's STUN lookup. Both guests allow a direct link. The runner allows the site's static downloads and the opted-in STUN service. It intercepts and fails on WebSocket attempts, cross-origin HTTP requests and non-static endpoints. The output shows each physical link's selected ICE candidate types and the numbers of page requests. One local machine supplies the three browser contexts. This check can show whether Chromium gathers a server-reflexive candidate on that network and which candidate pair carries chat.

```sh
P2PARTY_PUBLIC_PRIVATE_GROUP_SMOKE=1 node e2e/private-group.mjs
```

For an already downloaded client, this website command exercises the direct path and host departure without a local server or database.

```sh
P2PARTY_PRIVATE_GROUP_FILE=/path/to/private-group.html node e2e/private-group.mjs
```

For the peer-coordinated checks, use the same local fixture above or run the website harness directly. Set `P2PARTY_GROUP_SIZE` from 3 to 8. Use `P2PARTY_GROUP_TOPOLOGY=star` to decline extra guest links or `available` to accept whichever links are reachable. The default `mesh` requires all reciprocal physical connections and tests succession. Select `P2PARTY_GROUP_STUN=none`, `founder` or `all` to exercise per-browser address discovery. The application defaults to no external STUN service. Public runs request the static client at p2party.com. The saved-file run can complete offline on one machine using loopback candidates.

```sh
P2PARTY_PRIVATE_GROUP_FILE=/path/to/private-group.html P2PARTY_GROUP_SIZE=8 node e2e/rolling-private-group.mjs
P2PARTY_PUBLIC_PRIVATE_GROUP_SMOKE=1 P2PARTY_GROUP_STUN=all node e2e/rolling-private-group.mjs
P2PARTY_PUBLIC_PRIVATE_GROUP_SMOKE=1 P2PARTY_GROUP_STUN=founder P2PARTY_GROUP_TOPOLOGY=available node e2e/rolling-private-group.mjs
```
