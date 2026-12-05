/**
 * The independent security review of 5 December 2026, server findings 1 and
 * 3, against PostgreSQL with the registries of three workers in one process
 * and a clock the test moves:
 *
 * - finding 1, the UTC midnight: a door held under the room's key is never
 *   free at the turn of the day, whatever another key does at 00:00:00,
 *   because its holder's worker registered the next day's tag before
 *   midnight under the door's own instance; knocks of either day reach the
 *   same holder; thousands of doors are carried, and registered again after
 *   a crash of the database, in batches;
 * - finding 3, `replace` by a member the room removed: the server cannot
 *   know membership, so a socket that proves the door key may take the door
 *   over, but the holder it displaced is always told `doorReplaced` (the SDK
 *   reads one it did not ask for as a squat and rotates the door), and a
 *   socket that closed before its registration displaces nobody;
 *
 * and of 6 December, L1 and L2: workers whose clocks are off by far more
 * than two seconds keep PostgreSQL's day (clock.ts) and sweep nothing early,
 * and a doorOpen whose registration is written as the day turns carries the
 * door into the new day at once.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import pg from "pg";

import { DoorClock } from "../../src/door/clock";
import type { DoorServerFrame } from "../../src/door/protocol";
import {
  DoorRegistry,
  type DoorSocket,
  type DoorWorkerMessage,
} from "../../src/door/registry";
import {
  DOOR_CARRY_MS,
  DOOR_DAY_OVERLAP_MS,
  DoorStore,
} from "../../src/door/store";
import { DoorTags, utcDay } from "../../src/door/tags";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "../db/throwawayPostgres";

let database: ThrowawayDatabase | undefined;
let pool: pg.Pool;
let store: DoorStore;
const tags = new DoorTags(randomBytes(32));

/** 6 December 2026, UTC, at `h:m:s.ms`; `day` 1 is the 7th. */
const at = (h: number, m = 0, s = 0, ms = 0, day = 0) =>
  Date.UTC(2026, 11, 6 + day, h, m, s, ms);
const MIDNIGHT = at(0, 0, 0, 0, 1);

const W1 = "11111111-1111-4111-8111-111111111111";
const W2 = "22222222-2222-4222-8222-222222222222";
const W3 = "33333333-3333-4333-8333-333333333333";

/** Three workers sharing one database and one clock (or their own). */
const workers = (clock: { now: number }, lagMs = 0) => {
  const registries = new Map<string, DoorRegistry>();
  for (const [id, lag] of [
    [W1, 0],
    [W2, 0],
    [W3, lagMs],
  ] as const) {
    const registry = new DoorRegistry(id, store, tags, () => clock.now - lag);
    registry.attach({
      send: (to: string, message: DoorWorkerMessage) =>
        queueMicrotask(() => registries.get(to)?.receive(id, message)),
    });
    registries.set(id, registry);
  }
  return {
    holderWorker: registries.get(W1)!,
    otherWorker: registries.get(W2)!,
    arrivalWorker: registries.get(W3)!,
  };
};

let sockets = 0;
const socket = () => {
  const n = ++sockets;
  const frames: DoorServerFrame[] = [];
  const end: DoorSocket & { frames: DoorServerFrame[] } = {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    source: {
      key: `10.${String(n >> 8)}.${String(n & 255)}.1`,
      aggregate: `10.${String(n >> 8)}.${String(n & 255)}.0/24`,
    },
    frames,
    deliver: (frame) => frames.push(frame),
  };
  return end;
};

const locator = () => randomBytes(64).toString("hex");
const doorKey = () => randomBytes(32).toString("base64url");
const knockId = () => randomBytes(16).toString("base64url");
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const types = (frames: DoorServerFrame[]) => frames.map((f) => f.type);

