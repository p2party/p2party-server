import { Database } from "bun:sqlite";
import { createHash, createPublicKey, verify } from "node:crypto";
import {
  decodeCapturedDescriptor,
  decodeWindow,
  decodeWitness,
} from "../../../vendor/p2party-store/store.mjs";
import {
  fingerprint,
  identityCore,
  insertChain,
  type StoreIdentity,
  type StoreProfile,
} from "./identity";
import type { StoreSession } from "./session";

// The source is a stopped store's complete SQLite database, including its WAL.
// Read one consistent snapshot. PostgreSQL commits all source rows and the
// import digest together, so a failed copy can be retried without truncation.
const tables = [
  { name: "meta", dest: "import_meta", cols: ["key", "value"], order: "key" },
  {
    name: "window",
    dest: "window",
    cols: ["window", "finalized", "state"],
    order: '"window"',
  },
  {
    name: "open_slot",
    dest: "open_slot",
    cols: ["window", "slot", "hash", "object"],
    order: '"window",slot',
  },
  {
    name: "witness_window",
    dest: "witness_window",
    cols: ["window", "records"],
    order: '"window"',
  },
  {
    name: "witness",
    dest: "witness",
    cols: ["window", "record"],
    order: "rowid",
  },
  {
    name: "witness_quota",
    dest: "witness_quota",
    cols: ["window", "quota_key", "records"],
    order: '"window",quota_key',
  },
  {
    name: "chunk_response",
    dest: "chunk_response",
    cols: ["window", "size_class", "chunk_index", "body"],
    order: '"window",size_class,chunk_index',
  },
  {
    name: "checkpoint_response",
    dest: "checkpoint_response",
    cols: ["window", "descriptor_hash", "body"],
    order: '"window"',
  },
] as const;
export async function importPrototypeStore(
  session: StoreSession,
  profile: StoreProfile,
  id: StoreIdentity,
  source: string,
  expectedDescriptor: Uint8Array,
  nowMs = () => BigInt(Date.now()),
) {
  const sqlite = new Database(source, { readonly: true, safeIntegers: true });
  try {
    sqlite.exec("BEGIN");
    const version = Number(
      sqlite.query<{ user_version: bigint }, []>("PRAGMA user_version").get()
        ?.user_version,
    );
    if (version < 0 || version > 3)
      throw Error("Unsupported prototype store schema");
    if (
      sqlite.query<{ quick_check: string }, []>("PRAGMA quick_check").get()
        ?.quick_check !== "ok"
    )
      throw Error("Prototype database failed its integrity check");
    const meta = sqlite.query<{ value: string }, [string]>(
      "SELECT value FROM meta WHERE key=?",
    );
    const startText = meta.get("chainStartIngressWindow")?.value;
    const legacyProfile = meta.get("deliveryProfileHash")?.value;
    if (
      !startText ||
      !/^(0|[1-9][0-9]*)$/.test(startText) ||
      !legacyProfile ||
      !/^[0-9a-f]{64}$/.test(legacyProfile)
    )
      throw Error("Missing source chain anchor or delivery profile");
    const start = BigInt(startText);
    const key = (await identityCore(session, profile, id, start, nowMs))
      .publicKey;
    // The operator captured this document on the stopped local v1 listener.
    // Its route contains the original signed descriptor digest. We can check
    // the signature over that recorded value without recomputing a retired hash.
    let descriptorHash: Buffer;
    try {
      const { descriptor, routes } =
        decodeCapturedDescriptor(expectedDescriptor);
      const route = routes[0];
      if (
        routes.length !== 1 ||
        !route ||
        !key.equals(descriptor.storeIdentityEd25519Key) ||
        Buffer.from(route.opaqueLocator).toString() !== id.origin ||
        descriptor.checkpointChainStarts.length !== 1 ||
        descriptor.checkpointChainStarts[0]?.chainStartIngressWindow !==
          start ||
        Buffer.from(
          descriptor.checkpointChainStarts[0].deliveryProfileHash,
        ).toString("hex") !== legacyProfile
      )
        throw Error();
      descriptorHash = Buffer.from(route.descriptorHash);
      if (
        !verify(
          null,
          Buffer.concat([
            Buffer.from("p2party/store-descriptor-signature/v1"),
            descriptorHash,
          ]),
          createPublicKey({
            key: { kty: "OKP", crv: "Ed25519", x: key.toString("base64url") },
            format: "jwk",
          }),
          descriptor.descriptorSignature,
        )
      )
        throw Error();
    } catch {
      throw Error(
        "Source identity or chain differs from the captured descriptor",
      );
    }
    const existingTables = new Set(
      sqlite
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_schema WHERE type='table'",
        )
        .all()
        .map((row) => row.name),
    );
    return await session.transaction(async (c) => {
      const existing = (
        await c.query(
          "SELECT id,source_digest,seed_fingerprint,descriptor_hash,protocol_epoch FROM p2party_store.chain WHERE origin=$1 AND generation=$2",
          [id.origin, id.generation],
        )
      ).rows[0];
      if (
        existing &&
        (!existing.source_digest ||
          !existing.seed_fingerprint.equals(fingerprint(id.seed)) ||
          (existing.protocol_epoch === 1 &&
            !existing.descriptor_hash.equals(descriptorHash)))
      )
        throw Error("Target already has a different chain");
      const chain =
        existing?.id ??
        (await insertChain(c, id, start, legacyProfile, descriptorHash, 1));
      const hash = createHash("sha512").update("p2party/store-import/v1\0");
      const addField = (bytes: Uint8Array | string) => {
        const body = typeof bytes === "string" ? Buffer.from(bytes) : bytes;
        const size = Buffer.alloc(8);
        size.writeBigUInt64BE(BigInt(body.length));
        hash.update(size).update(body);
      };
      addField(id.origin);
      addField(id.generation);
      addField(descriptorHash);
      addField(String(version));
      let rows = 0;
      for (const table of tables) {
        addField(table.name);
        if (!existingTables.has(table.name)) {
          if (
            version === 0 &&
            table.name === "witness_window" &&
            existingTables.has("witness") &&
            !existing
          ) {
            for (const row of sqlite
              .query<{ window: bigint; count: bigint }, []>(
                'SELECT \"window\", COUNT(*) AS count FROM witness GROUP BY \"window\"',
              )
              .iterate())
              await c.query(
                "INSERT INTO p2party_store.witness_window(chain,win,records) VALUES($1,$2,$3)",
                [chain, row.window, row.count],
              );
          }
          if (version === 3 || table.name === "window" || table.name === "meta")
            throw Error("Missing source store table");
          continue;
        }
        const fields = table.cols.map((col) => '"' + col + '"').join(",");
        const statement = sqlite.query<
          Record<string, Uint8Array | string | bigint>,
          []
        >(`SELECT ${fields} FROM "${table.name}" ORDER BY ${table.order}`);
        const dest = table.cols
          .map((col) => (col === "window" ? "win" : col))
          .join(",");
        const placeholders = table.cols.map((_, i) => "$" + (i + 2)).join(",");
        for (const row of statement.iterate()) {
          const vals = table.cols.map((col) => row[col]);
          hash.update("R");
          for (const value of vals)
            addField(typeof value === "bigint" ? String(value) : value);
          if (table.name === "window") {
            const state = decodeWindow(row.state as Uint8Array);
            if (
              (row.finalized !== 0n && row.finalized !== 1n) ||
              state.window !== row.window ||
              (state.finalized !== null) !== (row.finalized === 1n) ||
              (state.finalized &&
                (!Buffer.from(state.finalized.checkpoint.descriptorHash).equals(
                  descriptorHash,
                ) ||
                  state.finalized.checkpoint.chainStartIngressWindow !== start))
            )
              throw Error("Source window contradicts its chain");
          }
          if (
            table.name === "witness" &&
            decodeWitness(row.record as Uint8Array).ingressWindow !== row.window
          )
            throw Error("Source witness names another window");
          if (
            table.name === "checkpoint_response" &&
            !descriptorHash.equals(row.descriptor_hash as Uint8Array)
          )
            throw Error("Source checkpoint response names another descriptor");
          if (table.name === "window")
            vals[1] = row.finalized === 1n ? "true" : "false";
          if (!existing)
            await c.query(
              `INSERT INTO p2party_store.${table.dest}(chain,${dest}) VALUES($1,${placeholders})`,
              [chain, ...vals],
            );
          rows++;
        }
        hash.update("E");
      }
      const digest = hash.digest();
      if (existing) {
        if (!existing.source_digest.equals(digest))
          throw Error("This source differs from the completed import");
      } else
        await c.query(
          "UPDATE p2party_store.chain SET source_digest=$2 WHERE id=$1",
          [chain, digest],
        );
      return {
        chain,
        rows,
        alreadyImported: Boolean(existing),
        digest: digest.toString("hex"),
      };
    });
  } finally {
    sqlite.close();
  }
}
