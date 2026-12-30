import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import type { Client } from "pg";
import { Bookings } from "../src/rendezvous/bookings";
import { gateway } from "../src/rendezvous/gateway";
import { pruneTextBoard } from "../src/rendezvous/textBoard";
import { freshDatabase, throwawayServerUrl } from "./db/throwawayPostgres";

const origins = ["https://first.example", "https://second.example"];
const api = (bookings: Bookings) => gateway(bookings, origins, origins);
const path = "/service/text/v1";
const binary = { "content-type": "application/octet-stream" };
const post = (
  body: Buffer<ArrayBuffer>,
  origin = origins[0],
  headers: HeadersInit = binary,
) => new Request(origin + path, { method: "POST", headers, body });
const get = (after: string | bigint = "0", origin = origins[0]) =>
  new Request(origin + path + "/" + String(after));
const largePage =
  "application/octet-stream; rows=256, application/octet-stream";
const wide = (after: bigint = 0n) =>
  new Request(get(after), { headers: { Accept: largePage } });
const ack = (
  body: Buffer<ArrayBuffer>,
  origin = origins[0],
  headers: HeadersInit = binary,
) => new Request(origin + path + "/ack", { method: "POST", headers, body });
const cleared = (after: string | bigint = "0", origin = origins[0]) =>
  get("cleared/" + after, origin);
const digest = (proof: Buffer) => createHash("sha256").update(proof).digest();
const read = async (result: Response) => {
  expect(result.status).toBe(200);
  expect(result.headers.get("content-type")).toBe(binary["content-type"]);
  expect(result.headers.get("cache-control")).toBe("no-store");
  return Buffer.from(await result.arrayBuffer());
};

