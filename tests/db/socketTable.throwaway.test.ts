import crypto from "node:crypto";
/**
 * SEC-SRV-1 and SEC-SRV-9: a few sources cannot hold the socket table. Real
 * workers on a throwaway database; clients stand in for distinct sources
 * through X-Real-IP (signalingWorker.ts). Identity creation is raised for
 * setup speed only, as the audit's probe did.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";

import { admissionLimits } from "../../src/utils/admission";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";
import {
  measurement,
  openDoor,
  login,
  roomLocator,
  startSignalingWorker,
  upgradeStatus,
  type Session,
  type SignalingWorker,
} from "./signalingWorker";

const SOURCES = 64;
const PER_SOURCE = 32;

let database: ThrowawayDatabase | undefined;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database?.drop();
});

/** Log in `count` sockets from `ip`, a few at a time; failures are counted. */
const holdSockets = async (
  worker: SignalingWorker,
  ips: readonly string[],
  sessions: Session[],
): Promise<number> => {
  let refused = 0;
  for (let i = 0; i < ips.length; i += 4) {
    const batch = await Promise.allSettled(
      ips.slice(i, i + 4).map(async (ip) => {
        // Concurrent first logins can abort each other's serializable
        // identity commits, which closes bare (1000); a retry is what a
        // client does too. A refused upgrade is not retried.
        for (let attempt = 0; ; attempt++) {
          try {
            return await login(worker, { ip, timeoutMs: 60_000 });
          } catch (error) {
            if (attempt >= 20 || !/closed 1000/.test(String(error)))
              throw error;
          }
        }
      }),
    );
    for (const result of batch)
      if (result.status === "fulfilled") sessions.push(result.value);
      else refused++;
  }
  return refused;
};

const addresses = (address: (source: number) => string): string[] =>
  Array.from({ length: SOURCES * PER_SOURCE }, (_, i) =>
    address(Math.floor(i / PER_SOURCE)),
  );

describeWithThrowawayPostgres("socket table", () => {
  test("the audit's 64 addresses of one /24 hold only that /24's share at the default table", async () => {
    const worker = await startSignalingWorker(database!.url);
    const sessions: Session[] = [];
    try {
      await holdSockets(
        worker,
        addresses((source) => `203.0.113.${source + 1}`),
        sessions,
      );
      const share = Math.floor(
        (admissionLimits.connections * admissionLimits.aggregateSharePercent) /
          100,
      );
      expect(sessions.filter((s) => !s.closed)).toHaveLength(share);
      expect(await upgradeStatus(worker, "203.0.113.200")).toBe(429);
      const fresh = await login(worker, { ip: "192.0.2.77" });
      sessions.push(fresh);
      expect((await openDoor(worker.host, fresh)).type).toBe("doorOpened");
    } finally {
      for (const session of sessions) session.close();
      await worker.stop();
    }
  }, 300_000);

  test("64 sources x 32 idle sockets filling the table do not lock a fresh source out, and sockets sharing a door are never evicted", async () => {
    // The audit's table size, so 64 x 32 sockets fill it exactly.
    const worker = await startSignalingWorker(database!.url, {
      MAX_CONNECTIONS: String(SOURCES * PER_SOURCE),
    });
    const sessions: Session[] = [];
    try {
      // A door's holder and an arrival in a knock with it, connected before
      // the attack: two identities sharing one door in the socket table.
      const locator = roomLocator();
      const alice = await login(worker, { ip: "192.0.2.10" });
      const bob = await login(worker, { ip: "192.0.2.11" });
      sessions.push(alice, bob);
      expect((await openDoor(worker.host, alice, locator)).type).toBe(
        "doorOpened",
      );
      const knockId = crypto.randomBytes(16).toString("base64url");
      bob.send({
        type: "doorKnock",
        protocolVersion: 8,
        knockId,
        locator,
      });
      expect((await alice.next("doorKnocked")).knockId).toBe(knockId);
      // One /16 per source, so no aggregate or coarse share stops them.
      const refused = await holdSockets(
        worker,
        addresses((source) => `10.${source}.0.1`),
        sessions,
      );
      const attackers = sessions.slice(2);
      measurement(
        `socket table: attackers hold ${String(attackers.filter((s) => !s.closed).length)} sockets; ${String(refused)} logins refused`,
      );
      // The table is full: the attackers' last logins evicted their own
      // longest-idle sockets.
      expect(attackers.filter((s) => !s.closed).length).toBeGreaterThanOrEqual(
        SOURCES * PER_SOURCE - 2 - 64,
      );
      // A fresh source is admitted, logs in and opens a door, by evicting
      // an idle socket with no door.
      for (let i = 0; i < 4; i++) {
        const fresh = await login(worker, { ip: `192.0.2.${77 + i}` });
        sessions.push(fresh);
        expect((await openDoor(worker.host, fresh)).type).toBe("doorOpened");
      }
      await Bun.sleep(500);
      const evicted = attackers.filter((s) => s.closed?.code === 1013);
      expect(evicted.length).toBeGreaterThanOrEqual(4);
      for (const session of evicted)
        expect(session.closed!.reason).toBe("Signaling server is at capacity");
      expect(alice.closed).toBeUndefined();
      expect(bob.closed).toBeUndefined();
      // The two still reach each other.
      bob.send({
        type: "doorFrame",
        protocolVersion: 8,
        knockId,
        seq: 0,
        data: "AAAA",
      });
      expect((await alice.next("doorFrame")).knockId).toBe(knockId);
    } finally {
      for (const session of sessions) session.close();
      await worker.stop();
    }
  }, 600_000);
});
