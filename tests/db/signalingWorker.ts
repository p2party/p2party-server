/**
 * Harness for the attack tests that need a real worker; not a test file.
 *
 * `startSignalingWorker` runs src/index.ts as its own process on a free port,
 * against a throwaway database, with TRUST_LOCAL_PROXY=true. The clients below
 * send an `X-Real-IP` header from loopback, which the worker then accepts as
 * the source address exactly as it accepts Caddy's in production, so one test
 * process can stand in for many sources. No .env file is read.
 *
 * Two clients: `login` uses Bun's WebSocket and answers pings; `rawLogin`
 * speaks RFC 6455 over node:net and can stop reading its socket, as a client
 * that makes the server buffer for it would.
 */
import crypto from "node:crypto";
import net from "node:net";
import { join } from "node:path";
import { freePort } from "./freePort";
export { freePort };

import { loginProof } from "../../src/utils/loginProof";
import { provisionalPeerId } from "../../src/utils/peerIdentity";
import { repositoryRoot } from "./throwawayPostgres";

import type { Subprocess } from "bun";

/**
 * A measurement line from an attack test, printed only when
 * P2PARTY_TEST_MEASUREMENTS=1, so the default test output stays clean.
 */
export const measurement = (line: string): void => {
  if (process.env.P2PARTY_TEST_MEASUREMENTS === "1") console.info(line);
};

/** The door tag secret every worker these tests start shares. */
export const TEST_DOOR_TAG_SECRET =
  "a throwaway door tag secret for tests, over 32 bytes";

export interface SignalingWorker {
  port: number;
  host: string;
  /** The worker's SERVER_ID, as its /health reports it. */
  serverId: string;
  process: Subprocess<"ignore", "pipe" | "ignore", "pipe" | "ignore">;
  /** Lines the worker wrote to stdout and stderr, when `capture` was set. */
  lines: string[];
  /** Resident memory of the worker process, in MiB. */
  rssMiB(): number;
  stop(): Promise<void>;
}

export const startSignalingWorker = async (
  databaseUrl: string,
  settings: Record<string, string> = {},
  capture = false,
  /**
   * The path that answers once the process serves: /health on a signaling
   * worker, the operator descriptor on a process without the signal role.
   */
  ready = "/health",
): Promise<SignalingWorker> => {
  const port = freePort();
  const host = `127.0.0.1:${port}`;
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
        // Required by the signaling role, with no fallback (door/tags.ts).
        DOOR_TAG_SECRET: TEST_DOOR_TAG_SECRET,
        PORT: String(port),
        SIGNALING_BIND_HOST: "127.0.0.1",
        TRUST_LOCAL_PROXY: "true",
        ...settings,
        SIGNALING_HOST: host,
      },
      stdin: "ignore",
      stdout: capture ? "pipe" : "ignore",
      stderr: capture ? "pipe" : "ignore",
    },
  );
  const lines: string[] = [];
  if (capture)
    for (const stream of [child.stdout, child.stderr])
      void (async () => {
        const decoder = new TextDecoder();
        let rest = "";
        for await (const chunk of stream as ReadableStream<Uint8Array>) {
          rest += decoder.decode(chunk, { stream: true });
          const parts = rest.split("\n");
          rest = parts.pop()!;
          lines.push(...parts);
        }
      })();
  const worker: SignalingWorker = {
    port,
    host,
    serverId: "",
    process: child,
    lines,
    rssMiB: () => {
      const out = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(child.pid)]);
      return Number(out.stdout.toString().trim()) / 1024;
    },
    stop: async () => {
      child.kill();
      await child.exited;
    },
  };
  for (let attempt = 0; attempt < 400; attempt++) {
    const health = await fetch(`http://${host}${ready}`).then(
      async (response) =>
        response.ok
          ? ((await response.json()) as { serverId?: string })
          : undefined,
      () => undefined,
    );
    if (health) {
      worker.serverId = health.serverId ?? "";
      return worker;
    }
    if (child.exitCode !== null) break;
    await Bun.sleep(50);
  }
  await worker.stop();
  throw new Error("worker did not become healthy");
};

