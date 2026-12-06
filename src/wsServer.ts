import { httpRoles, type LedgerHandler } from "./httpRoles";
import type { PublicRelay } from "./relay/http";
import type { ServerDirectory } from "./directory";
import type { SignalingIdentityPolicy } from "./utils/signalingIdentity";
import { openDoorIssuer } from "./door/relayIssuer";
import type { RelayGrants } from "./relay/grants";
import type { GrantSource } from "./relay/sourceGrants";
import type { HostedGateway } from "./rendezvous/gateway";
import { requireSignalingHost } from "./utils/loginProof";
import {
  admission,
  admissionAddress,
  admissionLimits,
  admissionPool,
  admissionSources,
  isAllowedOrigin,
  type AdmissionLease,
} from "./utils/admission";
import { mayLinger, noteSocketDrained } from "./utils/socketSend";

import handleConnection from "./utils/handleConnection";
import handleMessage from "./utils/handleMessage";
import handleDoorMessage, {
  doorSocketClosed,
  isVerifiedDoorSocket,
  type DoorSocketState,
} from "./door/handleDoorMessage";
import { DOOR_PROTOCOL_QUERY, DOOR_PROTOCOL_VERSION } from "./door/protocol";
import { doorRegistry } from "./door/service";
import {
  closeSocketMessageQueue,
  type SocketMessage,
} from "./utils/socketMessageQueue";
import { handleSocketMessageIngress } from "./utils/socketMessageIngress";
import { isCurrentVerifiedSocket } from "./utils/socketAuth";
import { retireClosedSocketAndAnnounce } from "./utils/handlePeers";
import { siblingSocketGone } from "./pubsub";
import { healthServerId, reusesPort } from "./signalingWorkers";
import {
  PROTOCOL_VERSION_MISMATCH_CLOSE_CODE,
  PROTOCOL_VERSION_MISMATCH_REASON,
  SIGNALING_PATH,
  SIGNALING_PROTOCOL_VERSION,
} from "./utils/signalingProtocol";
import { SERVER_VERSION } from "./version";

import type { Server, ServerWebSocket } from "bun";
import type { SocketAuthState } from "./utils/socketAuth";
import type { MembershipState } from "./utils/roomMembership";

export type P2PartyWSMsg = SocketMessage;

export interface P2PartyWSData extends SocketAuthState, MembershipState {
  legacyUpgrade?: boolean;
  /** Set on a socket that speaks protocol 8, door mode (door/). */
  door?: DoorSocketState;
  isAlive: boolean;
  pingInterval?: Timer;
  pongTimeout?: Timer;
  messageQueue?: P2PartyWSMsg[];
  messageQueueBytes?: number;
  messageDrain?: Promise<void>;
  messageQueueClosed?: boolean;
  admission?: AdmissionLease;
  /** The client's network source (admission.ts), for its relay grants. */
  source?: GrantSource;
  authenticationTimeout?: Timer;
  authenticationDeadline?: number;
  /** Set once the socket became its identity's current socket. */
  becameCurrent?: boolean;
}

/** ServerWebSocket with server-bound identity and authentication state. */
export type P2PartyWSClient = ServerWebSocket<P2PartyWSData>;

/** Interface that defines the event handlers for a BunnyWS server */
export interface P2PartyWSEvents {
  open: (ws: P2PartyWSClient) => void;
  message: (ws: P2PartyWSClient, msg: P2PartyWSMsg) => void;
  close: (ws: P2PartyWSClient) => void;
}

/** Spread retries from one planned restart across half a second. */
export const SHUTDOWN_STAGGER_MS = 500;

export const wsClients = new Map<string, P2PartyWSClient>();

export class P2PartyWS {
  private server: Server<P2PartyWSData>;
  /** Set by stop: every connection is ended, so none still holds bytes. */
  private stopping = false;
  private readonly sockets = new Set<P2PartyWSClient>();

