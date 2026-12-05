/**
 * The door table's rules in PostgreSQL (src/door/store.ts, migrations
 * 20261206000000_door_tables and 20261206000100_door_lineage): unlogged
 * tables, one row per door and day settled by the unique key, instances
 * that void earlier knocks, the next day's row carried under the same
 * instance, the daily key, and what a crash of the database leaves. An
 * arrival a door admitted is its worker's to remember, not the table's
 * (registryRouting.test.ts, doorRelay.throwaway.test.ts).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import pg from "pg";

import { DOOR_STALE_MS, DoorStore } from "../../src/door/store";
import { DoorTags } from "../../src/door/tags";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "../db/throwawayPostgres";

const TABLES = ["Door", "DoorKnock", "DoorSignal"];
let database: ThrowawayDatabase | undefined;
let pool: pg.Pool;
let store: DoorStore;
const tags = new DoorTags(randomBytes(32));
const DAY = 20_427;
const locator = () => randomBytes(64).toString("hex");
const key = () => randomBytes(32).toString("base64url");
const holder = () => ({
  worker: randomUUID(),
  host: "test-host",
  socket: randomUUID(),
});
const knockId = () => randomBytes(16).toString("base64url");

/** Knock and accept: the arrival `socket` is eligible while the knock lasts. */
const acceptKnock = async (tag: Buffer, instance: string, socket: string) => {
  const id = knockId();
  expect(await store.insertKnock(id, tag, instance, randomUUID(), socket)).toBe(
    true,
  );
  expect(await store.accept(id, instance)).toBe(true);
  return id;
};

const rows = async (table: string) =>
  Number((await pool.query(`SELECT count(*) AS n FROM "${table}"`)).rows[0].n);

