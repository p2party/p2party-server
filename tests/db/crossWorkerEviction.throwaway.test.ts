import { loginProof } from "../../src/utils/loginProof";
import { generateKeyPairSync, sign } from "node:crypto";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";

import pg from "pg";

import {
  startSignalingWorker,
  login as loginSession,
  newIdentity,
} from "./signalingWorker";
import { provisionalPeerId } from "../../src/utils/peerIdentity";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  repositoryRoot,
  type ThrowawayDatabase,
} from "./throwawayPostgres";

import type { Subprocess } from "bun";
import { TEST_DOOR_TAG_SECRET } from "./signalingWorker";

/** A free port from the operating system's ephemeral range (above 5000). */
const freePort = (): number => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  return port;
};

interface Worker {
  port: number;
  serverId: string;
  process: Subprocess;
}

/** The real server, as its own process, on `databaseUrl`; no .env is read. */
const startWorker = async (
  databaseUrl: string,
  settings: Record<string, string> = {},
): Promise<Worker> => {
  const port = freePort();
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "run",
      join(repositoryRoot, "src", "index.ts"),
    ],
    {
      cwd: repositoryRoot,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        DATABASE_URL: databaseUrl,
        DOOR_TAG_SECRET: TEST_DOOR_TAG_SECRET,
        PORT: String(port),
        ...settings,
        SIGNALING_HOST: `127.0.0.1:${port}`,
      },
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  for (let attempt = 0; attempt < 200; attempt++) {
    const health = await fetch(`http://127.0.0.1:${port}/health`).then(
      (response) => response.json() as Promise<{ serverId: string }>,
      () => undefined,
    );
    if (health) return { port, serverId: health.serverId, process: child };
    await Bun.sleep(50);
  }
  child.kill();
  throw new Error("worker did not become healthy");
};

const identity = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = Buffer.from(
    publicKey.export({ format: "jwk" }).x!,
    "base64url",
  ).toString("hex");
  return { key, privateKey };
};

/** A client that authenticates on `port`; resolves once the server says so. */
const login = (
  port: number,
  id: ReturnType<typeof identity>,
  phase = "authentication",
) =>
  new Promise<{
    ws: WebSocket;
    generation: string;
    closed: Promise<{ code: number; reason: string }>;
  }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    let markClosed!: (close: { code: number; reason: string }) => void;
    const closed = new Promise<{ code: number; reason: string }>((done) => {
      markClosed = done;
    });
    ws.onclose = (event) => {
      markClosed({ code: event.code, reason: event.reason });
      reject(new Error(`${phase} closed before login: ${String(event.code)}`));
    };
    ws.onmessage = (event) => {
      const frame = JSON.parse(String(event.data)) as {
        type: string;
        peerId?: string;
        challenge?: string;
        challengeId?: string;
      };
      if (frame.type === "authChallenge")
        ws.send(
          JSON.stringify({
            type: "challenge",
            publicKey: id.key,
            challenge: frame.challenge,
            signature: sign(
              null,
              loginProof(`127.0.0.1:${port}`, frame.challenge!),
              id.privateKey,
            ).toString("hex"),
            protocolVersion: 7,
          }),
        );
      if (frame.type === "challenge")
        resolve({ ws, generation: frame.challengeId!, closed });
    };
  });

let database: ThrowawayDatabase | undefined;
const workers: Worker[] = [];
afterEach(async () => {
  for (const worker of workers.splice(0)) {
    worker.process.kill();
    await worker.process.exited;
  }
  await database?.drop();
  database = undefined;
});

