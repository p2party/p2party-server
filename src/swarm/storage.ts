import { Database } from "bun:sqlite";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  timingSafeEqual,
} from "node:crypto";
import {
  PIECE_BYTES,
  checkShape,
  checkHelperPlan,
  commit,
  decode,
  encode,
  indexFields,
  helperSlotLimit,
  pieceDigest,
  placement,
  receiptFields,
} from "@p2party/transfers/wire";
import type {
  Label,
  PieceIndex,
  Receipt,
  Slot,
  Term,
} from "@p2party/transfers/wire";
import { ByteRate, verifyIndex } from "@p2party/transfers";
import { readRequestBody } from "../utils/readRequestBody";

export class Rejected extends Error {
  constructor(readonly status: number) {
    super("Swarm request rejected");
  }
}
export const reject = (status: number): never => {
  throw new Rejected(status);
};
export function integer(n: number, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(n) || n < min || n > max) reject(400);
  return n;
}
export async function body(req: Request, limit: number) {
  return readRequestBody(req, limit, 120000, () => new Rejected(408));
}
export function bearer(req: Request) {
  const match = /^Bearer ([a-zA-Z0-9_-]{1,1024})$/.exec(
    req.headers.get("authorization") ?? "",
  );
  return match?.[1] ?? "";
}
export function equal(a: string, b: string) {
  const left = Buffer.from(a),
    right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
export function secret(db: Database, name: string, generate: () => string) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS secrets(name TEXT PRIMARY KEY, value TEXT NOT NULL)",
  );
  const found = db
    .query<{ value: string }, [string]>(
      "SELECT value FROM secrets WHERE name=?",
    )
    .get(name);
  if (found) return found.value;
  const value = generate();
  db.run("INSERT INTO secrets VALUES(?,?)", [name, value]);
  return value;
}
interface Hold {
  id: string;
  slot: Slot;
  count: number;
  hours: Term;
  layout: string;
  writer: string;
  reader: string;
  helper: string;
  stride: number;
  offset: number;
  expires: number;
  sealed: number;
  helperPieces: number | null;
}
export interface StoragePolicy {
  admission: string;
  storageBytes: number;
  slots: number;
  uploadBytesPerSecond: number;
  downloadBytesPerSecond: number;
}
export function storage(db: Database, policy: StoragePolicy) {
  integer(policy.slots, 1, 128);
  integer(policy.storageBytes, PIECE_BYTES);
  if (!/^[A-Za-z0-9_-]{22,256}$/.test(policy.admission))
    throw Error("Set a high-entropy storage admission capability");
  const outgoing = new ByteRate(policy.uploadBytesPerSecond),
    incoming = new ByteRate(policy.downloadBytesPerSecond);
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS holds(id TEXT PRIMARY KEY,slot INTEGER,count INTEGER,hours INTEGER,layout TEXT,writer TEXT,reader TEXT,helper TEXT,stride INTEGER,offset INTEGER,expires INTEGER,sealed INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS pieces(id TEXT REFERENCES holds ON DELETE CASCADE,n INTEGER,label INTEGER,digest TEXT,data BLOB,PRIMARY KEY(id,n));
    CREATE TABLE IF NOT EXISTS manifests(id TEXT PRIMARY KEY REFERENCES holds ON DELETE CASCADE,json TEXT,receipt TEXT);
    CREATE TABLE IF NOT EXISTS helper_plans(id TEXT PRIMARY KEY REFERENCES holds ON DELETE CASCADE,budget INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS helper_pieces(id TEXT REFERENCES holds ON DELETE CASCADE,n INTEGER NOT NULL,commitment TEXT NOT NULL,PRIMARY KEY(id,n));
    CREATE INDEX IF NOT EXISTS helper_claims ON helper_pieces(id,commitment);
    CREATE INDEX IF NOT EXISTS holds_expiry ON holds(expires);`);
  const key = createPrivateKey({
    key: Buffer.from(
      secret(db, "custody", () =>
        generateKeyPairSync("ed25519")
          .privateKey.export({ type: "pkcs8", format: "der" })
          .toString("base64"),
      ),
      "base64",
    ),
    format: "der",
    type: "pkcs8",
  });
  const operator = createPublicKey(key).export({ format: "jwk" }).x!;
  const find = db.query<Hold, [string]>(
    "SELECT h.*, p.budget AS helperPieces FROM holds h LEFT JOIN helper_plans p ON p.id=h.id WHERE h.id=? AND expires>unixepoch('now')*1000",
  );
  const collect = () =>
    db.run("DELETE FROM holds WHERE expires<=?", [Date.now()]);
  let active = 0;
  const totals = { storedBytes: 0, helperReadBytes: 0, pickupReadBytes: 0 };
  async function handle(req: Request, path: string[]) {
    const [action, id, n, l] = path;
    if (action === "operator" && path.length === 1 && req.method === "GET")
      return Response.json({ version: 1, key: operator });
    if (action === "reserve" && path.length === 1 && req.method === "POST") {
      if (!equal(bearer(req), policy.admission)) reject(403);
      const h = JSON.parse((await body(req, 16384)).toString());
      checkShape(h.count, h.hours);
      decode(h.id, 16);
      integer(h.slot, 0, 1);
      decode(h.layout, Math.ceil(h.count / 8));
      integer(h.stride, 1, h.count);
      integer(h.offset, 0, h.stride - 1);
      if (h.helperPieces !== undefined)
        checkHelperPlan(
          { stride: h.stride, offset: h.offset, pieces: h.helperPieces },
          h.count,
        );
      for (const field of [h.write, h.read, h.seed]) decode(field, 64);
      if (new Set([h.write, h.read, h.seed]).size !== 3) reject(400);
      db.transaction(() => {
        collect();
        if (find.get(h.id)) reject(409);
        const used = db
          .query<{ pieces: number }, []>(
            "SELECT COALESCE(SUM(count),0) AS pieces FROM holds",
          )
          .get()!;
        if ((used.pieces + h.count) * PIECE_BYTES > policy.storageBytes)
          reject(507);
        db.run("INSERT INTO holds VALUES(?,?,?,?,?,?,?,?,?,?,?,0)", [
          h.id,
          h.slot,
          h.count,
          h.hours,
          h.layout,
          h.write,
          h.read,
          h.seed,
          h.stride,
          h.offset,
          Date.now() + 86400000,
        ]);
        if (h.helperPieces !== undefined)
          db.run("INSERT INTO helper_plans(id,budget) VALUES(?,?)", [
            h.id,
            h.helperPieces,
          ]);
      }).immediate();
      return new Response(null, { status: 201 });
    }
    if (!id) reject(404);
    decode(id, 16);
    const h = find.get(id);
    if (!h || h.expires <= Date.now()) return reject(404);
    const cap = await commit(bearer(req)),
      writer = equal(cap, h.writer),
      helper = equal(cap, h.helper),
      reader = equal(cap, h.reader);
    if (
      action === "transfer" &&
      path.length === 2 &&
      req.method === "DELETE" &&
      writer
    ) {
      db.run("DELETE FROM holds WHERE id=?", [id]);
      return new Response(null, { status: 204 });
    }
    if (
      action === "index" &&
      path.length === 2 &&
      req.method === "GET" &&
      h.sealed &&
      (reader || helper)
    ) {
      return new Response(
        db
          .query<{ json: string }, [string]>(
            "SELECT json FROM manifests WHERE id=?",
          )
          .get(id)!.json,
        { headers: { "content-type": "application/json" } },
      );
    }
    if (action === "helpers" && path.length === 2 && h.sealed) {
      if (req.method === "DELETE") {
        db.run("DELETE FROM helper_pieces WHERE id=? AND commitment=?", [
          id,
          cap,
        ]);
        return new Response(null, { status: 204 });
      }
      if (req.method !== "PUT" || !helper || h.helperPieces === null)
        return reject(403);
      const { pieces, commitment } = JSON.parse(
        (await body(req, 512)).toString(),
      );
      decode(commitment, 64);
      integer(pieces, 0, h.count);
      const limit = helperSlotLimit(
        { stride: h.stride, offset: h.offset, pieces: h.helperPieces },
        h.slot,
      );
      const list = db.query<{ n: number }, [string, string]>(
        "SELECT n FROM helper_pieces WHERE id=? AND commitment=? ORDER BY n",
      );
      // The write lock covers quota, selection and assignment across every tab and worker.
      const assigned = db
        .transaction(() => {
          if (h.expires <= Date.now()) reject(404);
          const held = list.all(id, commitment);
          const occupied = db
            .query<{ n: number }, [string]>(
              "SELECT COUNT(*) AS n FROM helper_pieces WHERE id=?",
            )
            .get(id)!.n;
          const more = Math.min(pieces - held.length, limit - occupied);
          if (more <= 0) return held;
          db.run(
            `INSERT INTO helper_pieces(id,n,commitment)
          SELECT p.id,p.n,? FROM pieces p WHERE p.id=? AND p.n % ?=? AND p.n % 2=?
            AND NOT EXISTS (SELECT 1 FROM helper_pieces a WHERE a.id=p.id AND a.n=p.n)
          ORDER BY random() LIMIT ?`,
            [commitment, id, h.stride, h.offset, h.slot, more],
          );
          return list.all(id, commitment);
        })
        .immediate();
      return Response.json(assigned.map(({ n }) => n));
    }
    if (
      action === "commit" &&
      path.length === 2 &&
      req.method === "POST" &&
      writer
    ) {
      const { index, start }: { index: PieceIndex; start: number } = JSON.parse(
        (await body(req, 2 * 1024 * 1024)).toString(),
      );
      if (
        index.id !== id ||
        index.layout !== h.layout ||
        index.hours !== h.hours ||
        index.count !== h.count
      )
        reject(409);
      if (
        (index.helperPlan?.pieces ?? null) !== h.helperPieces ||
        (index.helperPlan &&
          (index.helperPlan.stride !== h.stride ||
            index.helperPlan.offset !== h.offset))
      )
        reject(409);
      const pin = await commit(indexFields(index)),
        previous = db
          .query<{ receipt: string }, [string]>(
            "SELECT receipt FROM manifests WHERE id=?",
          )
          .get(id);
      if (previous) {
        const receipt: Receipt = JSON.parse(previous.receipt);
        if (receipt.pin !== pin || receipt.start !== start) reject(409);
        return Response.json(receipt);
      }
      integer(start, Date.now() - 120000, Date.now() + 120000);
      const { leaves } = await verifyIndex(index, pin);
      const receipt: Receipt = {
        id,
        pin,
        slot: h.slot,
        start,
        expires: start + h.hours * 3600000,
        bytes: h.count * PIECE_BYTES,
        operator,
        signature: "",
      };
      receipt.signature = sign(
        null,
        Buffer.from(JSON.stringify(receiptFields(receipt))),
        key,
      ).toString("base64url");
      db.transaction(() => {
        const inventory = db
          .query<{ n: number; label: Label; digest: string }, [string]>(
            "SELECT n,label,digest FROM pieces WHERE id=? ORDER BY n",
          )
          .all(id);
        if (
          inventory.length !== h.count ||
          inventory.some(
            (p, i) => p.n !== i || p.digest !== pieceDigest(leaves, i, p.label),
          )
        )
          reject(409);
        db.run("INSERT INTO manifests VALUES(?,?,?)", [
          id,
          JSON.stringify(index),
          JSON.stringify(receipt),
        ]);
        db.run("UPDATE holds SET expires=?,sealed=1 WHERE id=?", [
          receipt.expires,
          id,
        ]);
      }).immediate();
      return Response.json(receipt);
    }
    if (
      action !== "piece" ||
      path.length !== 4 ||
      !/^(0|[1-9][0-9]*)$/.test(n) ||
      !/^[01]$/.test(l)
    )
      reject(404);
    const stripe = integer(Number(n), 0, h.count - 1),
      label = Number(l);
    if (placement(decode(h.layout), stripe, h.slot) !== label) reject(404);
    if (req.method === "PUT" && writer && !h.sealed) {
      const data = await body(req, PIECE_BYTES);
      if (data.length !== PIECE_BYTES) reject(400);
      await incoming.take(data.length);
      const hash = encode(
        new Uint8Array(
          await crypto.subtle.digest("SHA-512", new Uint8Array(data)),
        ),
      );
      const current = find.get(id);
      if (!current || current.sealed) reject(409);
      const existing = db
        .query<{ digest: string }, [string, number]>(
          "SELECT digest FROM pieces WHERE id=? AND n=?",
        )
        .get(id, stripe);
      if (existing && existing.digest !== hash) reject(409);
      if (!existing) {
        db.run("INSERT INTO pieces VALUES(?,?,?,?,?)", [
          id,
          stripe,
          label,
          hash,
          data,
        ]);
        totals.storedBytes += data.length;
      }
      return new Response(null, { status: 204 });
    }
    if (req.method === "GET" && h.sealed) {
      const assigned = () =>
        db
          .query<{ n: number }, [string, number, string]>(
            "SELECT n FROM helper_pieces WHERE id=? AND n=? AND commitment=?",
          )
          .get(id, stripe, cap);
      if (!reader && !assigned()) return reject(403);
      await outgoing.take(PIECE_BYTES, req.signal);
      if (h.expires <= Date.now() || (!reader && !assigned()))
        return reject(403);
      const p = db
        .query<{ data: Uint8Array<ArrayBuffer> }, [string, number]>(
          "SELECT data FROM pieces WHERE id=? AND n=?",
        )
        .get(id, stripe);
      if (!p) return reject(404);
      if (!reader) totals.helperReadBytes += p.data.length;
      else totals.pickupReadBytes += p.data.length;
      return new Response(p.data, {
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(PIECE_BYTES),
        },
      });
    }
    return reject(403);
  }
  return {
    operator,
    collect,
    totals,
    async fetch(req: Request, path: string[]) {
      if (active >= policy.slots) reject(429);
      active++;
      try {
        return await handle(req, path);
      } finally {
        active--;
      }
    },
  };
}
