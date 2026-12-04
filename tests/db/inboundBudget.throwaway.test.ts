/**
 * Inbound frames are inside the memory budget (socketMessageQueue.ts): each
 * socket may queue 768 KiB, and all of a worker's sockets together
 * MAX_QUEUED_INBOUND_BYTES, past which a socket stops being read. Here the
 * database stalls (an exclusive lock on "Peer", which every relay's
 * membership query reads) while every socket sends.
 */
import { afterEach, expect, test } from "bun:test";

import pg from "pg";

import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";
import {
  arrival,
  candidateFrame,
  isCandidate,
  joinRoom,
  login,
  measurement,
  roomLocator,
  startSignalingWorker,
  type Session,
  type SignalingWorker,
} from "./signalingWorker";

const FLOODERS = 120;
const FRAME_CHARS = 100_000;
const FRAMES_EACH = 20;
const BUDGET_MIB = 32;
/** How long the database stalls: under the pool's 5 s acquire timeout. */
const STALL_MS = 4_000;
/**
 * Room on a loaded machine for the resident set's movement apart from the
 * queues (other tests and agents run beside this one).
 */
const NOISE_MIB = 64;

let database: ThrowawayDatabase | undefined;
let worker: SignalingWorker | undefined;
let holder: pg.Client | undefined;
const sessions: Session[] = [];
afterEach(async () => {
  await holder?.query("ROLLBACK").catch(() => undefined);
  await holder?.end().catch(() => undefined);
  holder = undefined;
  for (const session of sessions.splice(0)) session.close();
  await worker?.stop();
  worker = undefined;
  await database?.drop();
  database = undefined;
});

const description = (from: Session, to: Session, roomId: string) => ({
  type: "description",
  fromPeerId: from.id.peerId,
  toPeerId: to.id.peerId,
  roomId,
  description: { type: "offer", sdp: "v=0\r\n" + "a".repeat(FRAME_CHARS) },
  protocolVersion: 7,
});

describeWithThrowawayPostgres("the inbound queue in a database stall", () => {
  test("every socket sending into a stall stays within the stated memory bound with no permanent close, and an honest client is served after it", async () => {
    database = await freshDatabase();
    worker = await startSignalingWorker(database.url, {
      MAX_QUEUED_INBOUND_BYTES: String(BUDGET_MIB * 1024 * 1024),
    });
    const enter = async (ip: string) => {
      const session = await login(worker!, { ip });
      sessions.push(session);
      return session;
    };
    const locator = roomLocator();
    const receiver = await enter("198.51.100.1");
    const honest = await enter("198.51.100.2");
    const absent = await enter("198.51.100.3");
    const room = await joinRoom(receiver, locator);
    const roomId = room.roomId as string;
    await joinRoom(honest, locator);
    await joinRoom(absent, locator);
    absent.close();
    // Each flooder in a /16 of its own, so no per-source budget refuses it.
    const flooders: Session[] = [];
    for (let i = 0; i < FLOODERS; i++) {
      const flooder = await enter(`10.${String(i + 1)}.0.1`);
      expect((await joinRoom(flooder, locator)).type).toBe("roomId");
      flooders.push(flooder);
    }
    await Bun.sleep(500);
    const before = worker.rssMiB();

    holder = new pg.Client({ connectionString: database.url });
    await holder.connect();
    await holder.query("BEGIN");
    await holder.query('LOCK TABLE "Peer" IN ACCESS EXCLUSIVE MODE');
    const stalled = Date.now();
    // Every flooder sends 2 MB of descriptions to a member that is offline,
    // so nothing is sent on; the honest client sends a candidate every half
    // second.
    for (const flooder of flooders)
      for (let i = 0; i < FRAMES_EACH; i++)
        flooder.send(description(flooder, absent, roomId));
    let peak = before;
    let sent = 0;
    while (Date.now() - stalled < STALL_MS) {
      honest.send(
        candidateFrame(honest, receiver, roomId, `honest-${String(sent++)}`),
      );
      for (let i = 0; i < 5; i++) {
        peak = Math.max(peak, worker.rssMiB());
        await Bun.sleep(100);
      }
    }
    await holder.query("ROLLBACK");
    await holder.end();
    holder = undefined;

    // The bound: the budget, plus one frame for each socket that found it
    // full before it was stopped, and the noise margin. Without the budget
    // and with the old 2 MiB per socket, the flooders alone queue 240 MB.
    const bound =
      BUDGET_MIB + (FLOODERS * 2 * FRAME_CHARS) / (1024 * 1024) + NOISE_MIB;
    measurement(
      `inbound stall: rss ${String(before)} -> peak ${String(peak)} MiB (growth ${String(Math.round(peak - before))}, bound ${String(Math.round(bound))})`,
    );
    expect(peak - before).toBeLessThanOrEqual(bound);

    for (let i = 0; i < sent; i++)
      expect(
        await arrival(
          receiver,
          (frame) => isCandidate(frame, `honest-${String(i)}`),
          10_000,
        ),
      ).toBeDefined();
    expect(honest.ws.readyState).toBe(WebSocket.OPEN);
    await Bun.sleep(1_000);
    const codes = flooders
      .map((flooder) => flooder.closed?.code)
      .filter((code): code is number => code !== undefined);
    measurement(`inbound stall: flooders closed ${JSON.stringify(codes)}`);
    for (const code of codes) expect([1003, 1008, 1010]).not.toContain(code);
  }, 120_000);
});