describeWithThrowawayPostgres("cross-worker session fencing", () => {
  test("a login on another worker evicts the older socket with the contract code", async () => {
    database = await freshDatabase();
    const first = await startWorker(database.url);
    workers.push(first);
    const second = await startWorker(database.url);
    workers.push(second);
    expect(second.serverId).not.toBe(first.serverId);

    const id = identity();
    const peerId = provisionalPeerId(id.key);
    const older = await login(first.port, id);
    expect(
      await database.prisma.peer.findUnique({
        where: { id: peerId },
        select: { serverId: true, socketGeneration: true },
      }),
    ).toEqual({ serverId: first.serverId, socketGeneration: older.generation });

    const newer = await login(second.port, id);

    // The first worker is told through its queue and closes the older
    // socket with the contract's replacement close.
    expect(await older.closed).toEqual({
      code: 1008,
      reason: "Replaced by a newer session for this identity",
    });
    expect(newer.ws.readyState).toBe(WebSocket.OPEN);
    expect(
      await database.prisma.peer.findUnique({
        where: { id: peerId },
        select: { serverId: true, socketGeneration: true },
      }),
    ).toEqual({
      serverId: second.serverId,
      socketGeneration: newer.generation,
    });
    // The first worker deletes the eviction row once its drain has closed the
    // socket, which can be just after the client sees the close.
    let queued = await database.prisma.pendingSignal.count();
    for (let attempt = 0; attempt < 100 && queued > 0; attempt++) {
      await Bun.sleep(20);
      queued = await database.prisma.pendingSignal.count();
    }
    expect(queued).toBe(0);
    newer.ws.close();
  }, 60_000);
});

const roomRequest = (
  ws: WebSocket,
  peer: ReturnType<typeof identity>,
  locator: string,
  leave = false,
) => {
  return new Promise<{ type: string; roomId?: string }>((resolve, reject) => {
    const id = crypto.randomUUID();
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Room acknowledgement timed out"));
    }, 4000);
    const onMessage = (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data));
      if (!(
        frame.type === "error" ||
        frame.roomRequestId === id ||
        frame.roomLeaveId === id
      ))
        return;
      cleanup();
      resolve(frame);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Socket closed"));
    };
    function cleanup() {
      clearTimeout(timeout);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("close", onClose);
    }
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
    ws.send(
      JSON.stringify({
        type: leave ? "leaveRoom" : "room",
        fromPeerId: provisionalPeerId(peer.key),
        roomLocator: locator,
        [leave ? "roomLeaveId" : "roomRequestId"]: id,
        protocolVersion: 7,
      }),
    );
  });
};

describeWithThrowawayPostgres("cluster room membership", () => {
  test("competing workers preserve the last room slot, and a restarted owner's successor can rejoin and leave", async () => {
    database = await freshDatabase();
    const settings = { MAX_PEERS_PER_ROOM: "1", MAX_ROOMS_PER_IDENTITY: "1" };
    const first = await startWorker(database.url, settings);
    workers.push(first);
    const second = await startWorker(database.url, settings);
    workers.push(second);
    const a = identity(),
      b = identity();
    const [oldA, oldB] = await Promise.all([
      login(first.port, a, "first process"),
      login(second.port, b, "second process"),
    ]);
    const locator = "ab".repeat(64);
    const replies = await Promise.all([
      roomRequest(oldA.ws, a, locator),
      roomRequest(oldB.ws, b, locator),
    ]);
    expect(replies.map((r) => r.type).sort()).toEqual(["error", "roomId"]);
    const winner = replies[0]!.type === "roomId" ? 0 : 1;
    const holder = winner === 0 ? a : b,
      waiting = winner === 0 ? b : a;
    const standby = winner === 0 ? second : first;
    const waitingSocket = winner === 0 ? oldB.ws : oldA.ws;
    const ownerWorker = winner === 0 ? first : second;
    const roomId = replies[winner]!.roomId!;
    const members = () =>
      database!.prisma.peer.findMany({
        where: { rooms: { some: { id: roomId } } },
        select: { id: true },
      });
    expect(await members()).toEqual([{ id: provisionalPeerId(holder.key) }]);
    ownerWorker.process.kill("SIGKILL");
    await ownerWorker.process.exited;
    workers.splice(workers.indexOf(ownerWorker), 1);
    const reconnected = await login(
      standby.port,
      holder,
      "post-crash replacement",
    );
    expect(await roomRequest(reconnected.ws, holder, locator)).toMatchObject({
      type: "roomId",
      roomId,
    });
    expect(
      (await roomRequest(reconnected.ws, holder, "ef".repeat(64))).type,
    ).toBe("error");
    expect(
      (await roomRequest(reconnected.ws, holder, locator, true)).type,
    ).toBe("roomLeft");
    expect(await members()).toEqual([]);
    expect(await roomRequest(waitingSocket, waiting, locator)).toMatchObject({
      type: "roomId",
      roomId,
    });
    expect(await members()).toEqual([{ id: provisionalPeerId(waiting.key) }]);
    // Simulate an already committed claim replacement before this worker has
    // received its NOTIFY. Its in-memory socket still matches the identity.
    await database.prisma.peer.update({
      where: { id: provisionalPeerId(waiting.key) },
      data: {
        socketGeneration: crypto.randomUUID(),
      },
    });
    await expect(
      roomRequest(waitingSocket, waiting, locator, true),
    ).rejects.toThrow("Socket closed");
    expect(await (winner === 0 ? oldB : oldA).closed).toEqual({
      code: 1008,
      reason: "Replaced by a newer session for this identity",
    });
    expect(await members()).toEqual([{ id: provisionalPeerId(waiting.key) }]);
    await database.prisma.peer.update({
      where: { id: provisionalPeerId(holder.key) },
      data: { serverId: null, socketGeneration: null },
    });
    await expect(roomRequest(reconnected.ws, holder, locator)).rejects.toThrow(
      "Socket closed",
    );
    expect((await reconnected.closed).code).toBe(1012);
  }, 60000);
});