test("the public text board accepts only uncredentialed posts and global cursors", async () => {
  const bookings = new Bookings("postgresql://127.0.0.1:1/unreachable");
  try {
    const handle = api(bookings);
    const preflight = await handle(
      new Request(origins[0] + path, { method: "OPTIONS" }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-headers")).toBe(
      "content-type",
    );
    const body = randomBytes(8192);
    for (const request of [ack(randomBytes(32)), cleared()]) {
      expect(
        (await handle(new Request(request.url, { method: "OPTIONS" }))).status,
      ).toBe(204);
    }
    for (const size of [0, 29, 31, 33, 524289])
      expect((await handle(ack(randomBytes(size)))).status).toBe(400);
    expect((await handle(ack(randomBytes(32), origins[0], {}))).status).toBe(
      415,
    );
    expect((await handle(get("ack"))).status).toBe(405);
    expect((await handle(get("ack?room=a"))).status).toBe(404);
    for (const header of ["cookie", "authorization", "proxy-authorization"]) {
      expect(
        (
          await handle(
            ack(randomBytes(32), origins[0], { ...binary, [header]: "value" }),
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await handle(
            new Request(cleared(), { headers: { [header]: "value" } }),
          )
        ).status,
      ).toBe(400);
      expect(
        (await handle(post(body, origins[0], { ...binary, [header]: "value" })))
          .status,
      ).toBe(400);
      expect(
        (await handle(new Request(get(), { headers: { [header]: "value" } })))
          .status,
      ).toBe(400);
    }
    for (const size of [0, 28, 524289])
      expect((await handle(post(randomBytes(size)))).status).toBe(400);
    expect(
      (await handle(post(body, origins[0], { "content-type": "text/plain" })))
        .status,
    ).toBe(415);
    for (const invalid of [
      "",
      "-1",
      "1.5",
      "01",
      "9223372036854775808",
      "0?room=x",
      "0/member",
    ]) {
      expect((await handle(get(invalid))).status).toBe(404);
      expect((await handle(cleared(invalid))).status).toBe(404);
    }
    expect(
      (await handle(new Request(get(), { method: "DELETE" }))).status,
    ).toBe(405);
  } finally {
    await bookings.close();
  }
});

const local = test.skipIf(!throwawayServerUrl);
async function seed(
  client: Client,
  first: number,
  last: number,
  bytes: number,
) {
  await client.query(
    `INSERT INTO p2party_rendezvous.text_v1(store,position,expires_at,body)
     SELECT 'first.example',i,now()+interval '24 hours',lpad(i::text,$3,'x')::bytea
     FROM generate_series($1::int,$2::int) i`,
    [first, last, bytes],
  );
  await client.query(
    `INSERT INTO p2party_rendezvous.text_v1_head
     SELECT store,max(position),count(*),sum(octet_length(body))
     FROM p2party_rendezvous.text_v1 GROUP BY store
     ON CONFLICT(store) DO UPDATE SET position=excluded.position,
       records=excluded.records,bytes=excluded.bytes`,
  );
}

local(
  "each validator has a separate cursor and a retry keeps the original expiry",
  async () => {
    const db = await freshDatabase([]);
    const first = new Bookings(db.url, { paid: false });
    const second = new Bookings(db.url, { paid: false });
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await Promise.all([first.initialize(), second.initialize()]);
      const a = api(first),
        b = api(second);
      const ciphertext = randomBytes(431);
      const writes = await Promise.all([
        a(post(ciphertext)),
        b(post(ciphertext)),
      ]);
      expect(writes.map((r) => r.status)).toEqual([204, 204]);
      const one = await read(await b(get()));
      expect(one.length).toBe(443);
      expect(one.readBigInt64BE()).toBe(1n);
      expect(await read(await a(get("0", origins[1])))).toHaveLength(0);
      const expiry = await db.client.query(
        "SELECT expires_at BETWEEN now()+interval '23 hours 59 minutes' AND now()+interval '24 hours' AS ok FROM p2party_rendezvous.text_v1",
      );
      expect(expiry.rows).toEqual([{ ok: true }]);
      await db.client.query(
        "UPDATE p2party_rendezvous.text_v1 SET expires_at=now()+interval '1 minute'",
      );
      expect((await b(post(ciphertext))).status).toBe(204);
      expect((await a(post(randomBytes(31), origins[1]))).status).toBe(204);
      expect((await a(post(ciphertext, origins[1]))).status).toBe(204);
      const other = await read(await b(get("1", origins[1])));
      expect(other.readBigInt64BE()).toBe(2n);
      expect(other.subarray(12).equals(ciphertext)).toBe(true);
      expect(await read(await a(get("1")))).toHaveLength(0);
      await db.client.query(
        "UPDATE p2party_rendezvous.text_v1 SET expires_at=expires_at-interval '2 minutes'",
      );
      expect(await read(await a(get()))).toHaveLength(0);
      expect((await read(await b(get("1", origins[1])))).equals(other)).toBe(
        true,
      );
      expect((await a(post(ciphertext))).status).toBe(204);
      expect((await read(await b(get()))).readBigInt64BE()).toBe(2n);
    } finally {
      await Promise.all([first.close(), second.close()]);
      await db.drop();
    }
  },
);

local(
  "the feed survives gateway restarts and paginates exact 64-bit positions",
  async () => {
    const db = await freshDatabase([]);
    const first = new Bookings(db.url, { paid: false });
    const second = new Bookings(db.url, { paid: false });
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await first.initialize();
      const writer = api(first);
      expect(await read(await writer(get()))).toHaveLength(0);
      await db.client.query(
        "INSERT INTO p2party_rendezvous.text_v1_head VALUES('first.example',9007199254740992)",
      );
      const cells = Array.from({ length: 33 }, (_, i) => randomBytes(29 + i));
      for (const cell of cells)
        expect((await writer(post(cell))).status).toBe(204);
      await first.close();
      await second.initialize();
      const reader = api(second);
      const page = await read(await reader(get()));
      expect(page.equals(await read(await reader(get("0", origins[0]))))).toBe(
        true,
      );
      let cursor = 9007199254740992n;
      let offset = 0;
      for (let i = 0; i < 32; i++) {
        expect(page.readBigInt64BE(offset)).toBe(++cursor);
        expect(page.readUInt32BE(offset + 8)).toBe(cells[i].length);
        expect(
          page
            .subarray(offset + 12, offset + 12 + cells[i].length)
            .equals(cells[i]),
        ).toBe(true);
        offset += 12 + cells[i].length;
      }
      expect(offset).toBe(page.length);
      const last = await read(await reader(get(cursor)));
      expect(last).toHaveLength(12 + cells[32].length);
      expect(last.readBigInt64BE()).toBe(++cursor);
      expect(last.subarray(12).equals(cells[32])).toBe(true);
      expect(await read(await reader(get(cursor)))).toHaveLength(0);
      const columns = await db.client.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema='p2party_rendezvous' AND table_name='text_v1' ORDER BY ordinal_position",
      );
      expect(columns.rows.map((row) => row.column_name)).toEqual([
        "store",
        "position",
        "expires_at",
        "body",
      ]);
      await db.client.query(
        "UPDATE p2party_rendezvous.text_v1 SET expires_at=expires_at-interval '24 hours'",
      );
      expect(await read(await reader(get()))).toHaveLength(0);
      await pruneTextBoard(second.pool);
      expect(
        (
          await db.client.query(
            "SELECT position FROM p2party_rendezvous.text_v1",
          )
        ).rowCount,
      ).toBe(0);
    } finally {
      if (!first.pool.ended) await first.close();
      await second.close();
      await db.drop();
    }
  },
);