export interface Identity {
  publicKey: string;
  privateKey: crypto.KeyObject;
  peerId: string;
}

export const newIdentity = (): Identity => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const raw = Buffer.from(
    publicKey.export({ format: "jwk" }).x!,
    "base64url",
  ).toString("hex");
  return { publicKey: raw, privateKey, peerId: provisionalPeerId(raw) };
};

const challengeResponse = (host: string, id: Identity, nonce: string) => ({
  type: "challenge",
  publicKey: id.publicKey,
  challenge: nonce,
  signature: crypto
    .sign(null, loginProof(host, nonce), id.privateKey)
    .toString("hex"),
  protocolVersion: 7,
});

/** A random room locator: 64 bytes as 128 hex digits. */
export const roomLocator = (): string => crypto.randomBytes(64).toString("hex");

export type Frame = Record<string, unknown> & { type: string };

export interface Session {
  ws: WebSocket;
  id: Identity;
  challengeId?: string;
  /** Frames not yet taken by `next`, in arrival order. */
  frames: Frame[];
  /** Every frame received after login, for counting. */
  received: Frame[];
  closed?: { code: number; reason: string };
  closedAt: Promise<{ code: number; reason: string }>;
  send(frame: object): void;
  /** The first frame, queued or arriving, whose type is one of `type`. */
  next(type: string | readonly string[], ms?: number): Promise<Frame>;
  close(): void;
}

export interface LoginOptions {
  /** Sent as X-Real-IP, which the worker trusts from loopback. */
  ip: string;
  id?: Identity;
  origin?: string;
  timeoutMs?: number;
}

/** Open a socket, prove the key and keep answering pings. */
export const login = (
  worker: Pick<SignalingWorker, "host">,
  options: LoginOptions,
): Promise<Session> =>
  new Promise((resolve, reject) => {
    const id = options.id ?? newIdentity();
    const ws = new WebSocket(`ws://${worker.host}/ws`, {
      headers: {
        "x-real-ip": options.ip,
        // What a proxy that trusts this client would read (Caddy's
        // client_ip_headers in tests/db/proxyAffinity); workers ignore it.
        "x-forwarded-for": options.ip,
        ...(options.origin ? { origin: options.origin } : {}),
      },
    } as unknown as string[]);
    const waiters: {
      types: readonly string[];
      resolve: (frame: Frame) => void;
    }[] = [];
    let markClosed!: (close: { code: number; reason: string }) => void;
    const session: Session = {
      ws,
      id,
      frames: [],
      received: [],
      closedAt: new Promise((done) => {
        markClosed = done;
      }),
      send: (frame) => {
        ws.send(JSON.stringify(frame));
      },
      next: (type, ms = 10000) =>
        new Promise((resolveNext, rejectNext) => {
          const types = typeof type === "string" ? [type] : type;
          const found = session.frames.findIndex((f) => types.includes(f.type));
          if (found >= 0) {
            resolveNext(session.frames.splice(found, 1)[0]!);
            return;
          }
          const waiter = { types, resolve: resolveNext };
          waiters.push(waiter);
          setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index < 0) return;
            waiters.splice(index, 1);
            rejectNext(
              new Error(`timed out waiting for ${types.join(" or ")}`),
            );
          }, ms);
        }),
      close: () => {
        ws.close();
      },
    };
    const timer = setTimeout(() => {
      reject(new Error("login timed out"));
      ws.close();
    }, options.timeoutMs ?? 20000);
    ws.onmessage = (event) => {
      const frame = JSON.parse(String(event.data)) as Frame;
      if (frame.type === "authChallenge") {
        session.send(
          challengeResponse(worker.host, id, frame.challenge as string),
        );
        return;
      }
      if (frame.type === "ping") {
        session.send({ type: "pong", fromPeerId: id.peerId });
        return;
      }
      if (frame.type === "challenge") {
        session.challengeId = String(frame.challengeId);
        clearTimeout(timer);
        resolve(session);
        return;
      }
      session.received.push(frame);
      const waiter = waiters.findIndex((w) => w.types.includes(frame.type));
      if (waiter >= 0) waiters.splice(waiter, 1)[0]!.resolve(frame);
      else session.frames.push(frame);
    };
    ws.onclose = (event) => {
      session.closed = { code: event.code, reason: event.reason };
      markClosed(session.closed);
      clearTimeout(timer);
      reject(new Error(`closed ${String(event.code)} ${event.reason}`));
    };
    ws.onerror = () => {};
  });