describeWithThrowawayPostgres("identity commit concurrency", () => {
  test("returning and new identities authenticate together", async () => {
    database = await freshDatabase();
    const worker = await startSignalingWorker(database.url);
    try {
      const returning = Array.from({ length: 32 }, newIdentity);
      await database.prisma.peer.createMany({
        data: returning.map(({ publicKey, peerId }) => ({
          id: peerId,
          publicKey,
          lastPing: Date.now(),
        })),
      });
      const ids = [...returning, ...Array.from({ length: 16 }, newIdentity)];
      const clients = await Promise.all(
        ids.map((id, i) =>
          loginSession(worker, { id, ip: `198.${i + 1}.1.1` }),
        ),
      );
      expect(clients.length).toBe(48);
      expect(
        await database.prisma.peer.count({
          where: { serverId: worker.serverId },
        }),
      ).toBe(48);
      for (const client of clients) client.close();
    } finally {
      await worker.stop();
    }
  }, 60_000);
});

describeWithThrowawayPostgres("a stale tab's room request", () => {
  test("the older tab must not win: a leave from a socket replaced on another worker closes it 1008 before its eviction arrives", async () => {
    database = await freshDatabase();
    const first = await startSignalingWorker(database.url);
    const second = await startSignalingWorker(database.url);
    const id = newIdentity();
    const locator = "cd".repeat(64);
    const holder = new pg.Client({ connectionString: database.url });
    try {
      const older = await loginSession(first, { id, ip: "198.51.100.1" });
      older.send({
        type: "room",
        fromPeerId: id.peerId,
        roomLocator: locator,
        roomRequestId: crypto.randomUUID(),
        protocolVersion: 7,
      });
      expect((await older.next(["roomId", "error"])).type).toBe("roomId");

      // Hold the queue so the first worker cannot hear of the replacement:
      // the second worker's eviction row waits behind this lock, and so does
      // any drain pass of the first.
      await holder.connect();
      await holder.query("BEGIN");
      await holder.query('LOCK TABLE "PendingSignal" IN ACCESS EXCLUSIVE MODE');
      const newer = await loginSession(second, { id, ip: "198.51.100.2" });
      // The older tab, still current on its worker, leaves its room.
      older.send({
        type: "leaveRoom",
        fromPeerId: id.peerId,
        roomLocator: locator,
        roomLeaveId: crypto.randomUUID(),
        protocolVersion: 7,
      });
      const closed = await older.closedAt;
      // What the SDK does with a close: retry it unless it is permanent
      // (PERMANENT_SIGNALING_CLOSE_CODES in the SDK). A retry would log in
      // again and replace the newer tab, the older session winning.
      let retried: Awaited<ReturnType<typeof loginSession>> | undefined;
      if (![1003, 1008, 1010].includes(closed.code))
        retried = await loginSession(first, { id, ip: "198.51.100.1" });
      await holder.query("ROLLBACK");
      expect(closed).toEqual({
        code: 1008,
        reason: "Replaced by a newer session for this identity",
      });
      expect(retried).toBeUndefined();
      await Bun.sleep(500);
      expect(newer.ws.readyState).toBe(WebSocket.OPEN);
      expect(
        await database.prisma.peer.findUnique({
          where: { id: id.peerId },
          select: { serverId: true },
        }),
      ).toEqual({ serverId: second.serverId });
      newer.close();
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end().catch(() => undefined);
      await first.stop();
      await second.stop();
    }
  }, 60_000);
});
