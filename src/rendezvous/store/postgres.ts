import type pg from "pg";
import {
  decodeWindow,
  encodeWindow,
  decodeWitness,
  encodeWitness,
  type Persistence,
  type StoreWindow,
  type Witness,
  type WitnessBounds,
  type Responses,
} from "../../../vendor/p2party-store/store.mjs";
import type { StoreSession } from "./session";

export class PostgresStore implements Persistence {
  constructor(
    private session: StoreSession,
    readonly chain: string,
    private epochStart = 0n,
  ) {}
  private query(sql: string, params: unknown[] = []) {
    return this.session.run((c) => c.query(sql, [this.chain, ...params]));
  }
  private transaction<T>(
    fn: (
      q: (sql: string, params?: unknown[]) => Promise<pg.QueryResult>,
    ) => Promise<T>,
  ) {
    return this.session.transaction((c) =>
      fn((sql, params = []) => c.query(sql, [this.chain, ...params])),
    );
  }
  async loadWindow(win: bigint) {
    if (win < this.epochStart) return null;
    return this.transaction(async (q) => {
      const row = (
        await q(
          "SELECT finalized,state FROM p2party_store.window WHERE chain=$1 AND win=$2",
          [win],
        )
      ).rows[0];
      if (!row) return null;
      const state = decodeWindow(row.state);
      if (state.window !== win || (state.finalized !== null) !== row.finalized)
        throw Error("Inconsistent persisted window");
      if (!state.finalized) {
        const slots = await q(
          "SELECT slot,hash,object FROM p2party_store.open_slot WHERE chain=$1 AND win=$2",
          [win],
        );
        for (const slot of slots.rows) {
          if (state.slots.has(slot.slot)) throw Error("Duplicate open slot");
          state.slots.set(slot.slot, {
            objectHash: slot.hash,
            object: slot.object,
          });
        }
      }
      return state;
    });
  }
  async saveWindow(state: StoreWindow, addedSlot?: string) {
    if (state.window < this.epochStart)
      throw Error("Window predates store epoch");
    await this.transaction(async (q) => {
      if (addedSlot !== undefined) {
        const slot = state.slots.get(addedSlot);
        if (state.finalized || !slot) throw Error("Expected a new open slot");
        const stored = await q(
          "INSERT INTO p2party_store.open_slot(chain,win,slot,hash,object) SELECT chain,win,$3,$4,$5 FROM p2party_store.window WHERE chain=$1 AND win=$2 AND NOT finalized",
          [state.window, addedSlot, slot.objectHash, slot.object],
        );
        if (stored.rowCount) return;
      }
      const stateBytes = encodeWindow(state);
      const saved = await q(
        `INSERT INTO p2party_store.window AS prior(chain,win,finalized,state) VALUES($1,$2,$3,$4) ON CONFLICT(chain,win) DO UPDATE SET finalized=excluded.finalized,state=excluded.state WHERE NOT prior.finalized AND $5`,
        [state.window, !!state.finalized, stateBytes, addedSlot === undefined],
      );
      if (!saved.rowCount)
        throw Error("Cannot overwrite an immutable store window");
      await q("DELETE FROM p2party_store.open_slot WHERE chain=$1 AND win=$2", [
        state.window,
      ]);
    });
  }
  async lastFinalizedWindow() {
    const latest = (
      await this.query(
        "SELECT MAX(win) AS latest FROM p2party_store.window WHERE chain=$1 AND finalized AND win >= $2",
        [this.epochStart],
      )
    ).rows[0].latest;
    return latest === null ? null : BigInt(latest);
  }
  async saveFinalizedResponses(r: Responses) {
    if (r.window < this.epochStart) throw Error("Window predates store epoch");
    await this.transaction(async (q) => {
      const parent = (
        await q(
          "SELECT 1 FROM p2party_store.window WHERE chain=$1 AND win=$2 AND finalized",
          [r.window],
        )
      ).rowCount;
      if (!parent)
        throw Error("Finalized response requires a committed window");
      for (const chunk of r.chunks)
        await q(
          "INSERT INTO p2party_store.chunk_response(chain,win,size_class,chunk_index,body) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
          [r.window, chunk.sizeClass, chunk.chunkIndex, chunk.body],
        );
      await q(
        "INSERT INTO p2party_store.checkpoint_response(chain,win,descriptor_hash,body) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
        [r.window, r.descriptorHash, r.checkpoint],
      );
    });
  }
  async loadChunkResponse(
    win: bigint,
    sizeClass: number,
    index: bigint,
  ): Promise<Uint8Array | null> {
    if (win < this.epochStart) return null;
    return (
      (
        await this.query(
          "SELECT body FROM p2party_store.chunk_response WHERE chain=$1 AND win=$2 AND size_class=$3 AND chunk_index=$4",
          [win, sizeClass, index],
        )
      ).rows[0]?.body ?? null
    );
  }
  async loadCheckpointResponse(
    win: bigint,
    hash: Uint8Array,
  ): Promise<Uint8Array | null> {
    if (win < this.epochStart) return null;
    return (
      (
        await this.query(
          "SELECT body FROM p2party_store.checkpoint_response WHERE chain=$1 AND win=$2 AND descriptor_hash=$3",
          [win, hash],
        )
      ).rows[0]?.body ?? null
    );
  }
  async deleteWindowsBefore(win: bigint, limit: number) {
    return this.deleteOlder("window", win, limit);
  }
  async deleteWitnessRecordsBefore(win: bigint, limit: number) {
    return this.deleteOlder("witness_window", win, limit);
  }
  private async deleteOlder(
    table: "window" | "witness_window",
    win: bigint,
    limit: number,
  ) {
    return (
      (
        await this.query(
          `DELETE FROM p2party_store.${table} WHERE chain=$1 AND win IN(SELECT win FROM p2party_store.${table} WHERE chain=$1 AND win<$2 ORDER BY win LIMIT $3)`,
          [win, Math.max(0, limit)],
        )
      ).rowCount ?? 0
    );
  }
  async loadWitnessRecords(win: bigint) {
    if (win < this.epochStart) return [];
    return (
      await this.query(
        "SELECT record FROM p2party_store.witness WHERE chain=$1 AND win=$2 ORDER BY arrival",
        [win],
      )
    ).rows.map((r) => decodeWitness(r.record));
  }
  async addWitnessRecord(record: Witness, bounds: WitnessBounds) {
    if (record.ingressWindow < this.epochStart)
      throw Error("Witness predates store epoch");
    const win = record.ingressWindow,
      bytes = encodeWitness(record),
      key = bounds.quotaKey32;
    if (key !== null && key.length !== 32)
      throw Error("Invalid witness quota key");
    return this.transaction(async (q) => {
      if (
        (
          await q(
            "SELECT 1 FROM p2party_store.witness WHERE chain=$1 AND win=$2 AND record=$3",
            [win, bytes],
          )
        ).rowCount
      )
        return "present" as const;
      const count =
        (
          await q(
            "SELECT records FROM p2party_store.witness_window WHERE chain=$1 AND win=$2",
            [win],
          )
        ).rows[0]?.records ?? 0;
      if (count >= bounds.maxRecordsPerWindow) return "window-full" as const;
      if (key !== null) {
        const charged =
          (
            await q(
              "SELECT records FROM p2party_store.witness_quota WHERE chain=$1 AND win=$2 AND quota_key=$3",
              [win, key],
            )
          ).rows[0]?.records ?? 0;
        if (charged >= bounds.maxRecordsPerQuotaKey)
          return "quota-full" as const;
      }
      await q(
        "INSERT INTO p2party_store.witness_window AS w(chain,win,records) VALUES($1,$2,1) ON CONFLICT(chain,win) DO UPDATE SET records=w.records+1",
        [win],
      );
      await q(
        "INSERT INTO p2party_store.witness(chain,win,record) VALUES($1,$2,$3)",
        [win, bytes],
      );
      if (key !== null)
        await q(
          "INSERT INTO p2party_store.witness_quota AS w(chain,win,quota_key,records) VALUES($1,$2,$3,1) ON CONFLICT(chain,win,quota_key) DO UPDATE SET records=w.records+1",
          [win, key],
        );
      return "added" as const;
    });
  }
}
