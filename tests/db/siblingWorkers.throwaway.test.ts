/**
 * SIGNALING_WORKERS=N starts N processes of one service on one port
 * (src/signalingWorkers.ts), which share SIGNALING_SIBLING_DIR. Door traffic
 * between them is tested in tests/door/doorWorkers.
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";

import {
  eventually,
  login,
  openDoor,
  startSignalingWorker,
  type Session,
  type SignalingWorker,
} from "./signalingWorker";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";

let database: ThrowawayDatabase | undefined;
const workers: SignalingWorker[] = [];
const sessions: Session[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  for (const worker of workers.splice(0)) await worker.stop();
  await database?.drop();
  database = undefined;
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const siblingDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "p2party-sibling-workers-"));
  dirs.push(dir);
  return dir;
};

/** Count every PendingSignal row written, delivered or not. */
const countQueuedRows = async (db: ThrowawayDatabase) => {
  await db.client.query(`
    CREATE TABLE queued_rows (n integer);
    CREATE FUNCTION count_queued_row() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO queued_rows VALUES (1); RETURN NULL; END $$;
    CREATE TRIGGER count_queued_row AFTER INSERT ON "PendingSignal"
      FOR EACH ROW EXECUTE FUNCTION count_queued_row();`);
  return async () =>
    Number(
      (await db.client.query("SELECT count(*) AS n FROM queued_rows")).rows[0]
        .n,
    );
};

describeWithThrowawayPostgres("sibling signaling processes", () => {
  test("SIGNALING_WORKERS=2 runs two processes on one port that answer as one service", async () => {
    database = await freshDatabase();
    const service = await startSignalingWorker(database.url, {
      SIGNALING_WORKERS: "2",
    });
    workers.push(service);
    const children = () =>
      Bun.spawnSync(["pgrep", "-P", String(service.process.pid)])
        .stdout.toString()
        .trim()
        .split("\n")
        .filter(Boolean);
    await eventually(() => children().length === 1, 15_000, "second worker");
    const serverIds = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const health = (await (
        await fetch(`http://${service.host}/health`)
      ).json()) as { serverId: string };
      serverIds.add(health.serverId);
    }
    expect([...serverIds]).toEqual([service.serverId]);
    const session = await login(service, { ip: "198.51.100.9" });
    sessions.push(session);
    expect((await openDoor(service.host, session)).type).toBe("doorOpened");

    // A worker that exits is started again.
    const [first] = children();
    process.kill(Number(first), "SIGKILL");
    await eventually(
      () => children().length === 1 && children()[0] !== first,
      15_000,
      "worker restarted",
    );

    // Stopping the service stops every worker.
    const remaining = children();
    service.process.kill("SIGTERM");
    await service.process.exited;
    await eventually(
      () =>
        remaining.every(
          (pid) => Bun.spawnSync(["kill", "-0", pid]).exitCode !== 0,
        ),
      10_000,
      "workers stopped",
    );
    workers.splice(workers.indexOf(service), 1);
  }, 60_000);
});
