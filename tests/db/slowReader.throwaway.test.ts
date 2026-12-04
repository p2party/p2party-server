/**
 * SEC-SRV-3: a client that stops reading costs a bounded amount of memory and
 * is disconnected, and roster snapshots are rate-limited per identity. Real
 * workers on a throwaway database; the clients stand in for distinct sources
 * through X-Real-IP (signalingWorker.ts).
 *
 * Memory is the worker's resident set as `ps` reports it, so the bounds carry
 * a margin for allocator and garbage-collector noise on a loaded machine.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";

import { admissionLimits, SOCKET_LINGER_MS } from "../../src/utils/admission";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";
import {
  measurement,
  eventually,
  joinRoom,
  login,
  rawJoin,
  rawLogin,
  roomLocator,
  startSignalingWorker,
  upgradeStatus,
  type Frame,
  type RawSession,
  type Session,
  type SignalingWorker,
} from "./signalingWorker";

/** Setup creates more identities than one minute's default allows. */
const SETUP_LIMITS = {
  NEW_IDENTITIES_PER_MINUTE: "10000",
  NEW_IDENTITIES_PER_SOURCE_PER_MINUTE: "10000",
  NEW_IDENTITIES_PER_AGGREGATE_PER_MINUTE: "10000",
  NEW_MEMBERSHIPS_PER_MINUTE: "10000",
  NEW_MEMBERSHIPS_PER_SOURCE_PER_MINUTE: "10000",
  NEW_MEMBERSHIPS_PER_AGGREGATE_PER_MINUTE: "10000",
  NEW_IDENTITIES_PER_COARSE_PREFIX_PER_MINUTE: "10000",
  NEW_MEMBERSHIPS_PER_COARSE_PREFIX_PER_MINUTE: "10000",
};
const RECEIVERS = 32;
const SENDERS = 8;
const ATTACK_MS = 15_000;
/** Allocator and collector noise between two runs of the same load. */
const RSS_NOISE_MIB = 128;
const BACKLOG_MIB = admissionLimits.socketBacklogBytes / 1024 / 1024;

let database: ThrowawayDatabase | undefined;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database?.drop();
});

/** A description whose SDP is just under MAX_SDP_CHARS. */
const largeSdp = "a=x".repeat((256 * 1024) / 3 - 10);

interface RelayRun {
  peakMiB: number;
  receiversEnded: number;
  readerReceived: number;
  readerSent: number;
  readerReceivedLastSecond: boolean;
}

/**
 * Eight members relay maximum-size descriptions at their frame budget to 32
 * receivers; paused or reading as asked. A ninth member reads normally and is
 * sent a small description every 100 ms.
 */
