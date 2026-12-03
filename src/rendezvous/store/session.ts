import { createHash } from "node:crypto";
import pg from "pg";
import { postgresConnection } from "../../db/ssl";
import schema from "./schema.sql" with { type: "text" };

// A store core caches open windows across requests. Its only database session
// holds the lock for the lifetime of that core, including its background work.
export class StoreSession {
  #live = true;
  #pending: Promise<unknown> = Promise.resolve();
  private constructor(
    private client: pg.Client,
    lost: () => void,
  ) {
    const invalidate = () => {
      if (this.#live) {
        this.#live = false;
        lost();
      }
    };
    client.on("error", invalidate);
    client.on("end", invalidate);
  }
  get live() {
    return this.#live;
  }
  static async acquire(
    url: string,
    origin: string,
    lost: () => void = () => {},
  ) {
    const client = new pg.Client({
      ...postgresConnection(url),
      application_name: "p2party-hosted-store",
    });
    const session = new StoreSession(client, lost);
    try {
      await client.connect();
      const key = createHash("sha512")
        .update("p2party/store-owner/v1\0")
        .update(origin)
        .digest()
        .readBigInt64BE();
      const held = await client.query(
        "SELECT pg_try_advisory_lock($1::bigint) AS owned",
        [String(key)],
      );
      if (!held.rows[0].owned) {
        await session.close();
        return null;
      }
      // fsync and synchronous commits protect a checkpoint the store has already returned.
      if ((await client.query("SHOW fsync")).rows[0].fsync !== "on")
        throw Error("Hosted store requires PostgreSQL fsync");
      await client.query("SET synchronous_commit = 'on'");
      await session.transaction(async (c) => {
        await c.query("SELECT pg_advisory_xact_lock(18373,75299)");
        const existing = await c.query(
          "SELECT to_regnamespace('p2party_store') AS namespace",
        );
        if (!existing.rows[0].namespace)
          await c.query("CREATE SCHEMA p2party_store");
        await c.query(schema);
      });
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }
  run<T>(operation: (client: pg.Client) => Promise<T>): Promise<T> {
    const task = this.#pending.then(async () => {
      if (!this.#live) throw Error("Hosted store ownership ended");
      return operation(this.client);
    });
    this.#pending = task.catch(() => undefined);
    return task;
  }
  transaction<T>(operation: (client: pg.Client) => Promise<T>): Promise<T> {
    return this.run(async (c) => {
      await c.query("BEGIN");
      try {
        const result = await operation(c);
        await c.query("COMMIT");
        return result;
      } catch (error) {
        await c.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    });
  }
  async close() {
    this.#live = false;
    await this.#pending;
    await this.client.end();
  }
}
