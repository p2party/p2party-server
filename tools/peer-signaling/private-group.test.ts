import assert from "node:assert/strict";
import { createConnection, createServer, type Socket } from "node:net";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "bun:test";
import {
  freshDatabase,
  repositoryRoot,
  throwawayServerUrl,
} from "../../tests/db/throwawayPostgres";
import { freePort } from "../../tests/db/signalingWorker";
import type { ThrowawayDatabase } from "../../tests/db/throwawayPostgres";

// Inspect the HTTP upgrade header once, then discard it. Traffic is forwarded
// byte for byte to the real worker, including every WebSocket frame.
function firstHeader(socket: Socket, observe: (header: string) => void) {
  let prefix = Buffer.alloc(0);
  const inspect = (data: Buffer) => {
    prefix = Buffer.concat([prefix, data.subarray(0, 16384 - prefix.length)]);
    const end = prefix.indexOf("\r\n\r\n");
    if (end < 0 && prefix.length < 16384) return;
    socket.off("data", inspect);
    observe(end < 0 ? "" : prefix.toString("latin1", 0, end));
    prefix = Buffer.alloc(0);
  };
  socket.on("data", inspect);
}

async function observeIngress(workerPort: number) {
  const counts = {
    tcpConnections: 0,
    requests: 0,
    websocketUpgrades: 0,
    acceptedWebSockets: 0,
  };
  const sockets = new Set<Socket>();
  const observer = createServer((client) => {
    counts.tcpConnections++;
    const upstream = createConnection(workerPort, "127.0.0.1");
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {
        upstream.destroy();
        client.destroy();
      });
    }
    firstHeader(client, (header) => {
      counts.requests++;
      if (
        header.startsWith("GET /ws HTTP/1.1\r\n") &&
        /^upgrade:\s*websocket\s*$/im.test(header)
      )
        counts.websocketUpgrades++;
    });
    firstHeader(upstream, (header) => {
      if (/^HTTP\/1\.1 101\b/.test(header)) counts.acceptedWebSockets++;
    });
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((ready, reject) => {
    observer.once("error", reject);
    observer.listen(0, "127.0.0.1", ready);
  });
  const address = observer.address();
  assert(address && typeof address !== "string");
  return {
    authority: "127.0.0.1:" + address.port,
    counts,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => observer.close(() => done()));
    },
  };
}

// Insert counters detect short-lived registrations that a snapshot would miss.
// These tables and triggers exist only in the freshly created throwaway DB.
async function countRegistrationWrites(db: ThrowawayDatabase) {
  await db.client.query(`
    CREATE TABLE group_test_writes (kind text PRIMARY KEY, n integer NOT NULL);
    CREATE FUNCTION group_test_insert_count() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO group_test_writes VALUES (TG_TABLE_NAME, 1)
      ON CONFLICT (kind) DO UPDATE SET n = group_test_writes.n + 1;
      RETURN NULL;
    END; $$;
    CREATE TRIGGER count_identity AFTER INSERT ON "Peer" FOR EACH ROW EXECUTE FUNCTION group_test_insert_count();
    CREATE TRIGGER count_room AFTER INSERT ON "Room" FOR EACH ROW EXECUTE FUNCTION group_test_insert_count();
    CREATE TRIGGER count_membership AFTER INSERT ON "_PeerRooms" FOR EACH ROW EXECUTE FUNCTION group_test_insert_count();
    CREATE TRIGGER count_signal AFTER INSERT ON "PendingSignal" FOR EACH ROW EXECUTE FUNCTION group_test_insert_count();
  `);
}

async function snapshot(db: ThrowawayDatabase) {
  const {
    rows: [counts],
  } = await db.client.query(`
    SELECT (SELECT count(*)::int FROM "Peer") AS identities,
           (SELECT count(*)::int FROM "Peer" WHERE "serverId" IS NOT NULL AND "socketGeneration" IS NOT NULL) AS active,
           (SELECT count(*)::int FROM "Room") AS rooms,
           (SELECT count(*)::int FROM "_PeerRooms") AS memberships
  `);
  const { rows: writes } = await db.client.query(
    "SELECT kind, n FROM group_test_writes",
  );
  return {
    ...counts,
    inserts: Object.fromEntries(writes.map((r) => [r.kind, r.n])),
  };
}