  /**
   * @param port - The port number to listen on
   * @param events - An object containing event handlers
   */
  constructor(
    port: number,
    events: P2PartyWSEvents,
    signalingHost = requireSignalingHost(process.env.SIGNALING_HOST),
    ledgerHandler?: LedgerHandler,
    canServe: () => boolean = () => true,
    ledgerBodyBytes = 68 * 1024,
    identityPolicy?: SignalingIdentityPolicy,
    relay?: RelayGrants,
    hosted?: HostedGateway,
    directory?: ServerDirectory,
    publicGrants?: PublicRelay,
  ) {
    // Door relay grants: this process's relay role, or the relay host's
    // (door/relayIssuer.ts).
    const doorIssuer = openDoorIssuer(process.env, relay, signalingHost);
    const http = httpRoles(
      ledgerHandler,
      ledgerBodyBytes,
      hosted,
      directory,
      publicGrants,
    );
    this.server = Bun.serve({
      // Several workers of one service share the port (signalingWorkers.ts).
      reusePort: reusesPort(),
      // Allows the body, queued admission and dispatch deadlines (10.5 s in total).
      idleTimeout: 15,
      ...(http.maxBodyBytes && { maxRequestBodySize: http.maxBodyBytes }),
      websocket: {
        open: (ws: P2PartyWSClient) => {
          this.sockets.add(ws);
          if (!canServe()) {
            ws.close(1012, "Signaling worker restarting");
            return;
          }
          if (ws.data.legacyUpgrade) {
            ws.close(
              PROTOCOL_VERSION_MISMATCH_CLOSE_CODE,
              PROTOCOL_VERSION_MISMATCH_REASON,
            );
            return;
          }
          // From now on the socket can be evicted for a newcomer to a full
          // table, least valuable first (socketTable.ts).
          ws.data.admission?.attach(
            (code, reason) => {
              ws.close(code, reason);
            },
            () => mayLinger(ws),
            () => {
              ws.terminate();
            },
            () => ws.readyState === 1,
          );
          ws.data.authenticationDeadline =
            performance.now() + admissionLimits.authenticationTimeoutMs;
          ws.data.authenticationTimeout = setTimeout(() => {
            if (
              ws.data.door
                ? !isVerifiedDoorSocket(ws)
                : !isCurrentVerifiedSocket(wsClients, ws)
            )
              ws.close(1013, "Authentication timed out");
          }, admissionLimits.authenticationTimeoutMs);
          handleConnection(ws);
        },

        message: (ws: P2PartyWSClient, message: P2PartyWSMsg) => {
          if (!canServe()) {
            ws.close(1012, "Signaling worker restarting");
            return;
          }
          return handleSocketMessageIngress(
            wsClients,
            ws,
            message,
            ws.data.door
              ? handleDoorMessageWithEvents
              : handleMessageWithEvents,
          );
        },

        drain: (ws: P2PartyWSClient) => {
          noteSocketDrained(ws);
        },

        close: async (ws: P2PartyWSClient, _code: number, _message: string) => {
          this.sockets.delete(ws);
          closeSocketMessageQueue(ws);
          // Bytes it may still hold stay counted until Bun frees them
          // (SOCKET_LINGER_MS in admission.ts gives the rule); a stop ends
          // the connection, which frees them.
          ws.data.admission?.closed(!this.stopping && mayLinger(ws));
          if (ws.data.authenticationTimeout)
            clearTimeout(ws.data.authenticationTimeout);
          if (ws.data.pongTimeout) clearTimeout(ws.data.pongTimeout);
          if (ws.data.pingInterval) clearInterval(ws.data.pingInterval);
          // A door-mode socket holds nothing in PostgreSQL and no identity
          // claim: its doors keep their keys for the grace, its knocks end,
          // its admission ends (door/registry.ts), its relay grants are
          // returned (door/handleDoorMessage.ts).
          if (ws.data.door) {
            doorSocketClosed(ws, doorIssuer);
            ws.terminate();
            events.close(ws);
            return;
          }
          // A reconnect can replace this peer's registry entry before the old
          // socket's close event runs, or be committing its own claim while it
          // does. Never evict that successor or clear its claim.
          // releasePeer is guarded on SERVER_ID for the same reason: it must not
          // clear a claim another instance has already taken. Only a release
          // that cleared the claim, so the identity's last socket closed,
          // announces the identity offline to its rooms (handlePeers.ts).
          const wasCurrent = wsClients.get(ws.data.peerId) === ws;
          if (this.stopping) {
            if (wasCurrent) wsClients.delete(ws.data.peerId);
          } else await retireClosedSocketAndAnnounce(ws);
          if (wasCurrent)
            siblingSocketGone(ws.data.peerId, ws.data.socketGeneration);
          ws.terminate();
          events.close(ws);
        },

        idleTimeout: 60, // 60 seconds
        maxPayloadLength: 1024 * 1024, // 1mb
        // Every server-originated frame goes through sendBounded, which
        // refuses a frame that would pass this limit and closes the socket
        // with 1013 first. Bun's own limit is the backstop.
        // MAX_SOCKET_BACKLOG_BYTES in admission.ts gives the value's reason.
        backpressureLimit: admissionLimits.socketBacklogBytes,
        closeOnBackpressureLimit: true,
      },

      fetch(req: Request, server: Server<P2PartyWSData>) {
        const url = new URL(req.url);

        const response = http.dispatch(
          req,
          url,
          () => server.requestIP(req)?.address,
        );
        if (response) return response;
        // Upgrade tokens are case-insensitive (RFC 9110).
        const upgrade = req.headers.get("upgrade")?.trim().toLowerCase();
        // Sockets are served on SIGNALING_PATH alone, in every worker: an
        // upgrade elsewhere is refused, so no route around the proxy's
        // per-source placement (deploy/ansible/templates/Caddyfile.j2) can
        // open one.
        if (upgrade !== undefined && url.pathname !== SIGNALING_PATH)
          return new Response(
            `WebSocket upgrades are served on ${SIGNALING_PATH} only`,
            { status: 400 },
          );
        if (upgrade !== "websocket") {
          // Everything else here needs an authenticated socket, which means a
          // deploy could not be verified without a valid Ed25519 key. Report
          // the two things an operator has to check after a rollout, and
          // nothing that describes who is using the service: no peer counts,
          // no room counts, no identities.
          //
          // serverId distinguishes instances behind the load balancer, so
          // repeated calls confirm every worker was actually replaced rather
          // than one answering every time.
          if (url.pathname === "/health") {
            return Response.json(
              {
                status: "ok",
                protocolVersion: SIGNALING_PROTOCOL_VERSION,
                version: SERVER_VERSION,
                serverId: healthServerId(),
              },
              { headers: { "cache-control": "no-store" } },
            );
          }
          // Acceptance test R4.2 reads the sizes of the door maps; counts
          // only, and only in a worker a test started with the hook on.
          if (
            url.pathname === "/test/doors" &&
            process.env.P2PARTY_TEST_HOOKS === "1"
          )
            return Response.json(doorRegistry.counts(), {
              headers: { "cache-control": "no-store" },
            });

          return new Response("Upgrade required", { status: 426 });
        }

        const address = admissionAddress(
          server.requestIP(req)?.address,
          req.headers.get("x-real-ip"),
          process.env.TRUST_LOCAL_PROXY === "true",
        );
        if (!canServe())
          return new Response("Worker temporarily unavailable", {
            status: 503,
            headers: { "retry-after": "1" },
          });
        // Browsers send Origin and a page cannot change it: a disallowed
        // origin is refused, and only a trusted one draws on the trusted
        // pool of per-source budgets (admission.ts).
        const origin = req.headers.get("origin");
        if (!isAllowedOrigin(origin))
          return new Response("Origin not allowed", { status: 403 });
        const lease = address
          ? admission.reserve(address, admissionPool(origin))
          : undefined;
        if (!lease)
          // A source past its own budgets is told to slow down; a table
          // with nothing left to evict is overloaded.
          return address && admission.lastRefusal === "capacity"
            ? new Response("Signaling server is at capacity", {
                status: 503,
                headers: { "retry-after": "30" },
              })
            : new Response("Signaling admission limit reached", {
                status: 429,
                headers: { "retry-after": "60" },
              });

        // Until the site's cutover a socket chooses door mode in its URL
        // (door/protocol.ts); its first frame already names protocol 8.
        const door: DoorSocketState | undefined =
          url.searchParams.get(DOOR_PROTOCOL_QUERY) ===
          String(DOOR_PROTOCOL_VERSION)
            ? { source: admissionSources(address!) }
            : undefined;
        if (
          server.upgrade(req, {
            data: {
              publicKey: "",
              ...(door && { door }),
              legacyUpgrade: url.searchParams.has("publickey"),
              admission: lease,
              source: admissionSources(address!),
              peerId: "",
              challengeNonce: "",
              challengeId: "",
              socketGeneration: "",
              isVerified: false,
              isAuthenticating: false,
              isAlive: true,
            },
          })
        )
          return; // do not return a Response

        lease.release();
        return new Response("Upgrade failed", { status: 500 });
      },
      port,
      hostname: process.env.SIGNALING_BIND_HOST,
    });

    function handleDoorMessageWithEvents(
      ws: P2PartyWSClient,
      message: P2PartyWSMsg,
    ) {
      return handleDoorMessage(
        ws,
        message,
        events,
        signalingHost,
        identityPolicy,
        doorIssuer,
      );
    }

    function handleMessageWithEvents(
      ws: P2PartyWSClient,
      message: P2PartyWSMsg,
    ) {
      return handleMessage(
        ws,
        message,
        events,
        signalingHost,
        identityPolicy,
        relay,
      );
    }
  }

  get port() {
    return this.server.port!;
  }

  /**
   * Stop listening and end every connection, which frees every socket's
   * unsent bytes: the close handlers release their seats at once, and every
   * linger still pending ends (admission.settleLingering), its timer cleared.
   */
  fence(): void {
    for (const ws of this.sockets) {
      ws.data.isVerified = false;
      closeSocketMessageQueue(ws);
      ws.close(1012, "Signaling worker restarting");
    }
  }

  async drain(): Promise<void> {
    this.stopping = true;
    const draining = this.server.stop(false);
    const clients = [...this.sockets];
    const batch = Math.max(1, Math.ceil(clients.length / 20));
    for (let i = 0; i < clients.length; i += batch) {
      if (i) await Bun.sleep(SHUTDOWN_STAGGER_MS / 20);
      for (const ws of clients.slice(i, i + batch)) {
        ws.data.isVerified = false;
        closeSocketMessageQueue(ws);
        ws.close(1012, "Signaling worker restarting");
      }
    }
    await draining;
    admission.settleLingering();
  }

  stop(): void {
    this.stopping = true;
    void this.server.stop(true);
    admission.settleLingering();
  }
}
