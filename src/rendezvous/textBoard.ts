import type { Pool, PoolClient } from "pg";
import { inTransaction } from "../db/transaction";
import { readRequestBody } from "../utils/readRequestBody";

export const textPath = "/service/text/v1";
export const textTtlSeconds = 24 * 60 * 60;
const minBytes = 29;
const maxBytes = 512 * 1024;
const pageBytes = 1024 * 1024;
const binary = "application/octet-stream";
const headers = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-expose-headers": "retry-after",
  "access-control-max-age": "600",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};
const empty = (status: number, retry?: number) =>
  new Response(null, {
    status,
    headers: retry ? { ...headers, "retry-after": String(retry) } : headers,
  });

export const pruneTextBoard = (db: Pool | PoolClient, store?: string) =>
  db.query(
    `WITH expired AS (
       DELETE FROM p2party_rendezvous.text_v1
       WHERE expires_at <= statement_timestamp() AND ($1::text IS NULL OR store=$1)
       RETURNING store,octet_length(body) AS bytes
     ), released AS (
       SELECT store,count(*) AS records,sum(bytes) AS bytes FROM expired GROUP BY store
     )
     UPDATE p2party_rendezvous.text_v1_head AS head
     SET records=head.records-released.records,bytes=head.bytes-released.bytes
     FROM released WHERE head.store=released.store`,
    [store ?? null],
  );

async function append(pool: Pool, store: string, body: Buffer) {
  return inTransaction(pool, async (db) => {
    // Take the lock before assigning a position. A later commit below the
    // reader's cursor would be invisible. Capacity shares the same lock.
    await db.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
    const lock = await db.query(
      `SELECT pg_advisory_xact_lock(179246121,hashtext($1)), current_setting('fsync') AS fsync,
              set_config('synchronous_commit','on',true)`,
      [store],
    );
    if (lock.rows[0].fsync !== "on") throw Error("Text storage requires fsync");
    await pruneTextBoard(db, store);
    // A retry never moves a live record or extends its expiry, even at capacity.
    // Send ciphertext to PostgreSQL once. The durable counters move with the
    // cursor, so only the last minute of traffic needs counting on each write.
    const result = await db.query(
      `WITH existing AS (
         SELECT 1 FROM p2party_rendezvous.text_v1
         WHERE store=$1 AND sha512(body)=sha512($2::bytea) AND body=$2
       ), next AS (
         INSERT INTO p2party_rendezvous.text_v1_head AS head (store,position,records,bytes)
         SELECT $1,1,1,octet_length($2::bytea) FROM p2party_rendezvous.text_v1
         WHERE store=$1 AND expires_at > statement_timestamp() + ($3::int - 60) * interval '1 second'
         HAVING NOT EXISTS (SELECT FROM existing) AND count(*) < 384
           AND coalesce(sum(octet_length(body)),0) + octet_length($2::bytea) <= 16777216
         ON CONFLICT (store) DO UPDATE SET position=head.position+1,
           records=head.records+1,bytes=head.bytes+excluded.bytes
         WHERE head.records < 16384 AND head.bytes + excluded.bytes <= 134217728
         RETURNING store,position
       ), added AS (
         INSERT INTO p2party_rendezvous.text_v1 (store,position,expires_at,body)
         SELECT store,position,statement_timestamp()+$3::int * interval '1 second',$2::bytea FROM next
         RETURNING 1
       )
       SELECT 1 FROM existing UNION ALL SELECT 1 FROM added`,
      [store, body, textTtlSeconds],
    );
    return result.rowCount === 1;
  });
}

async function page(pool: Pool, store: string, after: string) {
  // PostgreSQL's text protocol normally doubles bytea payloads as hex.
  // Base64 is smaller on this hop. Decode straight into the binary HTTP page.
  const { rows } = await pool.query<{
    position: string;
    body: string;
    size: number;
  }>(
    `WITH page AS (
       SELECT position,body FROM p2party_rendezvous.text_v1
       WHERE store=$1 AND position > $2 AND expires_at > statement_timestamp()
       ORDER BY position LIMIT 32
     ), sizes AS (
       SELECT *, sum(12 + octet_length(body)) OVER (ORDER BY position) AS bytes FROM page
     )
     SELECT position,octet_length(body) AS size,encode(body,'base64') AS body
     FROM sizes WHERE bytes <= $3 ORDER BY position`,
    [store, after, pageBytes],
  );
  const bytes = Buffer.alloc(rows.reduce((n, row) => n + 12 + row.size, 0));
  let offset = 0;
  for (const row of rows) {
    bytes.writeBigInt64BE(BigInt(row.position), offset);
    bytes.writeUInt32BE(row.size, offset + 8);
    if (bytes.write(row.body, offset + 12, row.size, "base64") !== row.size)
      throw Error("Truncated text record");
    offset += 12 + row.size;
  }
  return new Response(bytes, {
    headers: { ...headers, "content-type": binary },
  });
}

/** Per-store limits only. No account, booking, source address or room lookup. */
export function textBoard(pool: Pool, store: string) {
  let busy = 0,
    calls = 0,
    reset = 0;
  return async (request: Request, path: string) => {
    const { method, headers } = request;
    if (
      headers.has("authorization") ||
      headers.has("cookie") ||
      headers.has("proxy-authorization")
    )
      return empty(400);
    const write = path === textPath;
    const after = path.slice(textPath.length + 1);
    if (
      !write &&
      (!/^(?:0|[1-9]\d{0,18})$/.test(after) ||
        BigInt(after) > 0x7fffffffffffffffn)
    )
      return empty(404);
    if (method === "OPTIONS") return empty(204);
    if (method !== (write ? "POST" : "GET")) return empty(405);
    if (
      write &&
      (headers.get("content-type")?.toLowerCase() !== binary ||
        headers.has("content-encoding"))
    )
      return empty(415);
    // Bound traffic and pending database work even while clients send slowly.
    const now = Date.now();
    if (now >= reset) {
      reset = now + 1000;
      calls = 0;
    }
    if (busy >= 4 || calls >= 128) return empty(429, 1);
    busy++;
    calls++;
    try {
      if (!write) return await page(pool, store, after);
      const body = await readRequestBody(request, maxBytes, 10000, () =>
        Error("Timeout"),
      ).catch(() => undefined);
      if (!body || body.length < minBytes) return empty(400);
      return (await append(pool, store, body)) ? empty(204) : empty(429, 60);
    } catch {
      return empty(503, 5);
    } finally {
      busy--;
    }
  };
}