local(
  "readers can opt into 256 rows while ordinary v1 reads stay at 32",
  async () => {
    const db = await freshDatabase([]);
    const bookings = new Bookings(db.url, { paid: false });
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await bookings.initialize();
      const handle = api(bookings);
      await seed(db.client, 1, 258, 400);
      await db.client.query(
        "UPDATE p2party_rendezvous.text_v1 SET expires_at=now() WHERE position=10",
      );
      const response = await handle(wide());
      expect(response.headers.get("vary")).toBe("Accept");
      const page = await read(response);
      const stride = 400 + 12;
      expect(page).toHaveLength(256 * stride);
      for (let i = 0; i < 256; i++)
        expect(page.readBigInt64BE(i * stride)).toBe(
          BigInt(i + (i < 9 ? 1 : 2)),
        );
      const last = await read(await handle(wide(257n)));
      expect(last).toHaveLength(stride);
      expect(last.readBigInt64BE()).toBe(258n);
      expect(await read(await handle(wide(258n)))).toHaveLength(0);
      for (const accept of ["*/*", largePage.replace("256", "999999")]) {
        const request = new Request(get(), { headers: { accept } });
        expect(await read(await handle(request))).toEqual(
          page.subarray(0, 32 * stride),
        );
      }
    } finally {
      await bookings.close();
      await db.drop();
    }
  },
);

local(
  "concurrent gateways share write limits and never evict live ciphertext",
  async () => {
    const db = await freshDatabase([]);
    const first = new Bookings(db.url, { paid: false });
    const second = new Bookings(db.url, { paid: false });
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await Promise.all([first.initialize(), second.initialize()]);
      const a = api(first),
        b = api(second);
      const body = randomBytes(8192);
      await seed(db.client, 1, 383, 30);
      const compete = async () => {
        const responses = await Promise.all([
          a(post(randomBytes(30))),
          b(post(randomBytes(30))),
        ]);
        expect(responses.map((r) => r.status).sort()).toEqual([204, 429]);
        expect(
          responses.find((r) => r.status === 429)!.headers.get("retry-after"),
        ).toBe("60");
      };
      await compete();
      await seed(db.client, 385, 16383, 30);
      await db.client.query(
        "UPDATE p2party_rendezvous.text_v1 SET expires_at=now()+interval '30 minutes'",
      );
      await compete();
      expect((await a(post(body))).status).toBe(429);
      expect(
        (
          await db.client.query(
            "SELECT count(*)::int AS total, min(position) AS first FROM p2party_rendezvous.text_v1",
          )
        ).rows[0],
      ).toEqual({ total: 16384, first: "1" });
      await db.client.query(
        "UPDATE p2party_rendezvous.text_v1 SET expires_at=now() WHERE position=1",
      );
      expect((await b(post(body))).status).toBe(204);
      expect((await read(await a(get()))).readBigInt64BE()).toBe(2n);
      expect((await a(post(body))).status).toBe(204);
      expect((await b(post(randomBytes(31), origins[1]))).status).toBe(204);
      expect(
        (
          await db.client.query(
            `SELECT store, records=count(*) AS correct_count,
           bytes=sum(octet_length(body)) AS correct_bytes
         FROM p2party_rendezvous.text_v1_head JOIN p2party_rendezvous.text_v1 USING(store)
         GROUP BY store,records,bytes ORDER BY store`,
          )
        ).rows,
      ).toEqual([
        { store: "first.example", correct_count: true, correct_bytes: true },
        { store: "second.example", correct_count: true, correct_bytes: true },
      ]);
    } finally {
      await Promise.all([first.close(), second.close()]);
      await db.drop();
    }
  },
);