export const roomRequest = (session: Pick<Session, "id">, locator: string) => ({
  type: "room",
  fromPeerId: session.id.peerId,
  roomLocator: locator,
  roomRequestId: crypto.randomUUID(),
  protocolVersion: 7,
});

/** A relayed ICE candidate from `from` to `to`, told apart by `marker`. */
export const candidateFrame = (
  from: Pick<Session, "id">,
  to: Pick<Session, "id">,
  roomId: string,
  marker: string,
) => ({
  type: "candidate",
  fromPeerId: from.id.peerId,
  toPeerId: to.id.peerId,
  roomId,
  candidate: { candidate: `candidate:${marker}`, sdpMid: "0" },
  protocolVersion: 7,
});

/** Whether `frame` is the candidate `candidateFrame` sent with `marker`. */
export const isCandidate = (frame: Frame, marker: string): boolean =>
  frame.type === "candidate" &&
  (frame.candidate as { candidate?: string } | undefined)?.candidate ===
    `candidate:${marker}`;

/**
 * When (Date.now()) a received frame first matched `matches`, polling every
 * 5 ms; undefined if none did within `ms`.
 */
export const arrival = async (
  session: Pick<Session, "received">,
  matches: (frame: Frame) => boolean,
  ms: number,
): Promise<number | undefined> => {
  const deadline = Date.now() + ms;
  for (;;) {
    if (session.received.some(matches)) return Date.now();
    if (Date.now() > deadline) return undefined;
    await Bun.sleep(5);
  }
};

/** Join a room; resolves to the `roomId` frame or the request's error frame. */
export const joinRoom = async (
  session: Session,
  locator: string,
  ms = 10000,
): Promise<Frame> => {
  session.send(roomRequest(session, locator));
  return session.next(["roomId", "error"], ms);
};

// ------------------------------------------------------------- raw client

const maskedFrame = (payload: Buffer, opcode = 1): Buffer => {
  const key = crypto.randomBytes(4);
  const length = payload.length;
  const head =
    length < 126
      ? Buffer.from([0x80 | opcode, 0x80 | length])
      : length < 65536
        ? Buffer.from([0x80 | opcode, 0x80 | 126, length >> 8, length & 255])
        : (() => {
            const header = Buffer.alloc(10);
            header[0] = 0x80 | opcode;
            header[1] = 0x80 | 127;
            header.writeBigUInt64BE(BigInt(length), 2);
            return header;
          })();
  const body = Buffer.alloc(length);
  for (let i = 0; i < length; i++) body[i] = payload[i]! ^ key[i & 3]!;
  return Buffer.concat([head, key, body]);
};

export interface RawSession {
  sock: net.Socket;
  id: Identity;
  /** Frames not yet taken by `next`. */
  frames: Frame[];
  /** Bytes read from the socket after the upgrade. */
  bytesRead(): number;
  /** The close frame's code once one has been read; undefined before. */
  closeCode(): number | undefined;
  /** Whether the TCP connection has ended or been reset. */
  ended(): boolean;
  sendJson(frame: object): void;
  next(type: string, ms?: number): Promise<Frame>;
  /** Stop reading: the kernel buffers fill, then the server's. */
  stopReading(): void;
  resumeReading(): void;
}

