/**
 * Door mode across the workers of one service, as deployed: three workers,
 * a port each (SIGNALING_PORT_PER_WORKER), sibling links over Unix sockets.
 * Caddy places each /24 or /48 on one worker, so a holder and its arrivals
 * usually sit on different workers: a knock must reach the holder's worker
 * and the session's frames come back the same way, with nothing written to
 * PostgreSQL (acceptance test R4.3 of 08-one-room-spec.md).
 */
import { afterAll, beforeAll, expect, test } from "bun:test";

import {
  startSignalingWorker,
  type SignalingWorker,
} from "../db/signalingWorker";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "../db/throwawayPostgres";
import {
  arrive,
  doorLogin,
  forKnock,
  newDoorKey,
  newLocator,
  openDoor,
  sendEnd,
  sendKnock,
  serveDoor,
  type DoorSession,
} from "./doorClient";

const WORKERS = 3;
let database: ThrowawayDatabase | undefined;
let service: SignalingWorker | undefined;
const sessions: DoorSession[] = [];
let queuedRows: () => Promise<number>;
let nextAddress = 1;
const ip = () => {
  const n = nextAddress++;
  return `10.20.${String(n)}.1`;
};

/** A socket on worker `i`'s own port, signing for the service's host. */
const on = async (i: number, address = ip()) => {
  const session = await doorLogin(
    {
      host: `127.0.0.1:${String(service!.port + i)}`,
      signHost: service!.host,
    },
    { ip: address },
  );
  sessions.push(session);
  return session;
};

interface Counts {
  holdings: number;
  knocks: number;
  sockets: number;
}
const counts = async (i: number): Promise<Counts> =>
  (await (
    await fetch(`http://127.0.0.1:${String(service!.port + i)}/test/doors`)
  ).json()) as Counts;

/** Doors in their grace, as the database holds them. */
const graces = async (): Promise<number> =>
  Number(
    (
      await database!.client.query(
        `SELECT count(*) AS n FROM "Door" WHERE "graceUntil" IS NOT NULL`,
      )
    ).rows[0].n,
  );

