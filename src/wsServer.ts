import type { SwarmRole } from "./swarm/role";
import { httpRoles, type LedgerHandler } from "./httpRoles";
import type { PublicRelay } from "./relay/http";
import type { ServerDirectory } from "./directory";
import type { SignalingIdentityPolicy } from "./utils/signalingIdentity";
import { openDoorIssuer } from "./door/relayIssuer";
import type { RelayGrants } from "./relay/grants";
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
import handleDoorMessage, {
  doorSocketClosed,
  isVerifiedDoorSocket,
  type DoorSocketState,
} from "./door/handleDoorMessage";
import { doorRegistry } from "./door/service";
import {
  closeSocketMessageQueue,
  type SocketMessage,
} from "./utils/socketMessageQueue";
import { handleSocketMessageIngress } from "./utils/socketMessageIngress";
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

export type P2PartyWSMsg = SocketMessage;

export interface P2PartyWSData extends SocketAuthState {
  legacyUpgrade?: boolean;
  /** Every socket speaks protocol 8, door mode (door/). */
  door: DoorSocketState;
  isAlive: boolean;
  pingInterval?: Timer;
  pongTimeout?: Timer;
  messageQueue?: P2PartyWSMsg[];
  messageQueueBytes?: number;
  messageDrain?: Promise<void>;
  messageQueueClosed?: boolean;
  admission?: AdmissionLease;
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
const SHUTDOWN_STAGGER_MS = 500;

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
    swarm?: SwarmRole,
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
      swarm,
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
            if (!isVerifiedDoorSocket(ws))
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
            ws,
            message,
            handleDoorMessageWithEvents,
          );
        },

        drain: (ws: P2PartyWSClient) => {
          noteSocketDrained(ws);
        },

        close: (ws: P2PartyWSClient, _code: number, _message: string) => {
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
          // Its doors keep their keys for the grace, its knocks end, its
          // admission ends (door/registry.ts), its relay grants are returned
          // (door/handleDoorMessage.ts).
          doorSocketClosed(ws, doorIssuer);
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
          // nothing that describes who is using the service: no socket or
          // door counts, no identities.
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

        // Its source, for the knock limits (door/knockLimits.ts). A query
        // such as `?protocol=8`, which the SDK sent before the cutover, is
        // ignored: every socket speaks protocol 8.
        const door: DoorSocketState = { source: admissionSources(address!) };
        if (
          server.upgrade(req, {
            data: {
              publicKey: "",
              door,
              legacyUpgrade: url.searchParams.has("publickey"),
              admission: lease,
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
