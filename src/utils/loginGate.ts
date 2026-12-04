import { requestPoolConnections } from "../db/poolSize";

const integer = (name: string, fallback: number, max: number): number => {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > max)
    throw new Error(`${name} must be an integer between 1 and ${String(max)}`);
  return Number(raw);
};

/** The close reason of a login turned away by the gate (code 1013). */
export const LOGIN_BUSY_REASON = "Signaling server busy; retry";

/**
 * Admission control for logins: how many may verify and commit at once in
 * this process, and how many may wait for a turn.
 *
 * A login costs a signature verification and a database transaction on the
 * request pool. Without a bound, a reconnect storm queued thousands of
 * transactions behind the pool's connections: they timed out after seconds
 * (Prisma P2028), their sockets closed bare, and the clients came straight
 * back, so the storm sustained itself while the pool starved everything else
 * (2026-12-04 scalability report, E2 and E3). Here at most `inFlight` logins
 * run at once, in arrival order; up to `queued` more wait, each for at most
 * `waitMs`. A login past both is closed at once with 1013, the contract's
 * "overloaded": the SDK backs off on its reconnect ladder (1, 2, 4, 8, 15,
 * 30 s, with up to a quarter of positive jitter), which resets only after a
 * login succeeds, so a storm spreads itself out instead of collapsing.
 */
export class LoginGate {
  private running = 0;
  private readonly waiting: {
    admit: (admitted: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
  }[] = [];
  /** Logins turned away since the process started. */
  refused = 0;

  constructor(
    readonly inFlight: number,
    readonly queued: number,
    readonly waitMs: number,
  ) {}

  /** A turn, or false when there is none to give or the wait ran out. */
  acquire(): Promise<boolean> {
    if (this.running < this.inFlight && this.waiting.length === 0) {
      this.running++;
      return Promise.resolve(true);
    }
    if (this.waiting.length >= this.queued) {
      this.refused++;
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      const entry = {
        admit: resolve,
        timer: setTimeout(() => {
          const index = this.waiting.indexOf(entry);
          if (index >= 0) this.waiting.splice(index, 1);
          this.refused++;
          resolve(false);
        }, this.waitMs),
      };
      this.waiting.push(entry);
    });
  }

  /** Give a turn back: the next waiting login takes it. */
  release(): void {
    const next = this.waiting.shift();
    if (next) {
      clearTimeout(next.timer);
      next.admit(true);
      return;
    }
    this.running--;
  }

  get active(): number {
    return this.running;
  }

  get pending(): number {
    return this.waiting.length;
  }
}

/**
 * MAX_LOGINS_IN_FLIGHT defaults to four logins per pooled connection: a
 * login holds a connection only for its transaction, so four keep the pool
 * busy while bounding what waits for it. MAX_QUEUED_LOGINS defaults to 4,096,
 * each waiting at most 3 s (well inside AUTHENTICATION_TIMEOUT_MS): a worker
 * commits 2,000 to 3,000 logins a second, so a full queue drains within the
 * wait, and turning away a login that would have been served within it only
 * makes the client come back. The socket table's share for sockets that have
 * not become current (MAX_UNAUTHENTICATED_SHARE_PERCENT) bounds the queue
 * further: 200 a worker at MAX_CONNECTIONS 2,000.
 */
export const loginGate = new LoginGate(
  integer("MAX_LOGINS_IN_FLIGHT", 4 * requestPoolConnections(), 100_000),
  integer("MAX_QUEUED_LOGINS", 4096, 1_000_000),
  3_000,
);