const relayRun = async (paused: boolean): Promise<RelayRun> => {
  const worker = await startSignalingWorker(database!.url, SETUP_LIMITS);
  const receivers: RawSession[] = [];
  const senders: Session[] = [];
  let reader: Session | undefined;
  try {
    const room = roomLocator();
    for (let i = 0; i < RECEIVERS; i++) {
      const receiver = await rawLogin(worker, `198.51.${100 + i}.1`);
      await rawJoin(receiver, room);
      receivers.push(receiver);
    }
    let roomId = "";
    for (let i = 0; i < SENDERS; i++) {
      const sender = await login(worker, { ip: `203.0.${10 + i}.1` });
      roomId = (await joinRoom(sender, room)).roomId as string;
      senders.push(sender);
    }
    reader = await login(worker, { ip: "192.0.2.10" });
    expect((await joinRoom(reader, room)).type).toBe("roomId");
    if (paused) for (const receiver of receivers) receiver.stopReading();
    // Receivers keep answering pings without reading them.
    const pongs = setInterval(() => {
      for (const receiver of receivers)
        receiver.sendJson({ type: "pong", fromPeerId: receiver.id.peerId });
    }, 3000);
    let sent = 0;
    let readerSent = 0;
    let readerAt = 0;
    const readerSeen = () =>
      reader!.received.filter((f: Frame) => f.type === "description").length;
    // 38 frames a second per sender, under the 2400-a-minute budget, one
    // every 25 ms: a sender's inbound queue holds at most 768 KiB, three of
    // these frames, so a burst of four at once would close it with 1013.
    let ticks = 0;
    const tick = setInterval(() => {
      for (const sender of senders) {
        const to = receivers[sent++ % receivers.length]!;
        sender.send({
          type: "description",
          fromPeerId: sender.id.peerId,
          toPeerId: to.id.peerId,
          roomId,
          description: { type: "offer", sdp: largeSdp },
          protocolVersion: 6,
        });
      }
      if (++ticks % 4 !== 0) return;
      senders[0]!.send({
        type: "description",
        fromPeerId: senders[0]!.id.peerId,
        toPeerId: reader!.id.peerId,
        roomId,
        description: { type: "offer", sdp: "v=0" },
        protocolVersion: 6,
      });
      readerSent++;
    }, 25);
    let peakMiB = 0;
    let readerReceivedLastSecond = false;
    const started = Date.now();
    while (Date.now() - started < ATTACK_MS) {
      readerAt = readerSeen();
      await Bun.sleep(1000);
      peakMiB = Math.max(peakMiB, worker.rssMiB());
      readerReceivedLastSecond = readerSeen() > readerAt;
    }
    clearInterval(tick);
    await Bun.sleep(1000);
    // A closed socket's unsent bytes stay until Bun's close timeout ends
    // the connection, within SOCKET_LINGER_MS; the pongs make the ended
    // connection reset, which the paused client then sees.
    if (paused)
      await eventually(
        () => receivers.every((r) => r.ended()),
        SOCKET_LINGER_MS,
        "paused receivers closed",
      ).catch(() => undefined);
    clearInterval(pongs);
    return {
      peakMiB,
      receiversEnded: receivers.filter((r) => r.ended()).length,
      readerReceived: readerSeen(),
      readerSent,
      readerReceivedLastSecond,
    };
  } finally {
    for (const receiver of receivers) receiver.sock.destroy();
    for (const sender of senders) sender.close();
    reader?.close();
    await worker.stop();
  }
};

