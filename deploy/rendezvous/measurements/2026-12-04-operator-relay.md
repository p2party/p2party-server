# A shared relay behind two operator origins

On 4 December 2026 a single Linux arm64 instance of the v7 server at `87ca483` ran with the `lookup,relay` roles. It supervised coturn `4.19.2-p2party4`. Its binary matched the executable extracted from the project's SHA-512-checked package. The HTTP grant listener was private. The public UDP and TLS listeners and their bounded allocation range ran inside three isolated Linux network namespaces without default routes.

| Operator or network observation | Result |
| --- | --- |
| Account at the signaling origin | A native Ed25519 origin-bound proof issued a grant. A proof for the other origin was refused. |
| Guest at the primary introduction origin | An active local sponsored seat issued a grant. The signaling origin refused that same seat. An unknown authority was refused. |
| Access to introduction records | A dedicated PostgreSQL login could execute the boolean seat check. Direct reads of bookings and seats were refused. The connection used certificate-verified TLS. |
| TURN via UDP | A client used its account grant to exchange payload with an independent echo peer through an allocated socket. |
| TURN via TLS | A client used its sponsored grant to exchange payload with the same echo peer. The expected TLS name verified against the lab CA. A mismatched name was refused. |
| Network boundaries | The client namespace could route to the private HTTP address, but two SYN packets were dropped. Six packets totaling 768 IP bytes left the configured UDP allocation range. Neither the database URL nor the relay secret was present in the child process environment. |
| Public HTTPS edge | Caddy 2.11.9 served the release templates on macOS loopback with a private test CA. All six combinations of three authorities and the grant or directory path reached their expected upstreams. The grant handler received the original host and port and no forwarded address header. The secondary introduction origin stayed on its own upstream. |

The network lab used HTTP 5942 for grants, UDP 53478, TCP 55443 and allocation ports 56000–56511. TURN payloads used coturn's native test client. These rows measure role ownership, relay carriage and origin selection. Physical mobile networks, browser ICE selection and the production edge require separate observations.
