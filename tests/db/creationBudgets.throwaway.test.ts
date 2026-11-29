/**
 * SEC-SRV-2: no set of sources can spend a service-wide creation budget.
 * Real workers on throwaway databases, at default limits unless a test says
 * otherwise; clients stand in for distinct sources through X-Real-IP
 * (signalingWorker.ts).
 */
import { afterEach, expect, test } from "bun:test";

import { admissionLimits } from "../../src/utils/admission";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";
import {
  measurement,
  joinRoom,
  login,
  newIdentity,
  roomLocator,
  roomRequest,
  startSignalingWorker,
  type Identity,
  type Session,
  type SignalingWorker,
} from "./signalingWorker";

let database: ThrowawayDatabase | undefined;
const workers: SignalingWorker[] = [];
const sessions: Session[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  for (const worker of workers.splice(0)) await worker.stop();
  await database?.drop();
  database = undefined;
});

const start = async (settings: Record<string, string> = {}) => {
  const worker = await startSignalingWorker(database!.url, settings);
  workers.push(worker);
  return worker;
};

/** Log in, retrying commits that concurrent first logins aborted (1000). */
const loginRetrying = async (
  worker: SignalingWorker,
  ip: string,
  id?: Identity,
): Promise<Session> => {
  for (let attempt = 0; ; attempt++) {
    try {
      const session = await login(worker, { ip, id, timeoutMs: 30_000 });
      sessions.push(session);
      return session;
    } catch (error) {
      if (attempt >= 20 || !/closed 1000/.test(String(error))) throw error;
    }
  }
};

/** Make an identity look created `days` ago. */
const backdate = async (id: Identity, days: number) => {
  await database!.client.query(
    `UPDATE "Peer" SET "createdAt" = now() - make_interval(days => $2) WHERE id = $1`,
    [id.peerId, days],
  );
};

/** Send `count` room requests at once; how many were admitted. */
const burstJoin = async (
  session: Session,
  locators: readonly string[],
): Promise<number> => {
  for (const locator of locators) session.send(roomRequest(session, locator));
  let admitted = 0;
  for (let i = 0; i < locators.length; i++) {
    const frame = await session.next(["roomId", "error"], 20_000);
    if (frame.type === "roomId") admitted++;
  }
  return admitted;
};

