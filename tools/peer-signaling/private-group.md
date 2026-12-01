# What the signaling server sees in a private group

Private-group v3 delivers live text with a signed roster held by the browsers. From **Create a room → Host a private group**, the founder sends the first invitation. The guest chooses **Join group**, returns the reply privately and is admitted. Browsers automatically establish routes and prepare up to two other members to carry on if the coordinator goes away. A participant can restrict address sharing in **Privacy settings**. A group broadcast waits for each recipient’s signed acknowledgment. [Control protocol and failure cases](https://github.com/p2party/p2party.com/blob/master/docs/rolling-group-membership.md)

The browser fixture sends from every participant and confirms delivery at every intended recipient. It uses reciprocal DTLS certificate fingerprints to measure the physical graph, closes real browser contexts and requires a surviving coordinator to admit a fresh guest. It also closes an ordinary member with fewer direct neighbors than a voting majority. After confirming that departure, the others must exchange messages again. The fixture checks the fully restricted topology, where losing the only path between the remaining guests isolates them. [Browser test](https://github.com/p2party/p2party.com/blob/master/e2e/rolling-private-group.mjs)

## How we observe signaling

The three-person host-forwarded test starts three isolated Chromium contexts. Each person uses the actual room controls. The test passes each private invitation, reply and contact card out of band to the intended recipient. It sends a different random message from each participant, waits for both recipients to display it and checks the authenticated sender on each copy. On the sending browser, it also waits for the sender's own message to appear. The client adds that copy after every intended peer returns an authenticated delivery acknowledgment.

The named-room case starts with a normal v5 login. The host opens **Connection** and chooses **Host a private group**. The other two cases start from **Create a room → Host a private group** on the website, or a downloaded single-file client. Each case gets an unmodified signaling worker and a new database with the production migrations. A loopback TCP observer forwards browser traffic byte for byte and counts HTTP upgrade requests and successful WebSocket handshakes. PostgreSQL counters also detect registrations and membership insertions that disappear before the next snapshot. The test discards the database afterward. [Server fixture](./private-group.test.ts) · [Browser interactions](https://github.com/p2party/p2party.com/blob/master/e2e/private-group.mjs)

For the named entry, the test matches the host's v5 authentication and opaque room locator against the sole database identity and membership. It checks every outbound host frame against the usual login, room, roster and heartbeat fields. Private guests must make zero signaling HTTP requests and zero WebSocket attempts. When the guests allow a direct connection, the test closes the entire host browser context and requires a fresh message in each direction between the surviving guests. When they keep their addresses private from each other, it checks that each guest has one physical WebRTC connection to the host. Certificate fingerprints locate both ends of each test connection and stay in memory.

On the website, the web host still sees the requests for the application. In the downloaded-client case, an attempted HTTP(S) request from any of the three browsers fails the test. The legacy local checks and the default saved v3 client configure no STUN discovery or TURN relay servers. On the v3 website the browser may consult p2party's STUN service to acquire a reachable address. Peers still use ICE connectivity checks. A direct guest connection reveals each guest's network address to the other guest. These loopback tests measure what this signaling service receives and what the browsers display.

## Version 3 delivery and host recovery

On one machine, ten Chromium profiles built 24 physical connections and acknowledged 90 recipient deliveries. A full mesh of ten would require 45 links. A tab crash took 16.74 seconds to detect and certify a replacement. A second six-member trial closed the coordinator and first backup together. The second backup recovered in 18.36 seconds and admitted a newcomer. A prepared pair also kept control of its group after a coordinator crash. In a separate run a late joiner verified 35 membership changes across 55,681 bytes of signed history pages. The tests used real WebRTC channels with no external service. Each timing is one observation and includes browser failure detection where applicable. [Executable experiment](https://github.com/p2party/p2party.com/blob/master/tests/dynamicGroup.browser.mjs)

A separate 12-browser fault test closed an ordinary guest whose three neighbors fell short of the seven votes needed to change the roster. Eight voters independently challenged that member. Three former neighbors witnessed the loss. The room certified the removal in 19.48 seconds and all 11 survivors sent simultaneously, receiving 110 signed deliveries. The replacement joined. When we instead broke only two of the guest’s three links, the guest sent eight authenticated responses on the surviving path and kept its place. [Sparse-member crash and partial-disconnection controls](https://github.com/p2party/p2party.com/blob/master/tests/dynamicGroup.browser.mjs)

The following runs used the real Join and Leave controls with a local signaling worker and disposable PostgreSQL databases. The named-room founder was the only person who registered with signaling. A standalone visitor loaded the website normally. Every saved-client profile completed its run without HTTP requests.

| Starting point and failure                        | Members | Physical links | Signed recipient deliveries before departure | Outcome                                                                                                |
| ------------------------------------------------- | ------: | -------------: | -------------------------------------------: | ------------------------------------------------------------------------------------------------------ |
| Named room, founder tab closed                    |       4 |              6 |                                           12 | Three survivors acknowledged 6 deliveries and their new coordinator admitted a replacement.            |
| Website, founder selected Leave                   |       3 |              3 |                                            6 | Both remaining browsers displayed the same new coordinator after 86 ms in this run.                    |
| Saved client, founder tab closed                  |      12 |             30 |                                          132 | The 11 survivors acknowledged 110 deliveries. After admitting a new person they acknowledged 132 more. |
| Saved client, founder and first backup closed     |       5 |              9 |                                           20 | Three survivors certified a successor, exchanged six acknowledgments and admitted a new person.        |
| Saved client, prepared pair lost its founder      |       2 |              1 |                                            2 | The remaining person admitted someone new. Each received the other’s message.                          |
| Website, all guests restricted sharing to inviter |       4 |              3 |                                           12 | Closing the founder isolated the remaining guests. They issued no new invitations.                     |

In a separate churn run, 17 people joined and left one at a time. A newcomer could still join, validate the preceding history and deliver messages. Stock Chromium/Firefox/WebKit and three WebKit profiles each completed all six recipient deliveries, a planned coordinator handoff and two deliveries between the survivors using the website’s default privacy settings. The answerer gathers local candidates before applying the peer’s offer once to the final connection. Replacing that connection after ICE nominated a path had stalled DTLS in WebKit. Each set of browser profiles shared one Mac. Each of the recovery paths depends on which physical connections and voters survive. [UI and transport checks](https://github.com/p2party/p2party.com/blob/master/e2e/rolling-private-group.mjs)

## Earlier version 2 measurements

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

For legacy compatibility, the harness can use the archived client to create an original three-person invitation, then have the two guests open their invitations in the current website or saved client. The optional public check explicitly enables p2party’s STUN service. It permits static page downloads and fails on WebSocket attempts, cross-origin HTTP requests and non-static endpoints.

```sh
P2PARTY_PUBLIC_PRIVATE_GROUP_SMOKE=1 node e2e/private-group.mjs
```

For an already downloaded client, this website command exercises the direct path and host departure without a local server or database.

```sh
P2PARTY_PRIVATE_GROUP_FILE=/path/to/private-group.html node e2e/private-group.mjs
```

For the current private-group flow, use the same local fixture above or the website harness directly. Set `P2PARTY_GROUP_SIZE` to the number of isolated browser profiles to create. The browser suite covers groups larger than eight, repeated join/leave cycles and loss of two coordinators together. The public run uses the ordinary Join button and the website's default address-lookup setting. The saved client defaults to local candidates. The strict privacy scenario sets address sharing to inviter only on each guest.

```sh
P2PARTY_PRIVATE_GROUP_FILE=/path/to/private-group.html P2PARTY_GROUP_SIZE=12 node e2e/rolling-private-group.mjs
P2PARTY_PUBLIC_PRIVATE_GROUP_SMOKE=1 node e2e/rolling-private-group.mjs
P2PARTY_PUBLIC_PRIVATE_GROUP_SMOKE=1 P2PARTY_GROUP_SIZE=3 P2PARTY_GROUP_DEPARTURE=planned P2PARTY_GROUP_ENGINES=chromium,firefox,webkit node e2e/rolling-private-group.mjs
P2PARTY_PRIVATE_GROUP_FILE=/path/to/private-group.html P2PARTY_GROUP_SIZE=5 P2PARTY_GROUP_DEPARTURE=two-losses node e2e/rolling-private-group.mjs
```
