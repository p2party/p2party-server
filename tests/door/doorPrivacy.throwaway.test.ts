/**
 * What a door leaves behind (08-one-room-spec.md, section 2.3, and acceptance
 * test R4.2): no row in PostgreSQL outside the relay grants, no locator in any
 * log or any table, and nothing in the worker's memory 121 s after the holder
 * leaves. The last check waits the real grace of 120 s.
 */
import crypto from "node:crypto";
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
  newDoorKey,
  newLocator,
  openDoor,
  sendEnd,
  sendKnock,
  serveDoor,
  type DoorSession,
} from "./doorClient";

let database: ThrowawayDatabase | undefined;
let worker: SignalingWorker | undefined;
const sessions: DoorSession[] = [];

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
    worker = await startSignalingWorker(
      database.url,
      { P2PARTY_TEST_HOOKS: "1" },
      true,
    );
  }, 60_000);
  afterAll(async () => {
    for (const session of sessions.splice(0)) session.close();
    await worker?.stop();
    await database?.drop();
  });

  test("R4.2: ten knocks write no row; no locator in any log or table; nothing left 121 s after the holder leaves", async () => {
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
    // its arrival abandons.
    const outcomes: string[] = [];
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
      arrival.close();
    }
    expect(outcomes.filter((o) => o === "admitted")).toHaveLength(6);
    expect(outcomes.filter((o) => o === "refused")).toHaveLength(3);
    door.stop();

    // A relay request names the door's principal; without a relay role
    // it is refused, and either way nothing is written outside the relay.
    holder.send({
      type: "relay-challenge",
      protocolVersion: 8,
      fromPeerId: holder.id.peerId,
      requestId: crypto.randomUUID(),
    });
    const relay = await holder.next((f) => f.type === "relay-challenge");
    expect((relay.result as { code: string }).code).toBe("relay_busy");

    holder.close();
    await holder.closedAt;
    const leftAt = Date.now();
    await Bun.sleep(200);
    expect(await counts()).toMatchObject({ doors: 0, grace: 1, knocks: 0 });

    // PostgreSQL: no row inserted anywhere outside p2party_relay.
    await Bun.sleep(1_000);
    const rows = await inserted();
    expect(
      rows.filter((row) => !row.name.startsWith("p2party_relay.")),
    ).toEqual([]);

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

    // 121 s after the holder left, the door and grace maps are empty.
    await Bun.sleep(Math.max(0, leftAt + 121_000 - Date.now()));
    expect(await counts()).toEqual({
      doors: 0,
      grace: 0,
      remote: 0,
      remoteGrace: 0,
      knocks: 0,
      sockets: 0,
    });
    const after = worker!.lines.join("\n");
    for (const form of forms(locator)) expect(after.includes(form)).toBe(false);
  }, 180_000);
});
