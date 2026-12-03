import type { Pool, PoolClient } from "pg";

/** Only opaque seat and booking digests cross this channel. PostgreSQL owns all readiness and
 * expiry state. A notification merely wakes one HTTP request to check that state. */
export const seatReadyChannel = "p2party_rendezvous_seat_ready";
export const meetWaitSeconds = 5;

export class SeatNotifications {
  private client?: Promise<PoolClient>;
  private readonly pending = new Map<string, () => void>();

  constructor(
    private readonly pool: Pool,
    private readonly limit: number,
  ) {}

  private listen() {
    this.client ??= this.pool.connect().then(
      async (db) => {
        let released = false;
        const lost = () => {
          if (released) return;
          released = true;
          this.client = undefined;
          for (const wake of this.pending.values()) wake();
          db.release(true);
        };
        db.once("error", lost);
        db.once("end", lost);
        db.on("notification", ({ channel, payload }) => {
          if (channel === seatReadyChannel && payload)
            this.pending.get(payload)?.();
        });
        try {
          await db.query("LISTEN " + seatReadyChannel);
          return db;
        } catch (error) {
          lost();
          throw error;
        }
      },
      (error: unknown) => {
        this.client = undefined;
        throw error;
      },
    );
    return this.client;
  }

  async watch(id: string, signal: AbortSignal, waitMs: number) {
    try {
      await this.listen();
    } catch {
      // The booking already exists in PostgreSQL. Ordinary polling can still find the peer.
      signal.throwIfAborted();
      return;
    }
    signal.throwIfAborted();
    if (this.pending.has(id) || this.pending.size >= this.limit) return;
    let wake!: () => void;
    const event = new Promise<void>((resolve) => {
      wake = resolve;
    });
    this.pending.set(id, wake);
    const timer = setTimeout(wake, waitMs);
    signal.addEventListener("abort", wake, { once: true });
    const close = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", wake);
      this.pending.delete(id);
    };
    return { event, close };
  }

  async close() {
    const db = await this.client?.catch(() => undefined);
    // end/error releases the checked-out connection and wakes any readers.
    if (db) await db.end();
  }
}