describeWithThrowawayPostgres("door mode across three workers", () => {
  beforeAll(async () => {
    database = await freshDatabase();
    await database.client.query(`
      CREATE TABLE queued_rows (n integer);
      CREATE FUNCTION count_queued_row() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN INSERT INTO queued_rows VALUES (1); RETURN NULL; END $$;
      CREATE TRIGGER count_queued_row AFTER INSERT ON "DoorSignal"
        FOR EACH ROW EXECUTE FUNCTION count_queued_row();`);
    queuedRows = async () =>
      Number(
        (await database!.client.query("SELECT count(*) AS n FROM queued_rows"))
          .rows[0].n,
      );
    service = await startSignalingWorker(database.url, {
      SIGNALING_WORKERS: String(WORKERS),
      SIGNALING_PORT_PER_WORKER: "true",
      P2PARTY_TEST_HOOKS: "1",
    });
    for (let i = 1; i < WORKERS; i++)
      for (let attempt = 0; ; attempt++) {
        const ok = await fetch(
          `http://127.0.0.1:${String(service.port + i)}/health`,
        ).then(
          (response) => response.ok,
          () => false,
        );
        if (ok) break;
        if (attempt > 400) throw new Error(`worker ${String(i)} never served`);
        await Bun.sleep(50);
      }
    // Wait until every worker reaches every other over a sibling link: a
    // round of knocks from each worker to a door on each other one then
    // routes nothing through the database. Until the links form, door
    // traffic takes "DoorSignal" rows, which work but are not what R4.3
    // measures.
    const deadline = Date.now() + 30_000;
    for (;;) {
      const before = await queuedRows();
      for (let holderAt = 0; holderAt < WORKERS; holderAt++) {
        const holder = await on(holderAt);
        const locator = newLocator();
        await openDoor(holder, locator, newDoorKey());
        for (let at = 0; at < WORKERS; at++) {
          if (at === holderAt) continue;
          const arrival = await on(at);
          const knockId = sendKnock(arrival, locator);
          await holder.next(forKnock(knockId, "doorKnocked"));
          sendEnd(arrival, knockId, "gone");
          await holder.next(forKnock(knockId, "doorEnd"));
          arrival.close();
        }
        holder.close();
      }
      if ((await queuedRows()) === before) break;
      if (Date.now() > deadline) throw new Error("sibling links never formed");
      await Bun.sleep(250);
    }
    await database!.client.query("DELETE FROM queued_rows");
  }, 90_000);

  afterAll(async () => {
    for (const session of sessions.splice(0)) session.close();
    await service?.stop();
    await database?.drop();
  });

  test("R4.3: the holder on worker 1 admits an arrival on worker 2, with no database-routed frame", async () => {
    const holder = await on(1);
    const locator = newLocator();
    const opened = await openDoor(holder, locator, newDoorKey());
    expect(opened.type).toBe("doorOpened");
    const door = serveDoor(holder, "4321");
    const arrival = await on(2);
    const outcome = await arrive(arrival, locator, "4321");
    expect(outcome.kind).toBe("admitted");
    // A knock on the third worker reaches the same holder.
    const third = await on(0);
    expect((await arrive(third, locator, "4321")).kind).toBe("admitted");
    door.stop();
    expect(await queuedRows()).toBe(0);
  });

  test("a wrong PIN across workers is refused and counted on the arrival's worker", async () => {
    const holder = await on(1);
    const locator = newLocator();
    await openDoor(holder, locator, newDoorKey());
    const door = serveDoor(holder, "4321");
    const arrival = await on(2);
    for (let i = 0; i < 3; i++)
      expect((await arrive(arrival, locator, "0000")).kind).toBe("refused");
    const waited = await arrive(arrival, locator, "4321");
    expect(waited.kind).toBe("busy");
    await Bun.sleep(600);
    expect((await arrive(arrival, locator, "4321")).kind).toBe("admitted");
    door.stop();
  });

  test("handoff across workers: graceful swap, then a lost socket and the grace", async () => {
    const key = newDoorKey();
    const locator = newLocator();
    const first = await on(1);
    await openDoor(first, locator, key);
    // Graceful: the next member opens with replace on another worker.
    const second = await on(2);
    const started = performance.now();
    expect((await openDoor(second, locator, key, { replace: true })).type).toBe(
      "doorOpened",
    );
    await first.next((f) => f.type === "doorReplaced");
    expect(performance.now() - started).toBeLessThan(2_000);
    let door = serveDoor(second, "1111");
    expect((await arrive(await on(0), locator, "1111")).kind).toBe("admitted");
    door.stop();

    // Socket lost: during the grace a squatter on worker 0 is held off, the
    // certified key on worker 1 takes the door back.
    const before = await graces();
    second.close();
    await second.closedAt;
    for (let i = 0; (await graces()) <= before; i++) {
      if (i > 200) throw new Error("no grace");
      await Bun.sleep(10);
    }
    const squatter = await on(0);
    const held = await openDoor(squatter, locator, newDoorKey());
    expect(held.type).toBe("doorHeld");
    expect(held.doorKey).toBe(key.publicKey);
    const third = await on(1);
    expect((await openDoor(third, locator, key)).type).toBe("doorOpened");
    door = serveDoor(third, "1111");
    expect((await arrive(await on(2), locator, "1111")).kind).toBe("admitted");
    door.stop();
    expect(await queuedRows()).toBe(0);
  });

  test("the arrival's socket closing ends the knock on the holder's worker", async () => {
    const holder = await on(1);
    const locator = newLocator();
    await openDoor(holder, locator, newDoorKey());
    const arrival = await on(2);
    const knockId = sendKnock(arrival, locator);
    await holder.next(forKnock(knockId, "doorKnocked"));
    arrival.close();
    expect((await holder.next(forKnock(knockId, "doorEnd"))).reason).toBe(
      "gone",
    );
    for (let attempt = 0; ; attempt++) {
      const all = await Promise.all([counts(0), counts(1), counts(2)]);
      if (all.every((c) => c.knocks === 0)) break;
      if (attempt > 100) throw new Error("knocks left behind");
      await Bun.sleep(20);
    }
  });
});
