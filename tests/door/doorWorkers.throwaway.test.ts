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
  doors: number;
  grace: number;
  remote: number;
  remoteGrace: number;
  knocks: number;
}
const counts = async (i: number): Promise<Counts> =>
  (await (
    await fetch(`http://127.0.0.1:${String(service!.port + i)}/test/doors`)
  ).json()) as Counts;

/**
 * Run `action`, then wait until worker `i` has heard of one more door held
 * on another worker (`held`) or one more grace (`grace`).
 */
const announced = async <T>(
  i: number,
  kind: "held" | "grace",
  action: () => Promise<T>,
  ms = 5_000,
): Promise<T> => {
  const read = async () => {
    const c = await counts(i);
    return kind === "held" ? c.remote - c.remoteGrace : c.remoteGrace;
  };
  const before = await read();
  const result = await action();
  const deadline = Date.now() + ms;
  while ((await read()) <= before) {
    if (Date.now() > deadline) throw new Error(`no ${kind} announced`);
    await Bun.sleep(10);
  }
  return result;
};

describeWithThrowawayPostgres("door mode across three workers", () => {
  beforeAll(async () => {
    database = await freshDatabase();
    await database.client.query(`
      CREATE TABLE queued_rows (n integer);
      CREATE FUNCTION count_queued_row() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN INSERT INTO queued_rows VALUES (1); RETURN NULL; END $$;
      CREATE TRIGGER count_queued_row AFTER INSERT ON "PendingSignal"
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
    // Every worker links to every other one: a door opened on worker 0 is
    // announced to both others.
    const probe = await on(0);
    await announced(
      1,
      "held",
      () =>
        announced(
          2,
          "held",
          () => openDoor(probe, newLocator(), newDoorKey()),
          15_000,
        ),
      15_000,
    );
    probe.close();
  }, 90_000);

  afterAll(async () => {
    for (const session of sessions.splice(0)) session.close();
    await service?.stop();
    await database?.drop();
  });

  test("R4.3: the holder on worker 1 admits an arrival on worker 2, with no PendingSignal row", async () => {
    const holder = await on(1);
    const locator = newLocator();
    const opened = await announced(2, "held", () =>
      announced(0, "held", () => openDoor(holder, locator, newDoorKey())),
    );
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
    await announced(2, "held", () => openDoor(holder, locator, newDoorKey()));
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
    await announced(2, "held", () => openDoor(first, locator, key));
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
    await announced(1, "grace", () =>
      announced(0, "grace", async () => {
        second.close();
        await second.closedAt;
      }),
    );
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
    await announced(2, "held", () => openDoor(holder, locator, newDoorKey()));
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
