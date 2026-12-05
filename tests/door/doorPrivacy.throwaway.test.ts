/**
 * What a door leaves behind (08-one-room-spec.md, section 2.3, and acceptance
 * test R4.2 as the owner revised it on 5 December: door state lives in
 * PostgreSQL's UNLOGGED tables). Rows are written only to the three door
 * tables, all UNLOGGED, and to the relay grants; no form of the locator
 * appears in any table, any line the worker wrote, or, when
 * P2PARTY_TEST_POSTGRES_LOG names the throwaway server's log file, in
 * PostgreSQL's own log with every statement and its parameters logged; and
 * after the holder leaves, the grace ends and the sweep runs, the door
 * tables and the worker's maps are empty. That wait is real: 120 s.
 *
 * The relay grants are real here (security review of 5 December, findings
 * 4, 12 and 13): the worker runs the relay role without its coturn child
 * (a test hook), the holder and two admitted arrivals redeem grants, and the
 * logged grant table holds one account per socket, none of them derived
 * from the door; one arrival's spent budget leaves the others theirs.
 */
import crypto from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { DoorTags, utcDay } from "../../src/door/tags";
import {
  startSignalingWorker,
  TEST_DOOR_TAG_SECRET,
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
  newDoorKey,
  newLocator,
  openDoor,
  relayGrant,
  sendEnd,
  sendKnock,
  serveDoor,
  type DoorSession,
} from "./doorClient";

let database: ThrowawayDatabase | undefined;
let worker: SignalingWorker | undefined;
const sessions: DoorSession[] = [];
const state = mkdtempSync(join(tmpdir(), "p2party-door-privacy-"));

/** Every base table outside the catalogs, schema-qualified and quoted. */
const tables = async (db: ThrowawayDatabase): Promise<string[]> =>
  (
    await db.client.query<{ name: string }>(`
      SELECT format('%I.%I', table_schema, table_name) AS name
      FROM information_schema.tables
      WHERE table_type = 'BASE TABLE'
        AND table_schema NOT IN ('pg_catalog', 'information_schema')
        AND table_name <> 'inserted_rows'`)
  ).rows.map((row) => row.name);

/** Count every row inserted into `tables` from now on, by table. */
const countInserts = async (db: ThrowawayDatabase, names: string[]) => {
  await db.client.query(`
    CREATE TABLE inserted_rows (name text, n bigint);
    CREATE FUNCTION count_inserted_rows() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO inserted_rows SELECT TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, count(*) FROM inserted;
        RETURN NULL;
      END $$;`);
  for (const [i, name] of names.entries())
    await db.client.query(
      `CREATE TRIGGER count_inserted_rows_${String(i)} AFTER INSERT ON ${name}
         REFERENCING NEW TABLE AS inserted
         FOR EACH STATEMENT EXECUTE FUNCTION count_inserted_rows()`,
    );
  return async () =>
    (
      await db.client.query<{ name: string; n: string }>(
        "SELECT name, sum(n)::text AS n FROM inserted_rows GROUP BY name HAVING sum(n) > 0",
      )
    ).rows;
};

/** Every row of every table, as text. */
const everyRow = async (db: ThrowawayDatabase): Promise<string> => {
  const parts: string[] = [];
  for (const name of await tables(db)) {
    const { rows } = await db.client.query<{ row: string }>(
      `SELECT row_to_json(t)::text AS row FROM ${name} t`,
    );
    parts.push(...rows.map((row) => row.row));
  }
  return parts.join("\n");
};

/** Every form a locator could take in text: hex either case, base64 forms. */
const forms = (locator: string): string[] => {
  const bytes = Buffer.from(locator, "hex");
  return [
    locator,
    locator.toUpperCase(),
    bytes.toString("base64"),
    bytes.toString("base64url"),
    // Any 16-digit stretch of it, as a truncated log line would carry.
    ...Array.from({ length: 8 }, (_, i) => locator.slice(i * 16, i * 16 + 16)),
  ];
};