/** Prove a key over a raw socket; frames are parsed until stopReading(). */
export const rawLogin = (
  worker: Pick<SignalingWorker, "host" | "port">,
  ip: string,
  id: Identity = newIdentity(),
): Promise<RawSession> =>
  new Promise((resolve, reject) => {
    const sock = net.connect(worker.port, "127.0.0.1");
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    let read = 0;
    let code: number | undefined;
    let ended = false;
    const waiters: { type: string; resolve: (frame: Frame) => void }[] = [];
    const session: RawSession = {
      sock,
      id,
      frames: [],
      bytesRead: () => read,
      closeCode: () => code,
      ended: () => ended,
      sendJson: (frame) => {
        if (!sock.destroyed)
          sock.write(maskedFrame(Buffer.from(JSON.stringify(frame))));
      },
      next: (type, ms = 10000) =>
        new Promise((resolveNext, rejectNext) => {
          const found = session.frames.findIndex((f) => f.type === type);
          if (found >= 0) {
            resolveNext(session.frames.splice(found, 1)[0]!);
            return;
          }
          const waiter = { type, resolve: resolveNext };
          waiters.push(waiter);
          setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index < 0) return;
            waiters.splice(index, 1);
            rejectNext(new Error(`raw: timed out waiting for ${type}`));
          }, ms);
        }),
      stopReading: () => {
        sock.pause();
      },
      resumeReading: () => {
        sock.resume();
      },
    };
    sock.on("connect", () => {
      sock.write(
        `GET /ws HTTP/1.1\r\nHost: ${worker.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\n` +
          `Sec-WebSocket-Version: 13\r\nX-Real-IP: ${ip}\r\n\r\n`,
      );
    });
    sock.on("error", (error) => {
      ended = true;
      reject(error);
    });
    sock.on("close", () => {
      ended = true;
    });
    sock.on("data", (chunk: Buffer) => {
      if (upgraded) read += chunk.length;
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        if (!buffer.subarray(0, 12).toString().includes("101")) {
          reject(new Error(`upgrade refused: ${buffer.subarray(0, 40)}`));
          return;
        }
        upgraded = true;
        read += buffer.length - end - 4;
        buffer = buffer.subarray(end + 4);
      }
      for (;;) {
        if (buffer.length < 2) return;
        let length = buffer[1]! & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          length = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        if (buffer.length < offset + length) return;
        const opcode = buffer[0]! & 0x0f;
        const payload = buffer.subarray(offset, offset + length);
        buffer = buffer.subarray(offset + length);
        if (opcode === 8) {
          code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          continue;
        }
        if (opcode !== 1) continue;
        const frame = JSON.parse(payload.toString()) as Frame;
        if (frame.type === "authChallenge") {
          session.sendJson(
            challengeResponse(worker.host, id, frame.challenge as string),
          );
          continue;
        }
        if (frame.type === "challenge") {
          resolve(session);
          continue;
        }
        if (frame.type === "ping") continue;
        const waiter = waiters.findIndex((w) => w.type === frame.type);
        if (waiter >= 0) waiters.splice(waiter, 1)[0]!.resolve(frame);
        else session.frames.push(frame);
      }
    });
  });

export const rawJoin = async (
  session: RawSession,
  locator: string,
): Promise<Frame> => {
  session.sendJson(roomRequest(session, locator));
  return session.next("roomId");
};

/** An upgrade attempt's HTTP status, without completing a WebSocket. */
export const upgradeStatus = async (
  worker: Pick<SignalingWorker, "host">,
  ip: string,
  origin?: string,
  { path = "/ws", upgrade = "websocket" } = {},
): Promise<number> => {
  const response = await fetch(`http://${worker.host}${path}`, {
    headers: {
      upgrade,
      connection: "Upgrade",
      "sec-websocket-key": crypto.randomBytes(16).toString("base64"),
      "sec-websocket-version": "13",
      "x-real-ip": ip,
      ...(origin ? { origin } : {}),
    },
  });
  await response.body?.cancel();
  return response.status;
};

/** Resolves once `condition` holds, polling every 50 ms; rejects after `ms`. */
export const eventually = async (
  condition: () => boolean,
  ms: number,
  label: string,
): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await Bun.sleep(50);
  }
};