local(
  "the byte budget counts exact ciphertext lengths and returns complete rows only",
  async () => {
    const db = await freshDatabase([]);
    const bookings = new Bookings(db.url, { paid: false });
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await bookings.initialize();
      const handle = api(bookings);
      const body = randomBytes(524288);
      for (const n of [524288, 524288 - 24, 29])
        expect((await handle(post(body.subarray(0, n)))).status).toBe(204);
      const page = await read(await handle(get()));
      expect(page.length).toBe(1048576);
      expect((await read(await handle(wide()))).equals(page)).toBe(true);
      expect(page.readUInt32BE(8)).toBe(524288);
      expect(page.readUInt32BE(524288 + 12 + 8)).toBe(524288 - 24);
      const last = await read(await handle(get("2")));
      expect(last.length).toBe(41);
      expect(last.readBigInt64BE()).toBe(3n);
      await seed(db.client, 4, 256, 524288);
      const large = await read(await handle(wide(3n)));
      expect(large).toHaveLength(524288 + 12);
      expect(large.readBigInt64BE()).toBe(4n);
      await db.client.query(
        "UPDATE p2party_rendezvous.text_v1 SET expires_at=now()+interval '30 minutes'",
      );
      expect((await handle(post(randomBytes(524288)))).status).toBe(429);
      expect((await handle(post(body.subarray(0, 524288 - 5)))).status).toBe(
        204,
      );
      expect((await handle(post(randomBytes(29)))).status).toBe(429);
    } finally {
      await bookings.close();
      await db.drop();
    }
  },
);

local(
  "a proven delivery removes matching copies once and suppresses retries until their original expiry",
  async () => {
    const db = await freshDatabase([]);
    const first = new Bookings(db.url, { paid: false });
    const second = new Bookings(db.url, { paid: false });
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await Promise.all([first.initialize(), second.initialize()]);
      const a = api(first),
        b = api(second);
      const proof = randomBytes(32);
      const commitment = digest(proof);
      const body = Buffer.concat([commitment, randomBytes(180)]);
      const other = Buffer.concat([commitment, randomBytes(190)]);
      expect((await a(ack(proof))).status).toBe(202);
      expect(await read(await b(cleared()))).toHaveLength(0);
      expect(
        (await db.client.query("SELECT FROM p2party_rendezvous.text_v1_head"))
          .rowCount,
      ).toBe(0);
      expect((await a(post(body))).status).toBe(204);
      expect((await a(post(other))).status).toBe(204);
      expect((await b(post(body, origins[1]))).status).toBe(204);
      expect((await b(ack(commitment))).status).toBe(202);
      expect((await b(ack(randomBytes(32)))).status).toBe(202);
      expect(await read(await a(get()))).toHaveLength(
        24 + body.length + other.length,
      );
      const {
        rows: [{ expiry }],
      } = await db.client.query(
        "SELECT max(expires_at)::text AS expiry FROM p2party_rendezvous.text_v1 WHERE store='first.example'",
      );
      const writes = await Promise.all([
        a(ack(proof)),
        b(post(body)),
        b(ack(proof)),
        a(post(other)),
      ]);
      for (const result of writes) expect(result.status).toBe(204);
      expect((await b(post(body))).status).toBe(204);
      expect(await read(await b(get()))).toHaveLength(0);
      expect(await read(await a(cleared("0", origins[1])))).toHaveLength(0);
      expect((await read(await a(get("0", origins[1])))).subarray(12)).toEqual(
        body,
      );
      expect(
        (
          await db.client.query(
            "SELECT position,records,bytes,cleared FROM p2party_rendezvous.text_v1_head WHERE store='first.example'",
          )
        ).rows,
      ).toEqual([{ position: "2", records: 0, bytes: 0, cleared: "1" }]);
      expect(
        (
          await db.client.query(
            "SELECT expires_at::text AS expiry,commitment FROM p2party_rendezvous.text_v1_cleared",
          )
        ).rows,
      ).toEqual([{ expiry, commitment }]);
      const entry = await read(await a(cleared()));
      expect(entry).toHaveLength(40);
      expect(entry.readBigInt64BE()).toBe(1n);
      expect(entry.subarray(8)).toEqual(commitment);
      expect(await read(await b(cleared(1n)))).toHaveLength(0);
      expect((await b(ack(proof, origins[1]))).status).toBe(204);
      expect(await read(await a(cleared("0", origins[1])))).toEqual(entry);

      await db.client.query(
        "UPDATE p2party_rendezvous.text_v1_cleared SET expires_at=now()",
      );
      await db.client.query(
        "UPDATE p2party_rendezvous.text_v1_recent SET expires_at=now()",
      );
      expect(await read(await a(cleared()))).toHaveLength(0);
      expect((await a(ack(proof))).status).toBe(202);
      await pruneTextBoard(first.pool);
      for (const table of ["text_v1_recent", "text_v1_cleared"])
        expect(
          (await db.client.query("SELECT FROM p2party_rendezvous." + table))
            .rowCount,
        ).toBe(0);
      expect((await a(post(body))).status).toBe(204);
      expect((await read(await b(get()))).readBigInt64BE()).toBe(3n);
      expect((await a(ack(proof))).status).toBe(204);
      expect((await read(await b(cleared(1n)))).readBigInt64BE()).toBe(2n);
    } finally {
      await Promise.all([first.close(), second.close()]);
      await db.drop();
    }
  },
);