describeWithThrowawayPostgres("the door table", () => {
  beforeAll(async () => {
    database = await freshDatabase();
    pool = new pg.Pool({ connectionString: database.url, max: 32 });
    store = new DoorStore(pool);
  }, 60_000);
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  test("every door table is UNLOGGED", async () => {
    const { rows: found } = await pool.query<{
      relname: string;
      relpersistence: string;
    }>(
      `SELECT relname, relpersistence FROM pg_class
       WHERE relname = ANY($1) AND relkind = 'r'`,
      [TABLES],
    );
    expect(found.map((r) => r.relname).sort()).toEqual([...TABLES].sort());
    for (const row of found) expect(row.relpersistence).toBe("u");
  });

  test("a race of twenty registrations leaves exactly one door, and accepted knocks bind to it", async () => {
    const tag = tags.tag(locator(), DAY);
    const keys = Array.from({ length: 20 }, key);
    const outcomes = await Promise.all(
      keys.map((k) => store.register(tag, DAY, k, holder(), false)),
    );
    const opened = outcomes.filter((o) => o.kind === "opened");
    expect(opened).toHaveLength(1);
    const { rows: doors } = await pool.query(
      `SELECT "instanceId", "key" FROM "Door" WHERE "locatorTag" = $1`,
      [tag],
    );
    expect(doors).toHaveLength(1);
    const winner = keys[outcomes.findIndex((o) => o.kind === "opened")];
    for (const outcome of outcomes)
      if (outcome.kind === "held") expect(outcome.key).toBe(winner);
    const instance = (opened[0] as { instance: string }).instance;
    expect(doors[0].instanceId).toBe(instance);
    const arrival = randomUUID();
    const id = await acceptKnock(tag, instance, arrival);
    expect(await store.relayRole(arrival)).toBe("arrival");
    // The knock ended: the table answers no more for its arrival.
    expect(await store.finishKnock(id)).toBe(true);
    expect(await store.relayRole(arrival)).toBeUndefined();
  });

  test("a losing registration revokes nothing", async () => {
    const tag = tags.tag(locator(), DAY);
    const first = holder();
    const opened = await store.register(tag, DAY, key(), first, false);
    if (opened.kind !== "opened") throw new Error("not opened");
    const arrival = randomUUID();
    await acceptKnock(tag, opened.instance, arrival);
    // Another key, with and without replace: held, and nothing changes.
    for (const replace of [false, true])
      expect(
        (await store.register(tag, DAY, key(), holder(), replace)).kind,
      ).toBe("held");
    expect(await store.relayRole(arrival)).toBe("arrival");
    expect(await store.relayRole(first.socket)).toBe("holder");
    expect((await store.route(tag))?.instance).toBe(opened.instance);
  });

  test("a takeover by the same key makes a new instance: the old one's knocks are void", async () => {
    const tag = tags.tag(locator(), DAY);
    const doorKey = key();
    const first = await store.register(tag, DAY, doorKey, holder(), false);
    if (first.kind !== "opened") throw new Error("not opened");
    const accepted = randomUUID();
    const acceptedId = await acceptKnock(tag, first.instance, accepted);
    // A knock that read the old instance before the handoff.
    const late = knockId();
    const lateArrival = randomUUID();
    expect(
      await store.insertKnock(
        late,
        tag,
        first.instance,
        randomUUID(),
        lateArrival,
      ),
    ).toBe(true);

    // Without replace the same key is held; with it, the door moves.
    const successor = holder();
    expect(
      (await store.register(tag, DAY, doorKey, successor, false)).kind,
    ).toBe("held");
    const second = await store.register(tag, DAY, doorKey, successor, true);
    if (second.kind !== "opened") throw new Error("not taken over");
    expect(second.instance).not.toBe(first.instance);
    expect(second.replaced?.instance).toBe(first.instance);

    // The old instance's knocks are void: the accepted one admits nobody.
    expect(await store.relayRole(accepted)).toBeUndefined();
    expect(await store.finishKnock(acceptedId)).toBe(false);
    expect(await store.accept(late, first.instance)).toBe(false);
    expect(await store.finishKnock(late)).toBe(false);
    // The new holder is eligible once somebody is entering (security review
    // of 6 December, H1): an arrival it accepts, and itself while that knock
    // is open.
    expect(await store.relayRole(successor.socket)).toBeUndefined();
    const fresh = randomUUID();
    const freshId = await acceptKnock(tag, second.instance, fresh);
    expect(await store.relayRole(fresh)).toBe("arrival");
    expect(await store.relayRole(successor.socket)).toBe("holder");
    expect(await store.finishKnock(freshId)).toBe(true);
    expect(await store.relayRole(successor.socket)).toBeUndefined();
  });

  test("the grace: only the same key until it ends, then any key; a close forgets at once", async () => {
    const tag = tags.tag(locator(), DAY);
    const doorKey = key();
    const first = await store.register(tag, DAY, doorKey, holder(), false);
    if (first.kind !== "opened") throw new Error("not opened");
    await store.startGrace(first.instance);
    expect(await store.route(tag)).toBeUndefined();
    const squatter = await store.register(tag, DAY, key(), holder(), true);
    expect(squatter).toEqual({ kind: "held", key: doorKey });
    const back = await store.register(tag, DAY, doorKey, holder(), false);
    expect(back.kind).toBe("opened");
    if (back.kind !== "opened") return;
    expect(back.replaced).toBeUndefined();
    // A grace that ended: any key.
    await store.startGrace(back.instance);
    await pool.query(
      `UPDATE "Door" SET "graceUntil" = now() - interval '1 second' WHERE "locatorTag" = $1`,
      [tag],
    );
    expect((await store.register(tag, DAY, key(), holder(), false)).kind).toBe(
      "opened",
    );
    // doorClose: gone at once, so any key opens.
    const current = await store.route(tag);
    await store.close(current!.instance);
    expect((await store.register(tag, DAY, key(), holder(), false)).kind).toBe(
      "opened",
    );
  });

  test("a worker that stops renewing its rows (it crashed) leaves a grace its holder reclaims", async () => {
    const tag = tags.tag(locator(), DAY);
    const doorKey = key();
    const crashed = await store.register(tag, DAY, doorKey, holder(), false);
    if (crashed.kind !== "opened") throw new Error("not opened");
    await pool.query(
      `UPDATE "Door" SET "seenAt" = now() - $2::interval WHERE "locatorTag" = $1`,
      [tag, `${String(DOOR_STALE_MS + 1_000)} milliseconds`],
    );
    await store.sweep(DAY);
    expect(await store.route(tag)).toBeUndefined();
    expect((await store.register(tag, DAY, key(), holder(), false)).kind).toBe(
      "held",
    );
    const reclaimed = await store.register(tag, DAY, doorKey, holder(), false);
    expect(reclaimed.kind).toBe("opened");
    // A live worker's heartbeat keeps its row out of the sweep.
    if (reclaimed.kind !== "opened") return;
    expect((await store.heartbeat([reclaimed.instance], DAY)).size).toBe(0);
    await store.sweep(DAY);
    expect((await store.route(tag))?.instance).toBe(reclaimed.instance);
  });

  test("the daily key: a day with nothing carried leaves yesterday's rows, which match no tag and are swept", async () => {
    const room = locator();
    const yesterday = tags.tag(room, DAY);
    const opened = await store.register(yesterday, DAY, key(), holder(), false);
    if (opened.kind !== "opened") throw new Error("not opened");
    const arrival = randomUUID();
    await acceptKnock(yesterday, opened.instance, arrival);
    const today = tags.tag(room, DAY + 1);
    expect(today).not.toEqual(yesterday);
    expect(await store.route(today)).toBeUndefined();
    // The heartbeat of the new day finds no row of that day.
    expect([...(await store.heartbeat([opened.instance], DAY + 1))]).toEqual([
      opened.instance,
    ]);
    await store.sweep(DAY + 1);
    const { rows: left } = await pool.query(
      `SELECT 1 FROM "Door" WHERE "day" <= $1`,
      [DAY],
    );
    expect(left).toHaveLength(0);
    const { rows: knocks } = await pool.query(
      `SELECT 1 FROM "DoorKnock" WHERE "arrivalSocket" = $1`,
      [arrival],
    );
    expect(knocks).toHaveLength(0);
    expect(await store.relayRole(arrival)).toBeUndefined();
    // The holder registers again under today's tag.
    expect(
      (await store.register(today, DAY + 1, key(), holder(), false)).kind,
    ).toBe("opened");
  });

  test("a carried next-day row: one instance owns both days, another key is held on the new day, and accepted knocks outlive midnight", async () => {
    const room = locator();
    const doorKey = key();
    const first = holder();
    const today = tags.tag(room, DAY);
    const tomorrow = tags.tag(room, DAY + 1);
    const opened = await store.register(today, DAY, doorKey, first, false);
    if (opened.kind !== "opened") throw new Error("not opened");
    const arrival = randomUUID();
    await acceptKnock(today, opened.instance, arrival);
    // Before midnight the holder's worker carries the next day's tag.
    expect(
      await store.registerMany(
        [
          {
            tag: tomorrow,
            instance: opened.instance,
            socket: first.socket,
            key: doorKey,
          },
        ],
        DAY + 1,
        first.worker,
        first.host,
      ),
    ).toEqual(new Set([tomorrow.toString("hex")]));
    // On the new day: the same instance, the same holder's worker; another
    // key, with or without replace, is held.
    expect(await store.route(tomorrow)).toEqual({
      instance: opened.instance,
      worker: first.worker,
      host: first.host,
    });
    for (const replace of [false, true])
      expect(
        await store.register(tomorrow, DAY + 1, key(), holder(), replace),
      ).toEqual({ kind: "held", key: doorKey });
    // The same holder asking again is told it holds it, under its instance.
    expect(
      await store.register(tomorrow, DAY + 1, doorKey, first, false),
    ).toEqual({ kind: "opened", instance: opened.instance });
    // Midnight: yesterday's row goes, the instance and its knock stay.
    expect((await store.heartbeat([opened.instance], DAY + 1)).size).toBe(0);
    await store.sweep(DAY + 1);
    expect(await store.route(today)).toBeUndefined();
    expect(await store.relayRole(arrival)).toBe("arrival");
    expect(await store.relayRole(first.socket)).toBe("holder");
  });

  test("a takeover, a grace and a close act on both days' rows of an instance", async () => {
    const room = locator();
    const doorKey = key();
    const first = holder();
    const today = tags.tag(room, DAY);
    const tomorrow = tags.tag(room, DAY + 1);
    const opened = await store.register(today, DAY, doorKey, first, false);
    if (opened.kind !== "opened") throw new Error("not opened");
    await store.register(
      tomorrow,
      DAY + 1,
      doorKey,
      first,
      false,
      opened.instance,
    );
    const instances = async () =>
      (
        await pool.query<{ instanceId: string; grace: boolean }>(
          `SELECT "instanceId", "graceUntil" IS NOT NULL AS grace FROM "Door"
           WHERE "locatorTag" = ANY($1) ORDER BY "day"`,
          [[today, tomorrow]],
        )
      ).rows;
    expect((await instances()).map((r) => r.instanceId)).toEqual([
      opened.instance,
      opened.instance,
    ]);
    // A handoff with replace moves both rows to the successor's instance.
    const successor = holder();
    const moved = await store.register(today, DAY, doorKey, successor, true);
    if (moved.kind !== "opened") throw new Error("not taken over");
    expect(moved.replaced).toEqual({
      worker: first.worker,
      instance: opened.instance,
    });
    expect((await instances()).map((r) => r.instanceId)).toEqual([
      moved.instance,
      moved.instance,
    ]);
    expect((await store.route(tomorrow))?.worker).toBe(successor.worker);
    // A grace covers both: another key is held on either day.
    await store.startGrace(moved.instance);
    expect((await instances()).map((r) => r.grace)).toEqual([true, true]);
    expect(
      (await store.register(tomorrow, DAY + 1, key(), holder(), true)).kind,
    ).toBe("held");
    // doorClose forgets both.
    await store.close(moved.instance);
    expect(await instances()).toEqual([]);
  });

  test("registerMany: free tags in one statement, each under its own instance; a taken tag is left alone", async () => {
    const taken = tags.tag(locator(), DAY);
    const owner = key();
    await store.register(taken, DAY, owner, holder(), false);
    const worker = randomUUID();
    const entries = Array.from({ length: 2_500 }, () => ({
      tag: tags.tag(locator(), DAY),
      instance: randomUUID(),
      socket: randomUUID(),
      key: key(),
    }));
    const mine = {
      tag: taken,
      instance: randomUUID(),
      socket: randomUUID(),
      key: key(),
    };
    const started = performance.now();
    const registered = await store.registerMany(
      [...entries, mine],
      DAY,
      worker,
      "test-host",
    );
    const ms = performance.now() - started;
    expect(registered.size).toBe(entries.length);
    expect(registered.has(taken.toString("hex"))).toBe(false);
    expect(ms).toBeLessThan(5_000);
    const { rows: doors } = await pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM "Door" WHERE "holderWorker" = $1`,
      [worker],
    );
    expect(Number(doors[0]!.n)).toBe(entries.length);
    expect((await store.route(entries[7]!.tag))?.instance).toBe(
      entries[7]!.instance,
    );
    expect(
      (await store.register(taken, DAY, mine.key, holder(), false)).kind,
    ).toBe("held");
  });

  test("after a crash of the database (TRUNCATE, as recovery does to UNLOGGED tables) nothing remains", async () => {
    const tag = tags.tag(locator(), DAY + 1);
    const opened = await store.register(tag, DAY + 1, key(), holder(), false);
    if (opened.kind !== "opened") throw new Error("not opened");
    await acceptKnock(tag, opened.instance, randomUUID());
    await store.insertKnock(
      knockId(),
      tag,
      opened.instance,
      randomUUID(),
      randomUUID(),
    );
    await store.signal(randomUUID(), randomUUID(), "[]");
    for (const table of TABLES) expect(await rows(table)).toBeGreaterThan(0);
    await pool.query(`TRUNCATE ${TABLES.map((t) => `"${t}"`).join(", ")}`);
    for (const table of TABLES) expect(await rows(table)).toBe(0);
    // The holder's worker finds its row missing at its next heartbeat and
    // registers again; the knocks of before are gone with the truncated
    // tables.
    expect([...(await store.heartbeat([opened.instance], DAY + 1))]).toEqual([
      opened.instance,
    ]);
  });

  test("signals are queued per worker and drained in order", async () => {
    const target = randomUUID();
    const source = randomUUID();
    for (let i = 0; i < 5; i++)
      await store.signal(target, source, JSON.stringify(["F", String(i)]));
    const drained = await store.drain(target);
    expect(drained.map((d) => JSON.parse(d.payload)[1])).toEqual([
      "0",
      "1",
      "2",
      "3",
      "4",
    ]);
    expect(drained.every((d) => d.sourceWorker === source)).toBe(true);
    expect(await store.drain(target)).toEqual([]);
  });
});
