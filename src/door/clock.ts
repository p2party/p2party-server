import type { DoorStore } from "./store";

/** How often a worker reads PostgreSQL's clock again. */
export const DOOR_CLOCK_SYNC_MS = 60_000;

/**
 * The door's clock: this process's clock moved onto PostgreSQL's (security
 * review of 6 December, L1). The UTC day of every door tag, and the moment
 * the next day's tags are carried (registry.ts), follow it, so every worker
 * and host sharing the door table turns the day together whatever its own
 * clock says: a worker whose clock runs minutes ahead no longer computes
 * tomorrow's tags while the others knock with today's. The offset is taken
 * at the midpoint of a round trip, so it is right to within half of one.
 */
export class DoorClock {
  private offset = 0;

  constructor(
    private readonly store: Pick<DoorStore, "databaseTime">,
    private readonly local: () => number = Date.now,
  ) {}

  /** Milliseconds since the epoch, as PostgreSQL counts them. */
  readonly now = (): number => this.local() + this.offset;

  /** Read PostgreSQL's clock again. */
  async sync(): Promise<void> {
    const sent = this.local();
    const database = await this.store.databaseTime();
    const received = this.local();
    this.offset = database - (sent + received) / 2;
  }
}