describeWithThrowawayPostgres("what a door leaves behind", () => {
  beforeAll(async () => {
    database = await freshDatabase();
    // Every statement the worker sends, with its parameters, in the server log.
    await database.client.query(
      `ALTER DATABASE "${database.name}" SET log_statement = 'all'`,
    );
    await database.client.query(
      `ALTER DATABASE "${database.name}" SET log_parameter_max_length = -1`,
    );
    worker = await startSignalingWorker(
      database.url,
      {
        P2PARTY_TEST_HOOKS: "1",
        P2PARTY_ROLES: "signal,relay",
        P2PARTY_TEST_RELAY_WITHOUT_COTURN: "1",
        P2PARTY_STATE_DIR: state,
        COTURN_SECRET: crypto.randomBytes(32).toString("hex"),
        COTURN_URLS: "turn:relay.test:58683?transport=udp",
      },
      true,
    );
  }, 60_000);
  afterAll(async () => {
    for (const session of sessions.splice(0)) session.close();
    await worker?.stop();
    await database?.drop();
    rmSync(state, { recursive: true, force: true });
  });

  test("R4.2: ten knocks write only UNLOGGED door rows; no locator in any table or log; nothing left after the grace", async () => {
    const db = database!;
    const inserted = await countInserts(db, await tables(db));
    const counts = async () =>
      (await (
        await fetch(`http://${worker!.host}/test/doors`)
      ).json()) as Record<string, number>;

    const locator = newLocator();
    const holder = await doorLogin(worker!, { ip: "198.18.0.1" });
    sessions.push(holder);
    expect((await openDoor(holder, locator, newDoorKey())).type).toBe(
      "doorOpened",
    );
    const door = serveDoor(holder, "2468");

    // Ten knocks from ten sources: six admitted, three refused, one that
    // its arrival abandons. The first two admitted stay for their grants.
    const outcomes: string[] = [];
    const admitted: DoorSession[] = [];
    for (let i = 0; i < 10; i++) {
      const arrival = await doorLogin(worker!, {
        ip: `198.18.${String(i + 1)}.1`,
      });
      sessions.push(arrival);
      if (i === 9) {
        // The holder's serveDoor takes the doorKnocked; this arrival walks
        // away before sending anything.
        const knockId = sendKnock(arrival, locator);
        await Bun.sleep(100);
        sendEnd(arrival, knockId, "gone");
        await Bun.sleep(100);
        outcomes.push("abandoned");
      } else
        outcomes.push(
          (await arrive(arrival, locator, i < 6 ? "2468" : "1357")).kind,
        );
      if (i < 2) admitted.push(arrival);
      else arrival.close();
    }
    expect(outcomes.filter((o) => o === "admitted")).toHaveLength(6);
    expect(outcomes.filter((o) => o === "refused")).toHaveLength(3);
    door.stop();

    // Real grants. The first arrival spends its source's budget of four and
    // is refused a fifth; the second arrival, from another network, still
    // gets its own (one door-wide budget would have left it nothing). The
    // holder, with nobody entering any more, gets none.
    const [first, second] = admitted as [DoorSession, DoorSession];
    for (let i = 0; i < 4; i++)
      expect((await relayGrant(first)).username).toBeString();
    const spent = await relayGrant(first);
    expect(spent.code).toBe("relay_busy");
    expect(spent.retryAfterSeconds).toBeGreaterThan(0);
    for (let i = 0; i < 2; i++)
      expect((await relayGrant(second)).username).toBeString();
    expect((await relayGrant(holder)).code).toBe("invalid_account");
    // The logged grant table: one account per socket, six grants, and no
    // account derived from the door or the source: not the day tag's old
    // principal, not the tag, not the locator, not the address or its /24.
    const { rows: grants } = await db.client.query<{ account: Buffer }>(
      `SELECT account FROM p2party_relay.grants ORDER BY issued_at`,
    );
    expect(grants).toHaveLength(6);
    const accounts = grants.map((g) => g.account.toString("hex"));
    expect(new Set(accounts).size).toBe(2);
    const tag = new DoorTags(Buffer.from(TEST_DOOR_TAG_SECRET))
      .tag(locator, utcDay())
      .toString("hex");
    const doorDerived = [
      `door:${tag}`,
      tag,
      locator,
      `door-holder:${tag}`,
      `door-arrival:${tag}`,
      ...["198.18.1.1", "198.18.2.1"].flatMap((address) => [
        address,
        `door:${address}`,
        `${address.split(".").slice(0, 3).join(".")}.0/24`,
      ]),
    ].map((id) =>
      crypto
        .createHash("sha512")
        .update("p2party/relay/account/v2\0")
        .update(id)
        .digest("hex"),
    );
    for (const account of accounts) {
      expect(doorDerived).not.toContain(account);
      expect(account.includes(tag.slice(0, 32))).toBe(false);
    }
    // The grants are their sockets': closing a socket revokes its grants
    // (security review of 6 December, H1), which ends their allocations now
    // and keeps them counted for the hour.
    const live = async () =>
      Number(
        (
          await db.client.query(
            `SELECT count(*) AS n FROM p2party_relay.grants
             WHERE returned_at IS NULL`,
          )
        ).rows[0].n,
      );
    expect(await live()).toBe(6);
    first.close();
    await first.closedAt;
    for (let i = 0; (await live()) !== 2; i++) {
      if (i > 100) throw new Error("the grants outlived their socket");
      await Bun.sleep(20);
    }
    second.close();
    await second.closedAt;
    for (let i = 0; (await live()) !== 0; i++) {
      if (i > 100) throw new Error("the grants outlived their socket");
      await Bun.sleep(20);
    }
    expect(
      Number(
        (
          await db.client.query(
            `SELECT count(*) AS n FROM p2party_relay.grants`,
          )
        ).rows[0].n,
      ),
    ).toBe(6);

    holder.close();
    await holder.closedAt;
    const leftAt = Date.now();
    await Bun.sleep(200);
    expect(await counts()).toEqual({
      holdings: 0,
      knocks: 0,
      sockets: 0,
      shares: 0,
      admitted: 0,
    });

    // PostgreSQL: rows only in the UNLOGGED door tables (and relay grants).
    await Bun.sleep(1_000);
    const rows = await inserted();
    expect(rows.map((row) => row.name)).toContain("p2party_relay.grants");
    const doorTables = ["public.Door", "public.DoorKnock", "public.DoorSignal"];
    expect(
      rows
        .map((row) => row.name)
        .filter(
          (name) =>
            !doorTables.includes(name) && !name.startsWith("p2party_relay."),
        ),
    ).toEqual([]);
    expect(rows.map((row) => row.name)).toContain("public.Door");
    const { rows: persistence } = await db.client.query<{ p: string }>(
      `SELECT DISTINCT relpersistence AS p FROM pg_class
       WHERE relname IN ('Door', 'DoorKnock', 'DoorSignal')
         AND relkind = 'r'`,
    );
    expect(persistence).toEqual([{ p: "u" }]);
    // The door, in its grace, is the only row left.
    const { rows: doorsLeft } = await db.client.query(
      `SELECT "graceUntil" IS NOT NULL AS grace FROM "Door"`,
    );
    expect(doorsLeft).toEqual([{ grace: true }]);

    // No form of the locator in any table or any line the worker wrote.
    const dump = await everyRow(db);
    const lines = worker!.lines.join("\n");
    for (const form of forms(locator)) {
      expect(dump.includes(form)).toBe(false);
      expect(lines.includes(form)).toBe(false);
    }
    // The worker did write lines (connects, disconnects), so the grep read
    // something.
    expect(worker!.lines.length).toBeGreaterThan(0);
    // PostgreSQL's own log, every statement and parameter of this database.
    const serverLog = process.env.P2PARTY_TEST_POSTGRES_LOG;
    if (serverLog) {
      const log = readFileSync(serverLog, "utf8");
      expect(log).toContain('INSERT INTO "DoorKnock"');
      for (const form of forms(locator)) expect(log.includes(form)).toBe(false);
    }

    // After the grace and the next sweep (every 5 s), the door tables are
    // empty, and so are the worker's maps.
    await Bun.sleep(Math.max(0, leftAt + 121_000 - Date.now()));
    const empty = async () =>
      Number(
        (
          await db.client.query(
            `SELECT (SELECT count(*) FROM "Door") + (SELECT count(*) FROM "DoorKnock")
               + (SELECT count(*) FROM "DoorSignal") AS n`,
          )
        ).rows[0].n,
      ) === 0;
    for (let i = 0; !(await empty()); i++) {
      if (i > 120) throw new Error("door rows left after the grace");
      await Bun.sleep(100);
    }
    expect(Date.now() - leftAt).toBeLessThan(130_000);
    expect(await counts()).toEqual({
      holdings: 0,
      knocks: 0,
      sockets: 0,
      shares: 0,
      admitted: 0,
    });
    const after = worker!.lines.join("\n");
    for (const form of forms(locator)) expect(after.includes(form)).toBe(false);
  }, 180_000);
});