describeWithThrowawayPostgres("creation budgets", () => {
  test("20 sources at full speed for two minutes do not stop a 21st source's new identity or an established identity's new room", async () => {
    database = await freshDatabase();
    const worker = await start();
    // Established before the attack, a month old.
    const established = newIdentity();
    (await loginRetrying(worker, "192.0.2.50", established)).close();
    await backdate(established, 30);

    const ATTACK_MS = 120_000;
    const started = Date.now();
    let identities = 0;
    let memberships = 0;
    const attack = Array.from({ length: 20 }, async (_, source) => {
      const ip = `203.0.${source}.1`;
      while (Date.now() - started < ATTACK_MS) {
        let session: Session;
        try {
          session = await loginRetrying(worker, ip);
        } catch {
          // Refused by the source's identity budget (1013): try again
          // at the rate its 60 upgrade attempts a minute allow.
          await Bun.sleep(1000);
          continue;
        }
        identities++;
        // Join new rooms until refused, as the audit's probe did.
        for (;;) {
          const frame = await joinRoom(session, roomLocator()).catch(
            () => undefined,
          );
          if (frame?.type !== "roomId") break;
          memberships++;
          if (Date.now() - started >= ATTACK_MS) break;
        }
        session.close();
      }
    });

    // Halfway through, the victims.
    await Bun.sleep(ATTACK_MS / 2);
    const newcomerStarted = Date.now();
    const newcomer = await loginRetrying(worker, "198.51.100.21");
    const joined = await joinRoom(newcomer, roomLocator());
    const newcomerMs = Date.now() - newcomerStarted;
    expect(joined.type).toBe("roomId");
    const veteran = await loginRetrying(worker, "192.0.2.50", established);
    expect((await joinRoom(veteran, roomLocator())).type).toBe("roomId");

    await Promise.all(attack);
    const minutes = (Date.now() - started) / 60_000;
    measurement(
      `creation budgets: 20 sources made ${String(identities)} identities and ${String(memberships)} memberships in ${minutes.toFixed(1)} min; a new source's identity joined a new room in ${String(newcomerMs)} ms`,
    );
    expect(newcomerMs).toBeLessThan(5000);
    // Each source is held to its own refilling buckets.
    const perSource = (rate: number) => 20 * (rate + rate * minutes) + 20;
    expect(identities).toBeLessThanOrEqual(
      perSource(admissionLimits.newIdentitiesPerSourcePerMinute),
    );
    expect(memberships).toBeLessThanOrEqual(
      perSource(admissionLimits.newMembershipsPerSourcePerMinute),
    );
  }, 300_000);

  test("a new identity cannot join 30 rooms in a second; an established one rejoins its rooms after a restart and joins new ones", async () => {
    database = await freshDatabase();
    let worker = await start();
    const fresh = await loginRetrying(worker, "198.51.100.30");
    const rooms = Array.from({ length: 30 }, () => roomLocator());
    expect(await burstJoin(fresh, rooms)).toBe(
      admissionLimits.newMembershipsPerNewIdentity,
    );

    // A month old, with 20 rooms joined after a restart.
    const veteranId = newIdentity();
    (await loginRetrying(worker, "198.51.101.30", veteranId)).close();
    await backdate(veteranId, 30);
    await worker.stop();
    worker = await start();
    const own = Array.from({ length: 20 }, () => roomLocator());
    let veteran = await loginRetrying(worker, "198.51.101.30", veteranId);
    expect(await burstJoin(veteran, own)).toBe(20);
    veteran.close();
    // Restart again: rejoining those 20 at once is never refused, and a
    // new room on top of them is admitted.
    await worker.stop();
    worker = await start();
    veteran = await loginRetrying(worker, "198.51.101.30", veteranId);
    expect(await burstJoin(veteran, own)).toBe(20);
    expect(await burstJoin(veteran, [roomLocator()])).toBe(1);

    // A source past its identity budget: the next first login closes
    // with 1013, not a bare 1000.
    for (
      let i = 0;
      i < admissionLimits.newIdentitiesPerSourcePerMinute - 1;
      i++
    )
      (await loginRetrying(worker, "198.51.102.30")).close();
    (await loginRetrying(worker, "198.51.102.30")).close();
    const refused = await login(worker, { ip: "198.51.102.30" }).catch(
      (error: unknown) => String(error),
    );
    expect(refused).toBe(
      "Error: closed 1013 Identity admission capacity reached",
    );
  }, 300_000);

  test("at the identity ceiling the memberless tier goes first, then the least recently active offline member makes room", async () => {
    database = await freshDatabase();
    const worker = await start({ MAX_PERSISTENT_IDENTITIES: "6" });
    const members: Identity[] = [];
    const room = roomLocator();
    for (let i = 0; i < 5; i++) {
      const id = newIdentity();
      const session = await loginRetrying(worker, `198.51.${110 + i}.1`, id);
      expect((await joinRoom(session, room)).type).toBe("roomId");
      session.close();
      await session.closedAt;
      members.push(id);
    }
    const memberless = newIdentity();
    const lonely = await loginRetrying(worker, "198.51.120.1", memberless);
    lonely.close();
    await lonely.closedAt;
    // Let the worker's close handlers release every claim first.
    await Bun.sleep(1000);
    // Long offline and over a day old: past every pruning threshold.
    await database.client.query(
      `UPDATE "Peer" SET "createdAt" = now() - interval '30 days', "updatedAt" = now() - interval '20 days', "lastPing" = 0`,
    );
    // The memberless identity makes room for the first newcomer.
    await loginRetrying(worker, "198.51.121.1");
    const { rows: gone } = await database.client.query(
      `SELECT count(*)::int AS n FROM "Peer" WHERE id = $1`,
      [memberless.peerId],
    );
    expect(gone[0].n).toBe(0);
    // Now only offline members and the newcomer remain: the next newcomer
    // replaces the member with the oldest login (all are 0, so the lowest
    // id), and four members remain.
    await loginRetrying(worker, "198.51.122.1");
    const { rows } = await database.client.query(
      `SELECT id FROM "Peer" WHERE id = ANY($1::uuid[])`,
      [members.map(({ peerId }) => peerId)],
    );
    expect(rows).toHaveLength(4);
    expect(rows.map(({ id }) => id)).not.toContain(
      members.map(({ peerId }) => peerId).sort()[0],
    );
    const { rows: total } = await database.client.query(
      'SELECT count(*)::int AS n FROM "Peer"',
    );
    expect(total[0].n).toBe(6);
  }, 120_000);
});
