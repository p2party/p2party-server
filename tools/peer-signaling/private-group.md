# What the signaling server sees in a private group

The browser experiment starts three isolated Chromium contexts. Each person uses the actual room controls. The test passes each private invitation, reply and contact card out of band to the intended recipient. It sends a different random message from each participant, waits for both recipients to display it and checks the authenticated sender on each copy. On the sending browser, it also waits for the sender's own message to appear. The client adds that copy after every intended peer returns an authenticated delivery acknowledgment.

The named-room case starts with a normal v5 login. The host opens **Connection** and chooses **Host a private group**. The other two cases start from **Create a room → Other ways to connect** on the website, or a downloaded single-file client. Each case gets an unmodified signaling worker and a new database with the production migrations. A loopback TCP observer forwards browser traffic byte for byte and counts HTTP upgrade requests and successful WebSocket handshakes. PostgreSQL counters also detect registrations and membership insertions that disappear before the next snapshot. The test discards the database afterward. [Server fixture](./private-group.test.ts) · [Browser interactions](https://github.com/p2party/p2party.com/blob/master/e2e/private-group.mjs)

For the named entry, the test matches the host's v5 authentication and opaque room locator against the sole database identity and membership. It checks every outbound host frame against the usual login, room, roster and heartbeat fields. Private guests must make zero signaling HTTP requests and zero WebSocket attempts. When the guests allow a direct connection, the test closes the entire host browser context and requires a fresh message in each direction between the surviving guests. When they keep their addresses private from each other, it checks that each guest has one physical WebRTC connection to the host. Certificate fingerprints locate both ends of each test connection and stay in memory.

On the website, the web host still sees the requests for the application. In the downloaded-client case, an attempted HTTP(S) request from any of the three browsers fails the test. The tests run without configured STUN discovery or TURN relay servers. Peers still use ICE connectivity checks. A direct guest connection reveals each guest's network address to the other guest. These loopback tests measure what this signaling service receives and what the browsers display.

## Local results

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