describeWithThrowawayPostgres(
  "the door at UTC midnight and after a replace",
  () => {
    beforeAll(async () => {
      database = await freshDatabase();
      pool = new pg.Pool({ connectionString: database.url, max: 32 });
      store = new DoorStore(pool);
    }, 60_000);
    afterAll(async () => {
      await pool?.end();
      await database?.drop();
    });

    test("finding 1: an attacker racing at 00:00:00 never opens a held door, and arrivals of either day reach its holder", async () => {
      const clock = { now: at(23, 40) };
      const { holderWorker, otherWorker, arrivalWorker } = workers(clock);
      const room = locator();
      const key = doorKey();
      const holder = socket();
      expect(await holderWorker.open(holder, room, key, false)).toEqual({
        kind: "opened",
      });
      const tomorrow = tags.tag(room, utcDay(MIDNIGHT));

      // A control door whose holder's worker never carries it (as if it had
      // stalled through the last ten minutes): the race is real.
      const control = locator();
      const controlHolder = socket();
      await holderWorker.open(controlHolder, control, key, false);

      // 23:40: outside the window, nothing is carried yet.
      await holderWorker.tick();
      expect(await store.route(tomorrow)).toBeUndefined();
      // 23:50:00.001: inside it, the next day's tag is registered under the
      // door's own instance.
      clock.now = MIDNIGHT - DOOR_CARRY_MS + 1;
      await holderWorker.tick();
      const today = await store.route(tags.tag(room, utcDay(at(12))));
      expect(await store.route(tomorrow)).toEqual(today);
      expect(today?.worker).toBe(W1);
      await pool.query(`DELETE FROM "Door" WHERE "locatorTag" = $1`, [
        tags.tag(control, utcDay(MIDNIGHT)),
      ]);

      // The race: another key opens on fresh sockets at every moment around
      // midnight, with and without replace, while the holder's worker ticks
      // at its own pace (once, late, at 00:00:03).
      const attackerKey = doorKey();
      const outcomes: string[] = [];
      let controlTaken = false;
      for (const moment of [
        MIDNIGHT - 1_000,
        MIDNIGHT - 1,
        MIDNIGHT,
        MIDNIGHT + 1,
        MIDNIGHT + 250,
        MIDNIGHT + 2_999,
        MIDNIGHT + 3_000,
        MIDNIGHT + 3_001,
        MIDNIGHT + 10_000,
      ]) {
        clock.now = moment;
        const tries = [false, true].map((replace) =>
          otherWorker.open(socket(), room, attackerKey, replace),
        );
        const ticked =
          moment === MIDNIGHT + 3_000 ? holderWorker.tick() : undefined;
        for (const outcome of await Promise.all(tries)) {
          outcomes.push(outcome.kind);
          expect(outcome).toEqual({ kind: "held", doorKey: key });
        }
        await ticked;
        if (moment >= MIDNIGHT && !controlTaken)
          controlTaken =
            (await otherWorker.open(socket(), control, attackerKey, false))
              .kind === "opened";
      }
      expect(outcomes).toHaveLength(18);
      // Without the carry the attacker takes the door at 00:00:00, and its
      // holder learns it only at its next heartbeat.
      expect(controlTaken).toBe(true);
      clock.now = MIDNIGHT + DOOR_DAY_OVERLAP_MS + 1;
      await holderWorker.tick();
      // Told which key took it: not the room's, so the SDK rotates at once.
      expect(controlHolder.frames).toEqual([
        {
          type: "doorReplaced",
          protocolVersion: 8,
          locator: control,
          doorKey: attackerKey,
        },
      ]);
      // The carried door never left its holder.
      expect(types(holder.frames)).toEqual([]);
      expect(holderWorker.counts().holdings).toBe(1);
      // A minute after midnight yesterday's row is swept; the door is the
      // same instance.
      expect(await store.route(tags.tag(room, utcDay(at(12))))).toBeUndefined();
      expect(await store.route(tomorrow)).toEqual(today);

      // A knock computed on the new day reaches the holder.
      const arrival = socket();
      const id = knockId();
      await arrivalWorker.knock(arrival, id, room);
      await settle();
      expect(holder.frames.at(-1)).toMatchObject({
        type: "doorKnocked",
        knockId: id,
        locator: room,
      });
      await holderWorker.end(holder, id, "done");
      await settle();
      expect(await arrivalWorker.relayRole(arrival)).toBe("arrival");
      // The holder's own doorOpen on the new day: it holds it.
      expect(await holderWorker.open(holder, room, key, false)).toEqual({
        kind: "opened",
      });
    });

    test("finding 1: a knock read with yesterday's tag just before midnight reaches the same holder after it and admits its arrival; one admitted yesterday stays admitted", async () => {
      // The arrivals' worker runs two seconds behind.
      const clock = { now: MIDNIGHT - DOOR_CARRY_MS / 2 };
      const { holderWorker, arrivalWorker } = workers(clock, 2_000);
      const room = locator();
      const holder = socket();
      await holderWorker.open(holder, room, doorKey(), false);
      // An arrival admitted yesterday.
      const early = socket();
      const earlyId = knockId();
      await arrivalWorker.knock(early, earlyId, room);
      await settle();
      await holderWorker.end(holder, earlyId, "done");
      await settle();
      expect(await arrivalWorker.relayRole(early)).toBe("arrival");
      await holderWorker.tick();
      clock.now = MIDNIGHT + 1_000;
      await holderWorker.tick();
      // The arrivals' worker still reads 23:59:59 and yesterday's tag.
      const late = socket();
      const lateId = knockId();
      await arrivalWorker.knock(late, lateId, room);
      await settle();
      expect(holder.frames.at(-1)).toMatchObject({
        type: "doorKnocked",
        knockId: lateId,
      });
      // The holder accepts it after midnight: the door kept its instance,
      // so the knock counts. While it is open its holder may draw on the
      // relay too; once it ends with done, only its arrival, admitted.
      await holderWorker.accept(holder, lateId);
      expect(await holderWorker.relayRole(holder)).toBe("holder");
      await holderWorker.end(holder, lateId, "done");
      await settle();
      expect(await arrivalWorker.relayRole(late)).toBe("arrival");
      expect(await holderWorker.relayRole(holder)).toBeUndefined();
      expect(await arrivalWorker.relayRole(early)).toBe("arrival");
    });

    test("finding 1: a door opened in the last ten minutes is carried before its doorOpened", async () => {
      const clock = { now: MIDNIGHT - 60_000 };
      const { holderWorker, otherWorker } = workers(clock);
      const room = locator();
      const key = doorKey();
      await holderWorker.open(socket(), room, key, false);
      // No heartbeat at all before midnight.
      clock.now = MIDNIGHT;
      expect(await otherWorker.open(socket(), room, doorKey(), true)).toEqual({
        kind: "held",
        doorKey: key,
      });
    });

    test("finding 1: two thousand doors are carried in one heartbeat, and registered again in one after a crash of the database", async () => {
      const clock = { now: at(23, 30) };
      const { holderWorker, otherWorker } = workers(clock);
      const doors: { room: string; key: string }[] = [];
      const holders: string[] = [];
      for (let s = 0; s < 125; s++) {
        const holder = socket();
        holders.push(holder.id);
        for (let d = 0; d < 16; d++) {
          const door = { room: locator(), key: doorKey() };
          doors.push(door);
          expect(
            (await holderWorker.open(holder, door.room, door.key, false)).kind,
          ).toBe("opened");
        }
      }
      clock.now = MIDNIGHT - DOOR_CARRY_MS + 1;
      let started = performance.now();
      await holderWorker.tick();
      const carryMs = performance.now() - started;
      const counted = async (day: number) =>
        Number(
          (
            await pool.query<{ n: string }>(
              `SELECT count(*) AS n FROM "Door"
             WHERE "day" = $1 AND "holderWorker" = $2
               AND "holderSocket" = ANY($3::uuid[])`,
              [day, W1, holders],
            )
          ).rows[0]!.n,
        );
      expect(await counted(utcDay(MIDNIGHT))).toBe(2_000);
      expect(carryMs).toBeLessThan(5_000);

      // Midnight, then a crash of the database empties every door table.
      clock.now = MIDNIGHT + 5_000;
      await holderWorker.tick();
      await pool.query(`TRUNCATE "Door", "DoorKnock", "DoorSignal"`);
      started = performance.now();
      await holderWorker.tick();
      const reassertMs = performance.now() - started;
      expect(await counted(utcDay(MIDNIGHT))).toBe(2_000);
      expect(reassertMs).toBeLessThan(5_000);
      expect(holderWorker.counts().holdings).toBe(2_000);
      for (const door of doors.slice(0, 50))
        expect(
          (await otherWorker.open(socket(), door.room, doorKey(), false)).kind,
        ).toBe("held");
      // Measurements for the report, printed only on request.
      if (process.env.P2PARTY_TEST_MEASUREMENTS === "1")
        console.info(
          `2000 doors: carry ${carryMs.toFixed(0)} ms, re-register after truncate ${reassertMs.toFixed(0)} ms`,
        );
    }, 120_000);

    test("finding 3: a replace by the same key from another socket tells the old holder doorReplaced, on its worker or another", async () => {
      const clock = { now: at(12) };
      const { holderWorker, otherWorker } = workers(clock);
      for (const removedOn of [holderWorker, otherWorker]) {
        const room = locator();
        const key = doorKey();
        const holder = socket();
        await holderWorker.open(holder, room, key, false);
        // A knock in progress at the holder.
        const arrival = socket();
        const id = knockId();
        await otherWorker.knock(arrival, id, room);
        await settle();
        // The removed member still has the door key: without replace it is
        // held, with it the door is its.
        const removed = socket();
        expect(await removedOn.open(removed, room, key, false)).toEqual({
          kind: "held",
          doorKey: key,
        });
        expect(await removedOn.open(removed, room, key, true)).toEqual({
          kind: "opened",
        });
        await settle();
        expect(types(holder.frames)).toEqual([
          "doorKnocked",
          "doorEnd",
          "doorReplaced",
        ]);
        // It names the key that took the door: here the room's own.
        expect(holder.frames.at(-1)).toEqual({
          type: "doorReplaced",
          protocolVersion: 8,
          locator: room,
          doorKey: key,
        });
        expect(arrival.frames.at(-1)).toMatchObject({
          type: "doorEnd",
          reason: "gone",
        });
        // Knocks now reach the removed member's socket.
        const next = socket();
        const nextId = knockId();
        await otherWorker.knock(next, nextId, room);
        await settle();
        expect(removed.frames.at(-1)).toMatchObject({
          type: "doorKnocked",
          knockId: nextId,
        });
      }
    });

    test("finding 3: a socket that closes during its replace still costs the holder the door, and the holder is told; one closed before displaces nobody", async () => {
      const clock = { now: at(12) };
      const { holderWorker, otherWorker } = workers(clock);
      const room = locator();
      const key = doorKey();
      const holder = socket();
      await holderWorker.open(holder, room, key, false);

      const closedFirst = socket();
      otherWorker.socketClosed(closedFirst);
      expect(await otherWorker.open(closedFirst, room, key, true)).toEqual({
        kind: "closed",
      });
      await settle();
      expect(types(holder.frames)).toEqual([]);

      const vanishing = socket();
      const pending = otherWorker.open(vanishing, room, key, true);
      otherWorker.socketClosed(vanishing);
      await pending;
      await settle();
      expect(types(holder.frames)).toEqual(["doorReplaced"]);
      // The door is in its grace under the key: only the key reopens it.
      expect(
        await store.route(tags.tag(room, utcDay(clock.now))),
      ).toBeUndefined();
      expect(
        (await otherWorker.open(socket(), room, doorKey(), false)).kind,
      ).toBe("held");
      expect((await holderWorker.open(socket(), room, key, false)).kind).toBe(
        "opened",
      );
    });

    test("L2: a doorOpen that straddles midnight carries itself into the new day before its doorOpened", async () => {
      const clock = { now: MIDNIGHT - 100 };
      // The registration is written as the day turns.
      class Straddling extends DoorStore {
        override async register(...args: Parameters<DoorStore["register"]>) {
          const outcome = await super.register(...args);
          clock.now = MIDNIGHT + 100;
          return outcome;
        }
      }
      const worker = new DoorRegistry(
        W1,
        new Straddling(pool),
        tags,
        () => clock.now,
      );
      const room = locator();
      const key = doorKey();
      const holder = socket();
      expect(await worker.open(holder, room, key, false)).toEqual({
        kind: "opened",
      });
      // Before any heartbeat: the new day's tag is the same door, so no other
      // key can take it, and a knock with it reaches the holder.
      const yesterday = await store.route(tags.tag(room, utcDay(MIDNIGHT - 1)));
      const today = await store.route(tags.tag(room, utcDay(MIDNIGHT)));
      expect(today).toEqual(yesterday);
      expect(today?.worker).toBe(W1);
      expect(
        await store.register(
          tags.tag(room, utcDay(MIDNIGHT)),
          utcDay(MIDNIGHT),
          doorKey(),
          { worker: W2, host: "h", socket: crypto.randomUUID() },
          false,
        ),
      ).toEqual({ kind: "held", key });
      const arrival = socket();
      const id = knockId();
      worker.attach({
        send: (_to: string, message: DoorWorkerMessage) =>
          queueMicrotask(() => worker.receive(W1, message)),
      });
      await worker.knock(arrival, id, room);
      await settle();
      expect(holder.frames.at(-1)).toMatchObject({
        type: "doorKnocked",
        knockId: id,
      });
    });

    test("L1: workers whose clocks run a day or 90 s off keep PostgreSQL's day, and none sweeps the day's doors early", async () => {
      // Each worker's door clock, as service.ts makes it: its own clock
      // moved onto PostgreSQL's.
      const synced = async (skew: number) => {
        const clock = new DoorClock(store, () => Date.now() + skew);
        await clock.sync();
        return clock.now;
      };
      const ahead = await synced(86_400_000);
      const behind = await synced(-90_000);
      const right = await synced(0);
      for (const now of [ahead, behind])
        expect(Math.abs(now() - right())).toBeLessThan(2_000);
      const day = utcDay(await store.databaseTime());
      expect(utcDay(ahead())).toBe(day);

      const registries = new Map<string, DoorRegistry>();
      for (const [id, now] of [
        [W1, ahead],
        [W2, behind],
      ] as const) {
        const registry = new DoorRegistry(id, store, tags, now);
        registry.attach({
          send: (to: string, message: DoorWorkerMessage) =>
            queueMicrotask(() => registries.get(to)?.receive(id, message)),
        });
        registries.set(id, registry);
      }
      const holderWorker = registries.get(W1)!;
      const arrivalWorker = registries.get(W2)!;
      // A door opened on the worker a day ahead is today's door, by
      // PostgreSQL: a knock from the worker 90 s behind reaches it.
      const room = locator();
      const holder = socket();
      await holderWorker.open(holder, room, doorKey(), false);
      const tag = tags.tag(room, day);
      const opened = await store.route(tag);
      expect(opened?.worker).toBe(W1);
      const arrival = socket();
      const id = knockId();
      await arrivalWorker.knock(arrival, id, room);
      await settle();
      expect(holder.frames.at(-1)).toMatchObject({
        type: "doorKnocked",
        knockId: id,
      });
      // Their heartbeats sweep nothing of today's.
      await holderWorker.tick();
      await arrivalWorker.tick();
      expect(await store.route(tag)).toEqual(opened);

      // The control: a worker that kept its own clock, two days ahead, sweeps
      // the day's doors at its first heartbeat. This is what the door clock
      // prevents.
      const unsynced = new DoorRegistry(
        W3,
        store,
        tags,
        () => Date.now() + 2 * 86_400_000,
      );
      await unsynced.tick();
      expect(await store.route(tag)).toBeUndefined();
    });
  },
);
