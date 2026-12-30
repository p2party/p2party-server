// Opt in with the same loopback-only P2PARTY_TEST_POSTGRES_URL as the tests.
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Bookings } from "../../src/rendezvous/bookings";
import { textBoard, textPath } from "../../src/rendezvous/textBoard";
import {
  freshDatabase,
  throwawayServerUrl,
} from "../../tests/db/throwawayPostgres";

const count = 16256;
const size = 4096;
const iterations = 100;
const store = "first.example";

async function time(name: string, run: (i: number) => Promise<void>) {
  const samples: number[] = [];
  for (let i = 0; i < iterations + 10; i++) {
    const start = performance.now();
    await run(i);
    if (i >= 10) samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  console.log(
    `${name} (ms), n=${samples.length}: p50=${samples[49].toFixed(3)}, p95=${samples[94].toFixed(3)}`,
  );
}

test.skipIf(!throwawayServerUrl)(
  "validator text feed at 99% of its row limit",
  async () => {
    const db = await freshDatabase([]);
    const bookings = new Bookings(db.url, { paid: false });
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await bookings.initialize();
      // Generate independent, incompressible ciphertext-sized records. As in
      // the hosted deployment, both validators share the PostgreSQL instance.
      for (let start = 0; start < count; start += 128)
        await db.client.query(
          `INSERT INTO p2party_rendezvous.text_v1 (store,position,expires_at,body)
         SELECT validator, $1::int+i+1, now()+interval '12 hours',
                substring($2::bytea from i*$3::int+1 for $3)
         FROM generate_series(0,127) i, unnest(ARRAY['first.example','second.example']) validator`,
          [start, randomBytes(size * 128), size],
        );
      await db.client.query(
        "INSERT INTO p2party_rendezvous.text_v1_head SELECT store,max(position), count(*),sum(octet_length(body)) FROM p2party_rendezvous.text_v1 GROUP BY store",
      );
      await db.client.query("VACUUM ANALYZE p2party_rendezvous.text_v1");
      const tableBytes = await db.client.query(
        "SELECT pg_total_relation_size('p2party_rendezvous.text_v1') AS bytes",
      );
      console.log(
        `2 × ${count} rows × ${size} B. PostgreSQL table including indexes and TOAST: ${tableBytes.rows[0].bytes} B`,
      );
      const handler = textBoard(bookings.pool, store);
      const url = "https://" + store + textPath;
      await time("append", async () => {
        const request = new Request(url, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: randomBytes(size),
        });
        expect((await handler(request, textPath)).status).toBe(204);
      });
      for (const limit of [32, 256]) {
        await Bun.sleep(1050);
        const rows = Math.min(limit, Math.floor(1048576 / (size + 12)));
        const accept =
          limit === 32
            ? "*/*"
            : "application/octet-stream; rows=256, application/octet-stream";
        await time(`read ${rows} rows`, async (i) => {
          const after = "/" + String((i * 139) % (count - rows));
          const response = await handler(
            new Request(url + after, { headers: { accept } }),
            textPath + after,
          );
          expect(response.status).toBe(200);
          expect((await response.arrayBuffer()).byteLength).toBe(
            rows * (size + 12),
          );
        });
      }
    } finally {
      await bookings.close();
      await db.drop();
    }
  },
  60000,
);