local(
  "clearing ciphertext never returns the last minute of record or byte quota",
  async () => {
    const db = await freshDatabase([]);
    const bookings = new Bookings(db.url, { paid: false });
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await bookings.initialize();
      const handle = api(bookings);
      const proof = randomBytes(32);
      const body = Buffer.concat([digest(proof), randomBytes(524288 - 32)]);
      await seed(db.client, 1, 383, 30);
      expect((await handle(post(body))).status).toBe(204);
      expect((await handle(ack(proof))).status).toBe(204);
      expect((await handle(post(body))).status).toBe(204);
      expect((await handle(post(randomBytes(29)))).status).toBe(429);
      await db.client.query(
        "UPDATE p2party_rendezvous.text_v1 SET expires_at=now()+interval '22 hours'",
      );
      await seed(db.client, 385, 415, 524288);
      expect((await handle(post(randomBytes(29)))).status).toBe(429);
      await db.client.query(
        "UPDATE p2party_rendezvous.text_v1_recent SET expires_at=now()",
      );
      expect((await handle(post(randomBytes(29)))).status).toBe(204);
      expect((await handle(post(body))).status).toBe(204);
      expect(
        (
          await db.client.query(
            "SELECT FROM p2party_rendezvous.text_v1 WHERE position=384",
          )
        ).rowCount,
      ).toBe(0);
    } finally {
      await bookings.close();
      await db.drop();
    }
  },
);

local(
  "the public clearance feed paginates independently across restarts and exact 64-bit cursors",
  async () => {
    const db = await freshDatabase([]);
    const first = new Bookings(db.url, { paid: false });
    const second = new Bookings(db.url, { paid: false });
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await first.initialize();
      const proof = randomBytes(32);
      const body = Buffer.concat([digest(proof), randomBytes(40)]);
      const start = 9007199254740992n;
      const writer = api(first);
      expect((await writer(post(body))).status).toBe(204);
      await db.client.query(
        `INSERT INTO p2party_rendezvous.text_v1_cleared(store,position,expires_at,commitment)
       SELECT 'first.example', $1::bigint+i, now()+interval '2 hours', sha256(i::text::bytea)
       FROM generate_series(1,512) i`,
        [start.toString()],
      );
      await db.client.query(
        "UPDATE p2party_rendezvous.text_v1_head SET cleared=$1",
        [(start + 512n).toString()],
      );
      expect((await writer(ack(proof))).status).toBe(204);
      await first.close();
      await second.initialize();
      const reader = api(second);
      expect((await reader(post(body))).status).toBe(204);
      expect(await read(await reader(get()))).toHaveLength(0);
      const page = await read(await reader(cleared()));
      expect(page).toHaveLength(512 * 40);
      expect(page.readBigInt64BE()).toBe(start + 1n);
      expect(page.readBigInt64BE(511 * 40)).toBe(start + 512n);
      const last = await read(await reader(cleared(start + 512n)));
      expect(last).toHaveLength(40);
      expect(last.subarray(8)).toEqual(digest(proof));
      expect(last.readBigInt64BE()).toBe(start + 513n);
      expect(await read(await reader(cleared(start + 513n)))).toHaveLength(0);
    } finally {
      if (!first.pool.ended) await first.close();
      await second.close();
      await db.drop();
    }
  },
);
