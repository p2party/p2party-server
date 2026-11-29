import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Supported production runs one signaling process while distributed
 * same-identity fencing remains a nonclaim. Multi-worker routing is retained as
 * an explicit experimental operator opt-in. In that topology each process
 * keeps its own in-memory wsClients map, so a peer pair shares a process only
 * with probability 1/N. Any delivery site that resolves a target socket and
 * does NOT fall back to cross-instance routing silently drops the signal for
 * most pairs — and silently is the operative word: nothing logs, the room
 * simply never forms.
 *
 * These tests are structural on purpose. Exercising the real path needs a live
 * Postgres with LISTEN/NOTIFY, which unit tests must not require; what they can
 * guarantee is that no delivery site regresses to local-only.
 */

// These read the real sources to assert structure, so they must point at
// src/ now that the suite lives in tests/.
const srcRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const utilsDir = join(srcRoot, "utils");

const handlerFiles = readdirSync(utilsDir)
  .filter((f) => f.endsWith(".ts") && !f.includes(".test."))
  .map((f) => ({ name: f, source: readFileSync(join(utilsDir, f), "utf8") }));

const pubsub = readFileSync(join(srcRoot, "pubsub.ts"), "utf8");
const socketAuth = readFileSync(join(utilsDir, "socketAuth.ts"), "utf8");

describe("cross-instance signal routing", () => {
  test("every handler that resolves a socket also routes remotely", () => {
    const localOnly = handlerFiles
      .filter((f) => f.source.includes("wsClients.get("))
      .filter((f) => !f.source.includes("sendToPeer"))
      .map((f) => f.name);

    expect(localOnly).toEqual([]);
  });

  test("sendToPeer never throws, so routing cannot close a healthy socket", () => {
    // The signalling handlers wrap their bodies in try/catch and disconnect the
    // peer on error. If routing threw, a brief database blip would disconnect
    // everyone rather than merely delaying a signal.
    const body = /export const sendToPeer[\s\S]*?\n\};/.exec(pubsub)?.[0] ?? "";
    expect(body).toContain("try {");
    expect(body).toContain("catch");
    expect(body).toMatch(/return false;/);
    // No bare throw inside the routing path.
    expect(/\n\s{2,}throw new Error/.test(body)).toBe(false);
  });

  test("a peer is claimed only after its socket is verified, and registered only after its claim", () => {
    const handleMessage = readFileSync(
      join(utilsDir, "handleMessage.ts"),
      "utf8",
    );
    const authenticated = handleMessage.indexOf("if (authenticated)");
    const activation = handleMessage.indexOf("activateProvedSocket(ws)");
    expect(authenticated).toBeGreaterThan(-1);
    expect(activation).toBeGreaterThan(authenticated);

    // activateVerifiedSocket refuses an unverified socket before it commits
    // (the identity row and the claim, in one transaction), and makes the
    // socket routable here, closing its predecessor, only after the commit.
    // Behaviour: tests/utils/socketActivation.test.ts.
    const body =
      /export const activateVerifiedSocket[\s\S]*?\n\};/.exec(
        socketAuth,
      )?.[0] ?? "";
    const gate = body.indexOf("!ws.data.isVerified");
    const commit = body.indexOf("await commit(peerId)");
    const register = body.indexOf("registerVerifiedSocket(clients, ws)");
    expect(gate).toBeGreaterThan(-1);
    expect(commit).toBeGreaterThan(gate);
    expect(register).toBeGreaterThan(commit);
  });

  test("release compares the claim's owner token: this instance and the socket", () => {
    // Otherwise a slow close clears the claim a successor just took, on this
    // worker or another. Behaviour against PostgreSQL:
    // tests/db/routingClaim.throwaway.test.ts.
    const body =
      /export const releasePeer[\s\S]*?\n\};/.exec(pubsub)?.[0] ?? "";
    expect(body).toContain(
      "where: { id: peerId, serverId: self, socketGeneration }",
    );
    expect(body).toContain("updateMany");
  });

  test("shutdown clears this instance's claims and routing rows", () => {
    const body =
      /export const shutdownPubSub[\s\S]*?\n\};/.exec(pubsub)?.[0] ?? "";
    expect(body).toContain("retireWorker(prisma, SERVER_ID)");
  });

  test("the listener uses its own connection, not the Prisma pool", () => {
    // node-postgres delivers notifications only on the connection that issued
    // LISTEN; a pooled query would land on an arbitrary one and never fire.
    expect(pubsub).toContain("new pg.Client(");
    expect(pubsub).toContain("LISTEN");
  });
});

describe("data ownership", () => {
  test("liveness is the lease alone: no LISTEN session is consulted, and expired workers are swept after each renewal", () => {
    // Behaviour: tests/db/workerLiveness.throwaway.test.ts.
    const init = /export const initPubSub[\s\S]*?\n\};/.exec(pubsub)?.[0] ?? "";
    expect(init.indexOf("runRoutingMaintenance(prisma)")).toBeGreaterThan(
      init.indexOf("startRoutingMaintenance(async"),
    );
    expect(pubsub).not.toContain("pg_stat_activity");
    const lease = readFileSync(join(srcRoot, "db", "workerLease.ts"), "utf8");
    expect(lease).not.toContain("pg_stat_activity");
    const tick =
      /const tick = setInterval\([\s\S]*?WORKER_HEARTBEAT_MS\);/.exec(
        lease,
      )?.[0];
    expect(tick).toContain("sweep()");
  });
  test("shutdown deletes only this instance's rows", () => {
    const body =
      /export const shutdownPubSub[\s\S]*?\n\};/.exec(pubsub)?.[0] ?? "";
    expect(body).toContain("retireWorker(prisma, SERVER_ID)");
  });

  test("nothing in pubsub drops a table or database", () => {
    for (const forbidden of [
      "deleteMany({})",
      "DROP TABLE",
      "DROP DATABASE",
      "TRUNCATE",
      "$executeRawUnsafe",
    ])
      expect(pubsub).not.toContain(forbidden);
  });
});

describe("test isolation", () => {
  test("routing short-circuits before any query when uninitialised", () => {
    // handlePeers and friends are dependency-injected for tests, but sendToPeer
    // uses the module-level prisma singleton. Without this guard a unit test
    // opens a real database connection through the routing path.
    const body = /export const sendToPeer[\s\S]*?\n\};/.exec(pubsub)?.[0] ?? "";
    const guard = body.indexOf("if (!routingQueue) return false;");
    const query = body.indexOf("prisma.");
    expect(guard).toBeGreaterThan(-1);
    expect(query).toBeGreaterThan(guard);
  });
});

describe("startup cannot hang", () => {
  test("the listen client sets connection and query timeouts", () => {
    // index.ts awaits initPubSub before binding the port, and node-postgres
    // defaults connectionTimeoutMillis to 0 (wait forever). A firewall that
    // DROPs makes an unreachable database hang the whole process with no log
    // line — indistinguishable from a health check that just never passes.
    expect(pubsub).toContain("connectionTimeoutMillis: CONNECT_TIMEOUT_MS");
    expect(pubsub).toContain("query_timeout: CONNECT_TIMEOUT_MS");
    expect(pubsub).toContain(
      "const CONNECT_TIMEOUT_MS = databaseDeadlines.listenMs",
    );
  });

  test("a failed connect names the host and clears the client", () => {
    const init = /export const initPubSub[\s\S]*?\n\};/.exec(pubsub)?.[0] ?? "";
    expect(init).toContain("listenClient = undefined;");
    expect(init).toMatch(/could not reach Postgres at \$\{target\}/);
  });
});