const preview = new URL(
  process.env.PRIVATE_GROUP_APP_URL ?? "http://127.0.0.1:5379",
);
assert(
  preview.protocol === "http:" &&
    ["localhost", "127.0.0.1"].includes(preview.hostname),
);
const run = throwawayServerUrl ? test : test.skip;
const scenarios: {
  entry: "named" | "standalone" | "offline";
  rolling?: boolean;
  inviterOnly?: boolean;
  departure?: "abrupt" | "planned" | "two-losses";
  churn?: number;
  participantCount?: number;
  directGuests?: boolean;
}[] = [
  ...(process.env.P2PARTY_LEGACY_GROUP_FILE
    ? [
        { entry: "standalone" as const, directGuests: false },
        { entry: "offline" as const, directGuests: true },
      ]
    : []),
  { entry: "named", rolling: true, participantCount: 4 },
  {
    entry: "standalone",
    rolling: true,
    participantCount: 3,
    departure: "planned",
  },
  { entry: "offline", rolling: true, participantCount: 12 },
  { entry: "offline", rolling: true, participantCount: 2 },
  {
    entry: "offline",
    rolling: true,
    participantCount: 5,
    departure: "two-losses",
  },
  { entry: "offline", rolling: true, participantCount: 3, churn: 17 },
  {
    entry: "standalone",
    rolling: true,
    participantCount: 4,
    inviterOnly: true,
  },
];
for (const {
  entry,
  directGuests,
  rolling,
  participantCount,
  inviterOnly,
  departure = "abrupt",
  churn,
} of scenarios) {
  run(
    (rolling
      ? `rolling ${participantCount} members ${departure}${inviterOnly ? " inviter-only privacy" : ""}${churn ? " after churn" : ""}`
      : "legacy three-person") +
      " private group using the " +
      entry +
      " room entry point",
    async () => {
      const db = await freshDatabase();
      let ingress: Awaited<ReturnType<typeof observeIngress>> | undefined;
      let worker: ReturnType<typeof Bun.spawn> | undefined;
      try {
        await countRegistrationWrites(db);
        assert.deepEqual(await snapshot(db), {
          identities: 0,
          active: 0,
          rooms: 0,
          memberships: 0,
          inserts: {},
        });
        const port = freePort();
        ingress = await observeIngress(port);
        worker = Bun.spawn(
          [process.execPath, "--no-env-file", "src/index.ts"],
          {
            cwd: repositoryRoot,
            env: {
              HOME: process.env.HOME,
              PATH: process.env.PATH,
              PORT: String(port),
              DATABASE_URL: db.url,
              SIGNALING_BIND_HOST: "127.0.0.1",
              SIGNALING_HOST: ingress.authority,
            },
            stdin: "ignore",
            stdout: "ignore",
            stderr: "inherit",
          },
        );
        const until = async (condition: () => Promise<boolean>) => {
          for (let i = 0; i < 200; i++) {
            if (await condition()) return;
            if (worker?.exitCode != null)
              throw Error("The signaling worker exited before the checkpoint");
            await Bun.sleep(75);
          }
          throw Error("The signaling checkpoint timed out");
        };
        // Health traffic uses the backend port. The observed ingress sees browsers only.
        await until(async () => {
          const health = await fetch(
            "http://127.0.0.1:" + port + "/health",
          ).catch(() => undefined);
          return (
            health?.ok === true && (await health.json()).protocolVersion === 6
          );
        });
        const n = entry === "named" ? 1 : 0;
        const expected = {
          identities: n,
          active: n,
          rooms: n,
          memberships: n,
          inserts: n ? { Peer: 1, Room: 1, _PeerRooms: 1 } : {},
        };
        const expectedIngress = {
          tcpConnections: n,
          requests: n,
          websocketUpgrades: n,
          acceptedWebSockets: n,
        };
        const checkpoint = async ({ hostClosed = false } = {}) => {
          if (n)
            await until(async () => {
              const status = await snapshot(db);
              return (
                status.memberships === 1 &&
                status.active === (hostClosed ? 0 : 1)
              );
            });
          assert.deepEqual(await snapshot(db), {
            ...expected,
            active: hostClosed ? 0 : n,
          });
          assert.deepEqual(ingress!.counts, expectedIngress);
          if (!n) return;
          const {
            rows: [host],
          } = await db.client.query(`
        SELECT p.id AS peer, p."publicKey" AS key, r.id AS room, r.identifier AS locator
        FROM "_PeerRooms" m JOIN "Peer" p ON p.id=m."A" JOIN "Room" r ON r.id=m."B"
      `);
          // These match the captured host login and room frames in process. Only
          // aggregate counts are returned or printed by the experiment.
          return host;
        };
        const site =
          process.env.P2PARTY_SITE_CHECKOUT ??
          resolve(repositoryRoot, "../p2party.com");
        const browser = await import(
          pathToFileURL(
            resolve(
              site,
              rolling
                ? "e2e/rolling-private-group.mjs"
                : "e2e/private-group.mjs",
            ),
          ).href
        );
        const exercise = rolling
          ? browser.exerciseRollingGroup
          : browser.exercisePrivateGroup;
        const result = await exercise({
          origin: preview.origin,
          signaling: "ws://" + ingress.authority + "/ws",
          checkpoint,
          entry,
          directGuests,
          participantCount,
          inviterOnly,
          departure,
          churn,
          fileUrl: pathToFileURL(
            resolve(site, "dist/downloads/private-group.html"),
          ).href,
        });
        await until(async () => (await snapshot(db)).active === 0);
        assert.deepEqual(await snapshot(db), { ...expected, active: 0 });
        assert.deepEqual(ingress.counts, expectedIngress);
        console.log(
          "PRIVATE_GROUP " +
            JSON.stringify({
              ...result,
              signaling: ingress.counts,
              database: {
                identities: n,
                activeDuringChat: n,
                activeAfterClosing: 0,
                rooms: n,
                memberships: n,
                guestIdentityWrites: 0,
                guestMembershipWrites: 0,
                pendingSignalWrites: 0,
              },
            }),
        );
      } finally {
        if (worker) {
          worker.kill();
          await worker.exited;
        }
        await ingress?.close();
        await db.drop();
      }
    },
    rolling ? 720000 : 180000,
  );
}
