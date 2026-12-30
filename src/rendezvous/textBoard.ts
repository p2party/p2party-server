import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { inTransaction } from "../db/transaction";
import { readRequestBody } from "../utils/readRequestBody";

export const textPath = "/service/text/v1";
export const textTtlSeconds = 24 * 60 * 60;
const minBytes = 29;
const maxBytes = 512 * 1024;
const pageBytes = 1024 * 1024;
const binary = "application/octet-stream";
// Old v1 readers reject a 33rd row. Only opt in on this exact Accept value.
const largePage = `${binary}; rows=256, ${binary}`;
const ackPath = textPath + "/ack";
const clearedPath = textPath + "/cleared/";
const proofBytes = 32;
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
    `WITH expired_clears AS (
       DELETE FROM p2party_rendezvous.text_v1_cleared
       WHERE expires_at <= statement_timestamp() AND ($1::text IS NULL OR store=$1)
     ), expired_budget AS (
       DELETE FROM p2party_rendezvous.text_v1_recent
       WHERE expires_at <= statement_timestamp() AND ($1::text IS NULL OR store=$1)
     ), expired AS (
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

function withFeedLock<T>(
  pool: Pool,
  store: string,
  write: (db: PoolClient) => Promise<T>,
) {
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
    return write(db);
  });
}

async function append(pool: Pool, store: string, body: Buffer) {
  return withFeedLock(pool, store, async (db) => {
    await pruneTextBoard(db, store);
    // A retry never moves a live record or extends its expiry, even at capacity.
    // Send ciphertext to PostgreSQL once. The durable counters move with the
    // cursor, so only the last minute of traffic needs counting on each write.
    const result = await db.query(
      `WITH existing AS (
         SELECT 1 FROM p2party_rendezvous.text_v1
         WHERE store=$1 AND sha512(body)=sha512($2::bytea) AND body=$2
         UNION ALL
         SELECT 1 FROM p2party_rendezvous.text_v1_cleared
         WHERE store=$1 AND commitment=substring($2::bytea,1,32)
           AND expires_at > statement_timestamp()
       ), recent AS (
         SELECT octet_length(body) AS bytes FROM p2party_rendezvous.text_v1
         WHERE store=$1 AND expires_at > statement_timestamp() + ($3::int - 60) * interval '1 second'
         UNION ALL
         SELECT bytes FROM p2party_rendezvous.text_v1_recent
         WHERE store=$1 AND expires_at > statement_timestamp()
       ), next AS (
         INSERT INTO p2party_rendezvous.text_v1_head AS head (store,position,records,bytes)
         SELECT $1,1,1,octet_length($2::bytea) FROM recent
         HAVING NOT EXISTS (SELECT FROM existing) AND count(*) < 384
           AND coalesce(sum(bytes),0) + octet_length($2::bytea) <= 16777216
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

async function acknowledge(pool: Pool, store: string, proof: Buffer) {
  // Only the commitment crosses the database boundary. Never send a secret
  // to PostgreSQL, including in the parameters of an unsuccessful query.
  const commitment = createHash("sha256").update(proof).digest();
  return withFeedLock(pool, store, async (db) => {
    const result = await db.query(
      `WITH removed AS (
         DELETE FROM p2party_rendezvous.text_v1
         WHERE store=$1 AND substring(body,1,32)=$2 AND expires_at > statement_timestamp()
         RETURNING expires_at,octet_length(body) AS bytes
       ), budget AS (
         INSERT INTO p2party_rendezvous.text_v1_recent (store,expires_at,bytes)
         SELECT $1,expires_at - ($3::int - 60) * interval '1 second',bytes FROM removed
         WHERE expires_at > statement_timestamp() + ($3::int - 60) * interval '1 second'
       ), released AS (
         SELECT count(*) AS records,sum(bytes) AS bytes,max(expires_at) AS expiry
         FROM removed HAVING count(*) > 0
       ), advanced AS (
         UPDATE p2party_rendezvous.text_v1_head AS head
         SET records=head.records-released.records,bytes=head.bytes-released.bytes,
             cleared=head.cleared+1
         FROM released WHERE head.store=$1
         RETURNING head.cleared,released.expiry
       ), published AS (
         INSERT INTO p2party_rendezvous.text_v1_cleared (store,position,expires_at,commitment)
         SELECT $1,cleared,expiry,$2 FROM advanced RETURNING 1
       )
       SELECT 1 FROM published UNION ALL
       SELECT 1 FROM p2party_rendezvous.text_v1_cleared
       WHERE store=$1 AND commitment=$2 AND expires_at > statement_timestamp()`,
      [store, commitment, textTtlSeconds],
    );
    return result.rowCount === 1;
  });
}

async function clearedPage(pool: Pool, store: string, after: string) {
  const { rows } = await pool.query<{ position: string; commitment: Buffer }>(
    `SELECT position,commitment FROM p2party_rendezvous.text_v1_cleared
     WHERE store=$1 AND position > $2 AND expires_at > statement_timestamp()
     ORDER BY position LIMIT 512`,
    [store, after],
  );
  const bytes = Buffer.alloc(rows.length * 40);
  for (const [i, row] of rows.entries()) {
    bytes.writeBigInt64BE(BigInt(row.position), i * 40);
    row.commitment.copy(bytes, i * 40 + 8);
  }
  return new Response(bytes, {
    headers: { ...headers, "content-type": binary },
  });
}

async function page(pool: Pool, store: string, after: string, limit: 32 | 256) {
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
       ORDER BY position LIMIT $4
     ), sizes AS (
       SELECT *, sum(12 + octet_length(body)) OVER (ORDER BY position) AS bytes FROM page
     )
     SELECT position,octet_length(body) AS size,encode(body,'base64') AS body
     FROM sizes WHERE bytes <= $3 ORDER BY position`,
    [store, after, pageBytes, limit],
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
    headers: { ...headers, "content-type": binary, vary: "Accept" },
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
    const ack = path === ackPath;
    const write = path === textPath || ack;
    const cleared = path.startsWith(clearedPath);
    const after = path.slice(
      cleared ? clearedPath.length : textPath.length + 1,
    );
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
      if (cleared) return await clearedPage(pool, store, after);
      if (!write) {
        const limit = headers.get("accept") === largePage ? 256 : 32;
        return await page(pool, store, after, limit);
      }
      const body = await readRequestBody(
        request,
        ack ? proofBytes : maxBytes,
        10000,
        () => Error("Timeout"),
      ).catch(() => undefined);
      if (!body || body.length < minBytes) return empty(400);
      if (ack) {
        if (body.length !== proofBytes) return empty(400);
        return empty((await acknowledge(pool, store, body)) ? 204 : 202);
      }
      return (await append(pool, store, body)) ? empty(204) : empty(429, 60);
    } catch {
      return empty(503, 5);
    } finally {
      busy--;
    }
  };
}
