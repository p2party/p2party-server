/**
 * A worker whose request pool is saturated keeps its lease (workerLease.ts,
 * dedicatedLeaseConnection). Before the lease had its own connection, a
 * renewal queued behind the pool: a login storm or a slow database held every
 * pooled connection past WORKER_SELF_FENCE_MS, and the worker fenced itself,
 * closing every socket with 1012 and refusing upgrades with 503.
 *
 * Here a test transaction holds an exclusive lock on "Peer", so every login
 * the worker commits waits on it and holds one of its two pooled connections;
 * more logins queue in the pool behind them. The lease, which touches only
 * "Worker", must still renew: for five times the self-fence bound the
 * established socket stays open and upgrades are still admitted. Then the
 * lock is released and the waiting logins complete.
 */
import { afterEach, expect, test } from "bun:test";

import pg from "pg";

import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";
import {
  login,
  startSignalingWorker,
  upgradeStatus,
  type Session,
  type SignalingWorker,
} from "./signalingWorker";

const HEARTBEAT_MS = 300;
const SELF_FENCE_MS = 900;
const LEASE_MS = 1_500;

let database: ThrowawayDatabase | undefined;
let worker: SignalingWorker | undefined;
let holder: pg.Client | undefined;
const sessions: Session[] = [];

afterEach(async () => {
  if (holder) {
    await holder.query("ROLLBACK").catch(() => undefined);
    await holder.end().catch(() => undefined);
    holder = undefined;
  }
  for (const session of sessions.splice(0)) session.close();
  await worker?.stop();
  worker = undefined;
  await database?.drop();
  database = undefined;
});

describeWithThrowawayPostgres("a saturated request pool", () => {
  test("does not fence the worker: its lease renews on its own connection", async () => {
    database = await freshDatabase();
    const url = new URL(database.url);
    url.searchParams.set("connection_limit", "2");
    worker = await startSignalingWorker(url.toString(), {
      WORKER_HEARTBEAT_MS: String(HEARTBEAT_MS),
      WORKER_SELF_FENCE_MS: String(SELF_FENCE_MS),
      WORKER_LEASE_MS: String(LEASE_MS),
      AUTHENTICATION_TIMEOUT_MS: "30000",
    });
    const established = await login(worker, { ip: "198.51.100.1" });
    sessions.push(established);

    holder = new pg.Client({ connectionString: database.url });
    await holder.connect();
    await holder.query("BEGIN");
    await holder.query('LOCK TABLE "Peer" IN ACCESS EXCLUSIVE MODE');

    // Six logins: two hold the pool's connections waiting on the lock, four
    // queue in the pool behind them, and are turned away with 1013 when no
    // connection frees up in time.
    const waiting = Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        login(worker!, {
          ip: `198.51.${String(101 + i)}.1`,
          timeoutMs: 30_000,
        }),
      ),
    );
    await Bun.sleep(5 * SELF_FENCE_MS);

    expect(established.closed).toBeUndefined();
    expect(await upgradeStatus(worker, "198.51.120.1")).toBe(101);
    const health = await fetch(`http://${worker.host}/health`);
    expect(health.status).toBe(200);

    await holder.query("ROLLBACK");
    for (const outcome of await waiting) {
      if (outcome.status === "fulfilled") sessions.push(outcome.value);
      else
        expect(String(outcome.reason)).toBe(
          "Error: closed 1013 Signaling server busy; retry",
        );
    }
    expect(established.closed).toBeUndefined();
    // Once the database answers again, logins go through.
    sessions.push(await login(worker, { ip: "198.51.121.1" }));
  }, 60_000);
});
