import { freePort } from "./db/signalingWorker";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { freshDatabase, throwawayServerUrl } from "./db/throwawayPostgres";
import { StoreSession } from "../src/rendezvous/store/session";
import {
  openCore,
  storeGeneration,
  storeProfile,
} from "../src/rendezvous/store/identity";
import { PostgresStore } from "../src/rendezvous/store/postgres";
import { importPrototypeStore } from "../src/rendezvous/store/importSqlite";
import { openHostedStores } from "../src/rendezvous/store/hosted";
import { encodeWitness } from "../vendor/p2party-store/store.mjs";
const origin = "https://store-one.test",
  descriptorPath = "/.well-known/p2party-store/prototype-v2";
const req = (path: string) => new Request(origin + path);
const bytes = async (response: Response) => {
  expect(response.status).toBe(200);
  return Buffer.from(await response.arrayBuffer());
};
async function until<T>(probe: () => Promise<T | undefined>) {
  for (let i = 0; i < 120; i++) {
    const value = await probe();
    if (value !== undefined) return value;
    await Bun.sleep(50);
  }
  throw Error("Local store deadline");
}
const local = test.skipIf(!throwawayServerUrl);
local(
  "the fenced signer retains immutable windows, ordered witnesses and bounds across owner loss",
  async () => {
    const db = await freshDatabase([]),
      profile = await storeProfile();
    let lost = false,
      session = await StoreSession.acquire(db.url, origin, () => {
        lost = true;
      });
    const first = session!,
      id = {
        origin,
        generation: storeGeneration(new Date()),
        seed: randomBytes(32),
      };
    let clock = BigInt(Date.now());
    const now = () => clock;
    try {
      const core = await openCore(first, profile, id, now),
        descriptor = await bytes(await core.fetch(req(descriptorPath)));
      expect(await StoreSession.acquire(db.url, origin)).toBeNull();
      const chain = (
        await db.client.query("SELECT id FROM p2party_store.chain")
      ).rows[0].id;
      const store = new PostgresStore(first, chain),
        win = clock / 500n;
      const record = {
        version: 1 as const,
        witnessedStoreId: randomBytes(32),
        deliveryProfileHash: randomBytes(32),
        ingressWindow: win,
        checkpointHash: randomBytes(32),
      };
      const bounds = {
        maxRecordsPerWindow: 4,
        maxRecordsPerQuotaKey: 1,
        quotaKey32: randomBytes(32),
      };
      expect(
        await Promise.all([
          store.addWitnessRecord(record, bounds),
          store.addWitnessRecord(record, bounds),
        ]),
      ).toEqual(["added", "present"]);
      const second = { ...record, checkpointHash: randomBytes(32) };
      expect(await store.addWitnessRecord(second, bounds)).toBe("quota-full");
      expect(
        await store.addWitnessRecord(second, { ...bounds, quotaKey32: null }),
      ).toBe("added");
      expect(
        (await store.loadWitnessRecords(win)).map((v) =>
          Buffer.from(v.checkpointHash),
        ),
      ).toEqual([record.checkpointHash, second.checkpointHash]);
      clock += 2000n;
      await core.finalize();
      const prefix = "/p2party/prototype-v2/",
        tail = profile.profileHash + "/" + win;
      const checkpoint = await bytes(
          await core.fetch(req(prefix + "checkpoint/" + tail)),
        ),
        chunk = await bytes(
          await core.fetch(req(prefix + "chunk/" + tail + "/0/0")),
        );
      const pid = (
        await first.run((c) => c.query("SELECT pg_backend_pid() AS pid"))
      ).rows[0].pid;
      await db.client.query("SELECT pg_terminate_backend($1)", [pid]);
      await until(async () => (lost ? true : undefined));
      await expect(
        store.saveWindow({
          window: win,
          allocations: new Map(),
          slots: new Map(),
          finalized: null,
        }),
      ).rejects.toThrow();
      session = await StoreSession.acquire(db.url, origin);
      const resumed = await openCore(session!, profile, id, now);
      expect(await bytes(await resumed.fetch(req(descriptorPath)))).toEqual(
        descriptor,
      );
      expect(
        await bytes(await resumed.fetch(req(prefix + "checkpoint/" + tail))),
      ).toEqual(checkpoint);
      expect(
        await bytes(
          await resumed.fetch(req(prefix + "chunk/" + tail + "/0/0")),
        ),
      ).toEqual(chunk);
      // A crashed signer can have committed its window before it cached its response rows.
      await db.client.query(
        "DELETE FROM p2party_store.checkpoint_response WHERE chain=$1 AND win=$2",
        [chain, win],
      );
      await db.client.query(
        "DELETE FROM p2party_store.chunk_response WHERE chain=$1 AND win=$2",
        [chain, win],
      );
      expect(
        await bytes(await resumed.fetch(req(prefix + "checkpoint/" + tail))),
      ).toEqual(checkpoint);
      expect(
        await bytes(
          await resumed.fetch(req(prefix + "chunk/" + tail + "/0/0")),
        ),
      ).toEqual(chunk);
      const renewed = new PostgresStore(session!, chain);
      await expect(
        renewed.saveWindow({
          window: win,
          allocations: new Map(),
          slots: new Map(),
          finalized: null,
        }),
      ).rejects.toThrow("immutable");
      expect(await renewed.deleteWitnessRecordsBefore(win + 1n, 1)).toBe(1);
      expect(await renewed.deleteWindowsBefore(win + 1n, 1)).toBe(1);
      expect(
        await renewed.loadCheckpointResponse(win, resumed.descriptorHash),
      ).toBeNull();
    } finally {
      await first.close();
      if (session !== first) await session?.close();
      await db.drop();
    }
  },
  30000,
);
local(
  "two hosted workers elect one signer per origin and recover both origins after the owner shuts down",
  async () => {
    const db = await freshDatabase([]),
      root = mkdtempSync(join(tmpdir(), "p2party-test-hosted-"));
    const env = {
      DATABASE_URL: db.url,
      RENDEZVOUS_STORE_STATE_DIRS: [join(root, "1"), join(root, "2")].join(","),
    };
    const origins = [origin, "https://store-two.test"],
      upstreams = [freePort(), freePort()].map((n) => "http://127.0.0.1:" + n);
    let owner: Awaited<ReturnType<typeof openHostedStores>> | undefined,
      standby: typeof owner;
    try {
      owner = await openHostedStores(env, origins, upstreams);
      standby = await openHostedStores(env, origins, upstreams);
      const original = await Promise.all(
        upstreams.map(async (u) => bytes(await fetch(u + descriptorPath))),
      );
      expect(original[0].equals(original[1])).toBe(false);
      await owner.close();
      owner = undefined;
      // Each origin elects its own owner. Either one can come back first.
      await Promise.all(
        upstreams.map((url) =>
          until(async () => {
            try {
              const response = await fetch(url + descriptorPath);
              await response.body?.cancel();
              return response.ok ? true : undefined;
            } catch {
              return undefined;
            }
          }),
        ),
      );
      for (let i = 0; i < 2; i++)
        expect(await bytes(await fetch(upstreams[i] + descriptorPath))).toEqual(
          original[i],
        );
    } finally {
      await standby?.close();
      await owner?.close();
      await db.drop();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);
const legacyEntry = process.env.P2PARTY_TEST_PROTOTYPE_ENTRY;
test.skipIf(!throwawayServerUrl || !legacyEntry)(
  "imports a signed fixture produced by the pinned historical SQLite server, retries unchanged and refuses mismatches atomically",
  async () => {
    const db = await freshDatabase([]),
      root = mkdtempSync(join(tmpdir(), "p2party-test-prototype-")),
      profile = await storeProfile();
    const source = join(root, "store.sqlite"),
      seedFile = join(root, "store.key"),
      port = freePort(),
      loop = "http://127.0.0.1:" + port,
      start = BigInt(Math.floor(Date.now() / 500)) - 5n;
    const old = Bun.spawn(["bun", "--no-env-file", legacyEntry!], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        P2PARTY_STORE_PROTOTYPE: "1",
        P2PARTY_STORE_OPEN_ALLOCATION: "1",
        P2PARTY_STORE_DB: source,
        P2PARTY_STORE_KEY_FILE: seedFile,
        P2PARTY_STORE_WINDOW_MS: "500",
        P2PARTY_STORE_DELIVERY_PROFILE: "experimental-compact-v1",
        P2PARTY_STORE_PUBLIC_ORIGIN: origin,
        P2PARTY_STORE_PORT: String(port),
        P2PARTY_STORE_CHAIN_START: String(start),
      },
      stdout: "ignore",
      stderr: "ignore",
    });
    let session: StoreSession | null = null;
    try {
      const descriptor = await until(async () => {
        if (old.exitCode !== null) throw Error("Historical server failed");
        try {
          return await bytes(
            await fetch(loop + "/.well-known/p2party-store/prototype-v1"),
          );
        } catch {
          return undefined;
        }
      });
      const originalProfile =
        "5adec4e8a966ebbd319de0978daf2f511b6ec844a6e19ec53711516ef6e36d70";
      const checkpointPath =
        "/p2party/prototype-v1/checkpoint/" + originalProfile + "/" + start;
      const chunkPath =
        "/p2party/prototype-v1/chunk/" + originalProfile + "/" + start + "/0/0";
      const cached = await until(async () => {
        const db = new Database(source, { readonly: true });
        try {
          if (!db.query("SELECT 1 FROM checkpoint_response LIMIT 1").get())
            return;
        } finally {
          db.close();
        }
        return await bytes(await fetch(loop + checkpointPath));
      });
      const chunk = await bytes(await fetch(loop + chunkPath));
      old.kill("SIGTERM");
      await old.exited;
      // Include a valid open snapshot and binary slot, plus two arrival-ordered witnesses and a quota count.
      const sourceDb = new Database(source, { readwrite: true });
      const latest = sourceDb
        .query<{ win: number }, []>("SELECT max(window) AS win FROM window")
        .get()!;
      const win = BigInt(latest.win) + 1n,
        witness = () => ({
          version: 1 as const,
          witnessedStoreId: randomBytes(32),
          deliveryProfileHash: randomBytes(32),
          ingressWindow: win,
          checkpointHash: randomBytes(32),
        });
      const records = [witness(), witness()],
        key = randomBytes(32),
        hash = randomBytes(32),
        body = randomBytes(117);
      const signed = Buffer.from(
        JSON.parse(
          Buffer.from(
            sourceDb
              .query<{ state: Uint8Array }, []>(
                'SELECT state FROM "window" WHERE finalized=1 ORDER BY "window" DESC LIMIT 1',
              )
              .get()!.state as Uint8Array,
          ).toString(),
        ).finalized.checkpoint,
        "hex",
      );
      sourceDb.query('INSERT INTO "window" VALUES(?,0,?)').run(
        win,
        Buffer.from(
          JSON.stringify({
            version: 1,
            window: String(win),
            allocations: [],
            slots: [],
            finalized: null,
          }),
        ),
      );
      sourceDb
        .query("INSERT INTO open_slot VALUES(?,?,?,?)")
        .run(win, "0:0:0", hash, body);
      sourceDb.query("INSERT INTO witness_window VALUES(?,2)").run(win);
      sourceDb.query("INSERT INTO witness_quota VALUES(?,?,1)").run(win, key);
      for (const r of records)
        sourceDb
          .query("INSERT INTO witness VALUES(?,?)")
          .run(win, encodeWitness(r));
      sourceDb.close();
      const id = {
        origin,
        generation: storeGeneration(new Date()),
        seed: readFileSync(seedFile),
      };
      session = await StoreSession.acquire(db.url, origin);
      const run = (captured: Buffer) =>
        importPrototypeStore(session!, profile, id, source, captured);
      await expect(run(Buffer.from("different descriptor"))).rejects.toThrow(
        "captured descriptor",
      );
      expect(
        (await db.client.query("SELECT count(*) FROM p2party_store.chain"))
          .rows[0].count,
      ).toBe("0");
      const imported = await run(descriptor);
      expect(imported.alreadyImported).toBe(false);
      const resumed = await openCore(session!, profile, id);
      expect(await bytes(await resumed.fetch(req(descriptorPath)))).not.toEqual(
        descriptor,
      );
      const prefix = "/p2party/prototype-v2/";
      expect(
        await bytes(
          await resumed.fetch(req(prefix + "previous-epoch-checkpoint")),
        ),
      ).toEqual(signed);
      const bridge = await bytes(
        await resumed.fetch(req(prefix + "epoch-transition")),
      );
      expect(await resumed.verifyTransition(bridge, signed)).toBe(true);
      expect((await resumed.fetch(req(checkpointPath))).ok).toBe(false);
      expect((await resumed.fetch(req(chunkPath))).ok).toBe(false);
      // The import copied opaque v1 rows exactly. The new signer cannot serve them.
      const stored = await db.client.query(
        "SELECT body FROM p2party_store.checkpoint_response WHERE win=$1",
        [start],
      );
      expect(stored.rows[0].body).toEqual(cached);
      expect(
        (
          await db.client.query(
            "SELECT body FROM p2party_store.chunk_response WHERE win=$1 AND size_class=0 AND chunk_index=0",
            [start],
          )
        ).rows[0].body,
      ).toEqual(chunk);
      const store = new PostgresStore(session!, imported.chain);
      expect((await store.loadWindow(win))!.slots.get("0:0:0")).toEqual({
        objectHash: hash,
        object: body,
      });
      expect(
        (await store.loadWitnessRecords(win)).map((r) =>
          Buffer.from(r.checkpointHash),
        ),
      ).toEqual(records.map((r) => r.checkpointHash));
      expect(
        await store.addWitnessRecord(witness(), {
          quotaKey32: key,
          maxRecordsPerQuotaKey: 1,
          maxRecordsPerWindow: 9,
        }),
      ).toBe("quota-full");
      await resumed.finalize();
      const again = await run(descriptor);
      expect(again.alreadyImported).toBe(true);
      expect(again.digest).toBe(imported.digest);
      const changed = new Database(source, { readwrite: true });
      changed.query("UPDATE open_slot SET object=?").run(randomBytes(117));
      changed.close();
      await expect(run(descriptor)).rejects.toThrow("differs");
      expect((await store.loadWindow(win))!.slots.get("0:0:0")!.object).toEqual(
        body,
      );
    } finally {
      if (old.exitCode === null) {
        old.kill("SIGTERM");
        await old.exited;
      }
      await session?.close();
      await db.drop();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);