describeWithThrowawayPostgres("slow readers", () => {
  test("32 paused receivers cost at most their backlog over the reading control, are closed, and a reading member keeps receiving", async () => {
    const control = await relayRun(false);
    const attack = await relayRun(true);
    measurement(
      `slow readers: control peak ${control.peakMiB.toFixed(0)} MiB, paused peak ${attack.peakMiB.toFixed(0)} MiB, paused receivers ended ${String(attack.receiversEnded)}/${String(RECEIVERS)}`,
    );
    // Reading receivers are never closed for back-pressure.
    expect(control.receiversEnded).toBe(0);
    // Each paused receiver can hold at most MAX_SOCKET_BACKLOG_BYTES.
    expect(attack.peakMiB).toBeLessThanOrEqual(
      control.peakMiB + RECEIVERS * BACKLOG_MIB + RSS_NOISE_MIB,
    );
    expect(attack.receiversEnded).toBe(RECEIVERS);
    // The reading member of the same room was served throughout.
    expect(attack.readerReceived).toBeGreaterThanOrEqual(
      Math.floor(attack.readerSent * 0.9),
    );
    expect(attack.readerReceivedLastSecond).toBe(true);
  }, 240_000);

  test("roster snapshots to one identity are limited to the burst plus one per interval, and a paused room does not grow the worker", async () => {
    const worker: SignalingWorker = await startSignalingWorker(
      database!.url,
      SETUP_LIMITS,
    );
    const attackers: RawSession[] = [];
    const sessions: Session[] = [];
    try {
      const room = roomLocator();
      let roomId = "";
      // 100 members whose sockets have closed: memberships persist.
      for (let i = 0; i < 100; i++) {
        const member = await login(worker, {
          ip: `198.18.${Math.floor(i / 4)}.${(i % 4) + 1}`,
        });
        roomId = (await joinRoom(member, room)).roomId as string;
        member.close();
        await member.closedAt;
      }
      for (let i = 0; i < 16; i++) {
        const attacker = await rawLogin(worker, `198.19.${i}.1`);
        await rawJoin(attacker, room);
        attackers.push(attacker);
      }
      // One attacker that reads, to count what the server sends it.
      const counter = await login(worker, { ip: "198.19.200.1" });
      sessions.push(counter);
      await joinRoom(counter, room);
      const honest = await login(worker, { ip: "192.0.2.20" });
      sessions.push(honest);
      await joinRoom(honest, room);
      for (const attacker of attackers) attacker.stopReading();
      const baseline = worker.rssMiB();
      const request = (fromPeerId: string) => ({
        type: "peers",
        fromPeerId,
        roomId,
        rosterRequestId: crypto.randomUUID(),
        protocolVersion: 6,
      });
      const pongs = setInterval(() => {
        for (const attacker of attackers)
          attacker.sendJson({
            type: "pong",
            fromPeerId: attacker.id.peerId,
          });
      }, 3000);
      // About 38 requests a second each, as p9-roster-amplification did.
      const tick = setInterval(() => {
        for (const attacker of attackers)
          for (let k = 0; k < 4; k++)
            attacker.sendJson(request(attacker.id.peerId));
      }, 105);
      // Four a second from the reading attacker: twice the snapshot rate,
      // slow enough that its own ingress queue never overflows.
      const counting = setInterval(() => {
        counter.send(request(counter.id.peerId));
      }, 250);
      const attackSeconds = 20;
      await Bun.sleep((attackSeconds / 2) * 1000);
      // An honest member's own request is answered with a snapshot.
      const asked = request(honest.id.peerId);
      honest.send(asked);
      await eventually(
        () =>
          honest.received.some(
            (f) => f.rosterRequestId === asked.rosterRequestId,
          ),
        10_000,
        "honest snapshot",
      );
      const snapshot = honest.received.find(
        (f) => f.rosterRequestId === asked.rosterRequestId,
      )!;
      expect((snapshot.peers as unknown[]).length).toBe(100 + 16 + 1);
      await Bun.sleep((attackSeconds / 2) * 1000);
      clearInterval(tick);
      clearInterval(counting);
      clearInterval(pongs);
      await Bun.sleep(1000);
      expect(counter.closed).toBeUndefined();
      const grown = worker.rssMiB() - baseline;
      const snapshots = counter.received.filter(
        (f) => f.type === "peers" && f.rosterKind === "snapshot",
      ).length;
      measurement(
        `roster amplification: worker grew ${grown.toFixed(0)} MiB; the reading attacker got ${String(snapshots)} snapshots in ${String(attackSeconds)} s`,
      );
      const intervalSeconds = admissionLimits.rosterSnapshotIntervalMs / 1000;
      expect(snapshots).toBeLessThanOrEqual(
        admissionLimits.rosterSnapshotBurst +
          Math.ceil(attackSeconds / intervalSeconds) +
          2,
      );
      expect(grown).toBeLessThanOrEqual(16 * BACKLOG_MIB + RSS_NOISE_MIB);
    } finally {
      for (const attacker of attackers) attacker.sock.destroy();
      for (const session of sessions) session.close();
      await worker.stop();
    }
  }, 240_000);

  test("a socket closed with unsent bytes keeps counting against its source until they are released", async () => {
    const worker = await startSignalingWorker(database!.url, {
      ...SETUP_LIMITS,
      MAX_CONNECTIONS_PER_IP: "1",
    });
    const sessions: Session[] = [];
    let receiver: RawSession | undefined;
    try {
      const room = roomLocator();
      receiver = await rawLogin(worker, "198.51.77.1");
      await rawJoin(receiver, room);
      const sender = await login(worker, { ip: "203.0.77.1" });
      sessions.push(sender);
      const roomId = (await joinRoom(sender, room)).roomId as string;
      receiver.stopReading();
      const flood = setInterval(() => {
        for (let k = 0; k < 4; k++)
          sender.send({
            type: "description",
            fromPeerId: sender.id.peerId,
            toPeerId: receiver!.id.peerId,
            roomId,
            description: { type: "offer", sdp: largeSdp },
            protocolVersion: 6,
          });
      }, 100);
      const flooded = Date.now();
      await Bun.sleep(3000);
      clearInterval(flood);
      // Closed by now (its backlog passed the limit), but its bytes are
      // still held: the source's one socket stays taken.
      expect(await upgradeStatus(worker, "198.51.77.1")).toBe(429);
      await Bun.sleep(
        Math.max(0, flooded + SOCKET_LINGER_MS + 2000 - Date.now()),
      );
      const next = await login(worker, { ip: "198.51.77.1" });
      sessions.push(next);
      expect(next.closed).toBeUndefined();
    } finally {
      receiver?.sock.destroy();
      for (const session of sessions) session.close();
      await worker.stop();
    }
  }, 120_000);
});
