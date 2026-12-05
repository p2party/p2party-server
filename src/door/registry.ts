import { createHmac, randomBytes } from "node:crypto";
import { hostname } from "node:os";

import { KnockLimits, type KnockSource } from "./knockLimits";
import {
  DOOR_LIMITS,
  DOOR_PROTOCOL_VERSION,
  type DoorEndReason,
  type DoorServerFrame,
} from "./protocol";
import {
  DOOR_CARRY_MS,
  DOOR_DAY_OVERLAP_MS,
  DOOR_HEARTBEAT_MS,
  type DoorHolder,
  type DoorStore,
} from "./store";
import { untilNextDay, utcDay, type DoorTags } from "./tags";

/**
 * Door mode on one signaling worker (spec sections 2 and 3).
 *
 * The door table, knocks and admissions are PostgreSQL's (store.ts): one
 * authority for every worker and host sharing the database. In this
 * worker's memory are only its own sockets' parts:
 *
 * - holdings: the doors its sockets hold, with the locator (which the
 *   database never sees), the door key and the door's current instance;
 * - its sockets' ends of knocks: frame counters and a timer each;
 * - the knock limits of the sources it serves (knockLimits.ts) and the
 *   per-door limits of the doors it holds.
 *
 * A knock is routed by the door row to the holder's worker, which accepts it
 * only if its holder still holds that very instance; the two workers then
 * relay the session's frames to each other (DoorWorkerMessage), over the
 * sibling link on one host or the database across hosts (service.ts).
 *
 * The turn of the UTC day (security review of 5 December, finding 1): in the
 * last DOOR_CARRY_MS of each day this worker registers the next day's tag of
 * every door it holds, in one batch, under the door's own instance (carry).
 * At midnight the holding moves to that row (roll) with its knocks and
 * admissions intact, a knock computed with either day's tag reaches the same
 * holder, and nobody else can open the door: its next-day tag was never free.
 */

/** A protocol-8 socket, as the registry sees it. */
export interface DoorSocket {
  /** Its session: the login's challenge id, unique per socket. */
  readonly id: string;
  /** Where it connects from, for the knock limits. */
  readonly source: KnockSource;
  /** Send it one frame. */
  deliver(frame: DoorServerFrame): void;
  /**
   * The socket holds a door, or takes part in a knock, under the opaque
   * `tag`: the socket table protects it accordingly (socketTable.ts).
   */
  joined?(tag: string): void;
  left?(tag: string): void;
}

/** A knock's two ends: the arrival's and the holder's. */
type Side = "a" | "h";

/**
 * What the workers holding a knock's two ends tell each other:
 *
 *   ["K", knockId, tagHex, instance]     a knock for the holder's door
 *   ["N", knockId, outcome, retryAfter]  the holder's worker turned it away
 *   ["F", knockId, seq, data, side]      a frame from that side
 *   ["X", knockId, reason, side]         that side ended the knock
 *   ["R", instance, doorKey]             that door instance was taken over,
 *                                        now under `doorKey`
 *
 * Upper case, so they never meet protocol 7's sibling messages.
 *
 * None carries a locator.
 */
export type DoorWorkerMessage =
  | ["K", string, string, string]
  | ["N", string, "absent" | "busy", number]
  | ["F", string, number, string, Side]
  | ["X", string, DoorEndReason, Side]
  | ["R", string, string];

export const DOOR_SIBLING_TAGS: ReadonlySet<string> = new Set([
  "K",
  "N",
  "F",
  "X",
  "R",
]);

/** How a message reaches another worker (service.ts). */
export interface DoorRouter {
  send(worker: string, message: DoorWorkerMessage): void;
}

export type DoorOpenOutcome =
  | { kind: "opened" }
  | { kind: "held"; doorKey: string }
  | { kind: "refused"; reason: "limit" }
  /** The socket closed before its registration: nothing was registered. */
  | { kind: "closed" };

interface Holding {
  instance: string;
  locator: string;
  key: string;
  day: number;
  tag: Buffer;
  /** The next day's tag, registered under this instance before midnight. */
  next?: { day: number; tag: Buffer };
  /** The tag of the day before, for knocks that read it just before midnight. */
  previous?: Buffer;
  socket: DoorSocket;
  tableTag: string;
  knocks: Set<Knock>;
  windowStart: number;
  windowCount: number;
}

interface Knock {
  id: string;
  side: Side;
  socket: DoorSocket;
  /** The worker of the other end; this one when both ends are here. */
  remote: string;
  instance: string;
  tableTag: string;
  holding?: Holding;
  frames: number;
  bytes: number;
  /** Frames this end received from the other: the holder ran its side. */
  peerFrames: number;
  /** On the arrival's end: its aggregate's share of the door (knock()). */
  share?: string;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * How one end of a knock ended, for the arrival's charge (settleArrival):
 * the reason, and whether the ending is the arrival's to answer for.
 */
type Ending = DoorEndReason | "undelivered";

/** Drawn once per process and never stored or logged. */
const PROCESS_KEY = randomBytes(64);
/** The socket table's opaque name for a door. */
const tableTag = (locator: string): string =>
  "door:" +
  createHmac("sha512", PROCESS_KEY)
    .update(`p2party/door/table/v1\0${locator}`)
    .digest("hex")
    .slice(0, 32);

export class DoorRegistry {
  private readonly holdings = new Map<string, Holding>();
  private readonly held = new Map<DoorSocket, Set<Holding>>();
  private readonly opening = new Map<DoorSocket, number>();
  private readonly knocks = new Map<string, Knock>();
  private readonly taking = new Map<DoorSocket, Set<Knock>>();
  /** Open knocks per (aggregate, door tag), on the arrivals' worker. */
  private readonly shares = new Map<string, number>();
  private readonly closed = new WeakSet<DoorSocket>();
  private readonly local: [string, DoorWorkerMessage][] = [];
  private draining = false;
  private router?: DoorRouter;
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  readonly limits = new KnockLimits();
  readonly host = hostname();

  constructor(
    readonly self: string,
    private readonly store: DoorStore,
    private readonly tags: DoorTags,
    private readonly now: () => number = Date.now,
  ) {}

  /** Reach other workers through `router` (service.ts). */
  attach(router: DoorRouter): void {
    this.router = router;
  }

  /**
   * Renew this worker's doors every DOOR_HEARTBEAT_MS, register the next
   * day's tags in the last DOOR_CARRY_MS of a day, register doors again
   * whose row is gone, and sweep what expired.
   */
  start(): void {
    this.timer ??= setInterval(() => {
      void this.tick();
    }, DOOR_HEARTBEAT_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** The sizes of this worker's maps; for the test hook and the tests. */
  counts() {
    return {
      holdings: this.holdings.size,
      knocks: this.knocks.size,
      sockets: new Set([...this.held.keys(), ...this.taking.keys()]).size,
      shares: this.shares.size,
    };
  }

  // ---------------------------------------------------------------- routing

  private route(worker: string, message: DoorWorkerMessage): void {
    if (worker !== this.self) {
      this.router?.send(worker, message);
      return;
    }
    // Both ends here: handled after the current step, in order.
    this.local.push([worker, message]);
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.local.length) {
        const [from, next] = this.local.shift()!;
        this.receive(from, next);
      }
    } finally {
      this.draining = false;
    }
  }

  // ---------------------------------------------------------------- doors

  /**
   * `doorOpen` from `socket`, its proof already verified: the database
   * decides (store.register); a socket holds at most
   * DOOR_LIMITS.doorsPerSocket doors.
   *
   * The proof shows that the socket holds the door key now; the server
   * cannot know whether the room still counts it as a member (a removed
   * member keeps the key until the room rotates it). What it can hold to: a
   * socket that closed before its registration is written registers nothing
   * and displaces nobody, and a holder that is displaced is always told
   * `doorReplaced`, whatever becomes of the socket that displaced it, so
   * that a holder that passed nothing on can tell a takeover it did not
   * start.
   */
  async open(
    socket: DoorSocket,
    locator: string,
    key: string,
    replace: boolean,
  ): Promise<DoorOpenOutcome> {
    if (this.closed.has(socket)) return { kind: "closed" };
    const day = utcDay(this.now());
    const own = this.held.get(socket);
    for (const holding of own ?? []) {
      this.roll(holding, day);
      if (
        holding.locator === locator &&
        holding.key === key &&
        holding.day === day
      )
        return { kind: "opened" };
    }
    if (
      (own?.size ?? 0) + (this.opening.get(socket) ?? 0) >=
      DOOR_LIMITS.doorsPerSocket
    )
      return { kind: "refused", reason: "limit" };
    this.opening.set(socket, (this.opening.get(socket) ?? 0) + 1);
    try {
      const tag = this.tags.tag(locator, day);
      const outcome = await this.store.register(
        tag,
        day,
        key,
        this.holderOf(socket),
        replace,
      );
      if (outcome.kind === "held")
        return { kind: "held", doorKey: outcome.key };
      if (outcome.replaced)
        this.route(outcome.replaced.worker, [
          "R",
          outcome.replaced.instance,
          key,
        ]);
      if (this.closed.has(socket)) {
        await this.store.startGrace(outcome.instance);
        return { kind: "opened" };
      }
      let holding = this.holdings.get(outcome.instance);
      if (!holding) {
        holding = {
          instance: outcome.instance,
          locator,
          key,
          day,
          tag,
          socket,
          tableTag: tableTag(locator),
          knocks: new Set(),
          windowStart: this.now(),
          windowCount: 0,
        };
        this.hold(holding);
      }
      // Opened in the last minutes of the day: its next-day tag at once,
      // not at the next heartbeat, which may come after midnight.
      if (untilNextDay(this.now()) <= DOOR_CARRY_MS)
        await this.carry([holding], day + 1);
      return { kind: "opened" };
    } finally {
      const left = (this.opening.get(socket) ?? 1) - 1;
      if (left > 0) this.opening.set(socket, left);
      else this.opening.delete(socket);
    }
  }

  private holderOf(socket: DoorSocket): DoorHolder {
    return { worker: this.self, host: this.host, socket: socket.id };
  }

  /** The tags, in hex, that a knock for `holding` may name. */
  private tagsOf(holding: Holding): Set<string> {
    const tags = new Set([holding.tag.toString("hex")]);
    if (holding.next) tags.add(holding.next.tag.toString("hex"));
    if (holding.previous) tags.add(holding.previous.toString("hex"));
    return tags;
  }

  /**
   * The day turned and this holding carried its tag into it: the next-day
   * row, registered under the same instance, is now the door's row. Its
   * knocks and admissions stay, bound to the same instance.
   */
  private roll(holding: Holding, day: number): void {
    if (holding.day >= day || holding.next?.day !== day) return;
    holding.previous = holding.tag;
    holding.tag = holding.next.tag;
    holding.day = day;
    holding.next = undefined;
  }

  private hold(holding: Holding): void {
    this.holdings.set(holding.instance, holding);
    let own = this.held.get(holding.socket);
    if (!own) this.held.set(holding.socket, (own = new Set()));
    own.add(holding);
    holding.socket.joined?.(holding.tableTag);
  }

  /**
   * The door was taken from `holding`, now under `doorKey`: it is forgotten
   * here and its holder told which key took it, so that the SDK can tell a
   * handoff under the room's key from a squat under any other.
   */
  private replaced(holding: Holding, doorKey: string): void {
    this.release(holding);
    holding.socket.deliver({
      type: "doorReplaced",
      protocolVersion: DOOR_PROTOCOL_VERSION,
      locator: holding.locator,
      doorKey,
    });
  }

  /** Forget a holding here: its knocks end with `gone`. */
  private release(holding: Holding): void {
    if (this.holdings.get(holding.instance) === holding)
      this.holdings.delete(holding.instance);
    const own = this.held.get(holding.socket);
    if (own?.delete(holding) && own.size === 0)
      this.held.delete(holding.socket);
    holding.socket.left?.(holding.tableTag);
    for (const knock of [...holding.knocks]) this.abort(knock, "gone", true);
  }

  /** `doorClose`: the door is forgotten at once, key and all. */
  async close(socket: DoorSocket, locator: string): Promise<void> {
    for (const holding of [...(this.held.get(socket) ?? [])])
      if (holding.locator === locator) {
        this.release(holding);
        await this.store.close(holding.instance);
      }
  }

  /**
   * Whether `socket` may draw on door relay grants, and as what (spec
   * section 2.3): `holder` while it holds a live door, `arrival` while a
   * live door's holder accepted it in a knock still open or the door
   * admitted it, as long as that door keeps the same instance
   * (store.relayRole); undefined otherwise.
   */
  relayRole(socket: DoorSocket): Promise<"holder" | "arrival" | undefined> {
    return this.store.relayRole(socket.id);
  }

  /**
   * One heartbeat: roll holdings into a new day, renew their rows, register
   * again what was lost, carry the next day's tags in the last
   * DOOR_CARRY_MS of the day, sweep.
   */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const day = utcDay(this.now());
      for (const holding of this.holdings.values()) this.roll(holding, day);
      const all = [...this.holdings.values()];
      const missing = await this.store.heartbeat(
        all.map((h) => h.instance),
        day,
      );
      const lost = all.filter((h) => h.day !== day || missing.has(h.instance));
      if (lost.length) await this.reassert(lost, day);
      if (untilNextDay(this.now()) <= DOOR_CARRY_MS)
        await this.carry([...this.holdings.values()], day + 1);
      await this.store.sweep(utcDay(this.now() - DOOR_DAY_OVERLAP_MS));
    } catch {
      // The next tick tries again; a stale row turns into a grace meanwhile.
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Register the tags of day `day` (tomorrow) of `holdings` under their own
   * instances, in one batch: from then on another key's `doorOpen` for that
   * tag gets `doorHeld`, and at midnight the door simply rolls over (roll).
   * A tag that has a row already is settled one by one: this door's own row
   * (its takeover moved it here) is kept; one held by anybody else is left
   * alone, and at midnight the holder is told `doorReplaced` (reassert).
   */
  private async carry(holdings: Holding[], day: number): Promise<void> {
    const due = holdings.filter(
      (h) =>
        this.holdings.get(h.instance) === h &&
        h.day === day - 1 &&
        h.next?.day !== day,
    );
    if (due.length === 0) return;
    const entries = due.map((holding) => ({
      holding,
      tag: this.tags.tag(holding.locator, day),
    }));
    const registered = await this.store.registerMany(
      entries.map(({ holding, tag }) => ({
        tag,
        instance: holding.instance,
        socket: holding.socket.id,
        key: holding.key,
      })),
      day,
      this.self,
      this.host,
    );
    for (const { holding, tag } of entries) {
      if (this.holdings.get(holding.instance) !== holding) continue;
      if (!registered.has(tag.toString("hex"))) {
        const outcome = await this.store.register(
          tag,
          day,
          holding.key,
          this.holderOf(holding.socket),
          false,
          holding.instance,
        );
        if (
          outcome.kind !== "opened" ||
          outcome.instance !== holding.instance ||
          this.holdings.get(holding.instance) !== holding
        )
          continue;
      }
      holding.next = { day, tag };
    }
    // A socket that closed meanwhile: its rows, the new one too, keep only
    // their grace.
    for (const { holding } of entries)
      if (this.closed.has(holding.socket))
        await this.store.startGrace(holding.instance);
  }

  /**
   * Register holdings again on day `day`: their row is gone (a crash of the
   * database emptied the table, a sweep took it after a stall) or the day
   * turned with nothing carried. Free tags are registered in one batch under
   * each holding's own instance, so a crash of the database that empties
   * every door is repaired in one statement, not one round trip per door. A
   * tag registered by another holder meanwhile wins, and this holder is told
   * `doorReplaced`.
   */
  private async reassert(lost: Holding[], day: number): Promise<void> {
    const entries = lost
      .filter((h) => this.holdings.get(h.instance) === h)
      .map((holding) => ({
        holding,
        tag: this.tags.tag(holding.locator, day),
      }));
    if (entries.length === 0) return;
    const registered = await this.store.registerMany(
      entries
        .filter(({ holding }) => !this.closed.has(holding.socket))
        .map(({ holding, tag }) => ({
          tag,
          instance: holding.instance,
          socket: holding.socket.id,
          key: holding.key,
        })),
      day,
      this.self,
      this.host,
    );
    for (const { holding, tag } of entries) {
      if (this.holdings.get(holding.instance) !== holding) continue;
      if (this.closed.has(holding.socket)) {
        this.release(holding);
        continue;
      }
      if (registered.has(tag.toString("hex"))) {
        this.moveTo(holding, day, tag);
        continue;
      }
      const outcome = await this.store.register(
        tag,
        day,
        holding.key,
        this.holderOf(holding.socket),
        false,
        holding.instance,
      );
      if (this.holdings.get(holding.instance) !== holding) continue;
      if (outcome.kind === "held") {
        this.replaced(holding, outcome.key);
        continue;
      }
      if (this.closed.has(holding.socket)) {
        this.release(holding);
        await this.store.startGrace(outcome.instance);
        continue;
      }
      if (outcome.instance !== holding.instance) {
        // This socket's row under another instance: knocks bound to this
        // one end, and its rows go.
        const previous = holding.instance;
        for (const knock of [...holding.knocks])
          this.abort(knock, "gone", true);
        this.holdings.delete(previous);
        holding.instance = outcome.instance;
        holding.next = undefined;
        this.holdings.set(holding.instance, holding);
        await this.store.close(previous);
      }
      this.moveTo(holding, day, tag);
    }
  }

  /** The holding's row of day `day` is `tag`. */
  private moveTo(holding: Holding, day: number, tag: Buffer): void {
    if (holding.day !== day) holding.previous = holding.tag;
    holding.day = day;
    holding.tag = tag;
    if (holding.next && holding.next.day !== day + 1) holding.next = undefined;
  }

  // ---------------------------------------------------------------- knocks

  /**
   * `doorKnock` from `socket`: counted against its source (knockLimits.ts),
   * recorded against the door's current instance and routed to its holder's
   * worker. No door, or one in its grace: `doorAbsent`.
   */
  async knock(
    socket: DoorSocket,
    knockId: string,
    locator: string,
  ): Promise<void> {
    if (this.knocks.has(`a:${knockId}`)) {
      this.tell(socket, knockId, "busy", 1);
      return;
    }
    const admission = this.limits.admit(socket.source);
    if (!admission.admitted) {
      this.tell(socket, knockId, "busy", admission.retryAfterSeconds);
      return;
    }
    const tag = this.tags.tag(locator, utcDay(this.now()));
    // One network's share of one door's open knocks. The proxy places each
    // /24 or /48 on one worker, so this worker sees all of its knocks.
    const share = `${socket.source.aggregate}\0${tag.toString("hex")}`;
    if (
      (this.shares.get(share) ?? 0) >= DOOR_LIMITS.openKnocksPerDoorPerAggregate
    ) {
      this.tell(socket, knockId, "busy", DOOR_LIMITS.shareRetrySeconds);
      return;
    }
    this.shares.set(share, (this.shares.get(share) ?? 0) + 1);
    let started = false;
    try {
      const door = await this.store.route(tag);
      if (!door) {
        this.tell(socket, knockId, "absent", DOOR_LIMITS.absentRetrySeconds);
        return;
      }
      if (
        !(await this.store.insertKnock(
          knockId,
          tag,
          door.instance,
          this.self,
          socket.id,
        ))
      ) {
        this.tell(socket, knockId, "busy", 1);
        return;
      }
      if (this.closed.has(socket) || this.knocks.has(`a:${knockId}`)) {
        // Closed while the row was written: no holder saw it, so it is not
        // charged; the row goes.
        await this.settleArrival(socket, knockId, "undelivered", false);
        return;
      }
      this.startKnock({
        id: knockId,
        side: "a",
        socket,
        remote: door.worker,
        instance: door.instance,
        tableTag: tableTag(locator),
        share,
      });
      started = true;
      this.route(door.worker, [
        "K",
        knockId,
        tag.toString("hex"),
        door.instance,
      ]);
    } finally {
      if (!started) this.unshare(share);
    }
  }

  private unshare(share: string): void {
    const left = (this.shares.get(share) ?? 1) - 1;
    if (left > 0) this.shares.set(share, left);
    else this.shares.delete(share);
  }

  private tell(
    socket: DoorSocket,
    knockId: string,
    outcome: "absent" | "busy",
    retryAfterSeconds: number,
  ): void {
    socket.deliver({
      type: outcome === "absent" ? "doorAbsent" : "doorBusy",
      protocolVersion: DOOR_PROTOCOL_VERSION,
      knockId,
      retryAfterSeconds,
    });
  }

  private startKnock(
    parts: Omit<
      Knock,
      "frames" | "bytes" | "peerFrames" | "timer" | "share"
    > & {
      share?: string;
    },
  ): Knock {
    const knock: Knock = {
      ...parts,
      frames: 0,
      bytes: 0,
      peerFrames: 0,
      timer: setTimeout(() => {
        // Timed out: the arrival answers for it only if the holder ran its
        // side of the handshake; a holder that never sent a frame stalled.
        if (this.knocks.get(`${knock.side}:${knock.id}`) === knock)
          this.abort(knock, "gone", true, knock.peerFrames > 0);
      }, DOOR_LIMITS.knockMs),
    };
    knock.timer.unref();
    this.knocks.set(`${knock.side}:${knock.id}`, knock);
    knock.holding?.knocks.add(knock);
    let own = this.taking.get(knock.socket);
    if (!own) this.taking.set(knock.socket, (own = new Set()));
    own.add(knock);
    knock.socket.joined?.(knock.tableTag);
    return knock;
  }

  /**
   * Forget this worker's end of a knock; the arrival's end settles it, with
   * `charge` saying whether the ending is the arrival's to answer for.
   */
  private finish(
    knock: Knock,
    ending: Ending,
    charge: boolean,
  ): Promise<void> | undefined {
    const key = `${knock.side}:${knock.id}`;
    if (this.knocks.get(key) !== knock) return undefined;
    this.knocks.delete(key);
    clearTimeout(knock.timer);
    knock.holding?.knocks.delete(knock);
    const own = this.taking.get(knock.socket);
    if (own?.delete(knock) && own.size === 0) this.taking.delete(knock.socket);
    knock.socket.left?.(knock.tableTag);
    if (knock.share !== undefined) this.unshare(knock.share);
    if (knock.side !== "a") return undefined;
    return this.settleArrival(knock.socket, knock.id, ending, charge).catch(
      () => {
        // The sweep removes the row; a `done` then counts as nothing.
      },
    );
  }

  /**
   * The arrival's end of a knock is over: its row goes. The knock is charged
   * as a refused guess against the arrival's source (security review of 5
   * December, finding 12) only when it reached a holder, ended without the
   * holder's acceptance, and ended on the arrival's account (`charge`):
   *
   * - charged: the holder refused the PIN; the arrival ended the knock with
   *   any reason, `done` included, or closed its socket, or broke the frame
   *   order or bounds; the knock timed out after the holder sent a frame;
   * - not charged: the knock never reached a holder (`undelivered`); the
   *   holder ended it as `busy` or `gone`, closed its socket, closed, handed
   *   over or lost its door (its knocks end with `gone`), or never sent a
   *   frame before the time ran out; the holder's worker was lost.
   *
   * A charge lands at once, before the next knock of the same source can be
   * admitted; a knock the holder had accepted is forgiven once its row is
   * read. An accepted knock that ends with `done` admits the arrival to that
   * door instance (store.admit).
   */
  private async settleArrival(
    socket: DoorSocket,
    knockId: string,
    ending: Ending,
    charge: boolean,
  ): Promise<void> {
    if (!this.firstSettlement(socket, knockId)) return;
    const done = ending === "done";
    const charged =
      charge && !done ? this.limits.refused(socket.source) : undefined;
    const knock = await this.store.finishKnock(knockId);
    if (knock?.accepted) {
      if (charged !== undefined) this.limits.forgive(socket.source, charged);
      if (done) await this.store.admit(socket.id, knock.tag, knock.instance);
      return;
    }
    if (done && charge) this.limits.refused(socket.source);
  }

  /** Settle each knock of each socket once. */
  private readonly settled = new WeakMap<DoorSocket, Set<string>>();
  private firstSettlement(socket: DoorSocket, knockId: string): boolean {
    let done = this.settled.get(socket);
    if (!done) this.settled.set(socket, (done = new Set()));
    if (done.has(knockId)) return false;
    done.add(knockId);
    if (done.size > 256) done.delete(done.values().next().value!);
    return true;
  }

  /**
   * End a knock here on the server's account; the other end is told.
   * `charge`: whether, on the arrival's end, the arrival answers for it.
   */
  private abort(
    knock: Knock,
    reason: DoorEndReason,
    tellLocal: boolean,
    charge = false,
  ): void {
    if (this.knocks.get(`${knock.side}:${knock.id}`) !== knock) return;
    if (tellLocal)
      knock.socket.deliver({
        type: "doorEnd",
        protocolVersion: DOOR_PROTOCOL_VERSION,
        knockId: knock.id,
        reason,
      });
    this.finish(knock, reason, knock.side === "a" && charge);
    this.route(knock.remote, ["X", knock.id, reason, knock.side]);
  }

  /** The end of `knockId` that `socket` holds, if any. */
  private endOf(socket: DoorSocket, knockId: string): Knock | undefined {
    for (const side of ["a", "h"] as const) {
      const knock = this.knocks.get(`${side}:${knockId}`);
      if (knock?.socket === socket) return knock;
    }
    return undefined;
  }

  /**
   * `doorAccept` from the holder of a knock: the PIN handshake succeeded.
   * Recorded only while the knock is bound to the door's current instance
   * (store.accept).
   */
  async accept(socket: DoorSocket, knockId: string): Promise<void> {
    const knock = this.knocks.get(`h:${knockId}`);
    if (knock?.socket !== socket) return;
    await this.store.accept(knockId, knock.instance);
  }

  /**
   * `doorFrame` from `socket`: forwarded to the other end. Each end sends
   * `seq` 0, 1, 2… in order, at most DOOR_LIMITS.framesPerDirection frames
   * and bytesPerDirection bytes; a frame outside that ends the knock.
   */
  frame(
    socket: DoorSocket,
    knockId: string,
    seq: number,
    data: string,
    bytes: number,
  ): void {
    const knock = this.endOf(socket, knockId);
    if (!knock) return;
    if (
      seq !== knock.frames ||
      knock.frames >= DOOR_LIMITS.framesPerDirection ||
      bytes > DOOR_LIMITS.frameBytes ||
      knock.bytes + bytes > DOOR_LIMITS.bytesPerDirection
    ) {
      this.abort(knock, "gone", true, true);
      return;
    }
    knock.frames++;
    knock.bytes += bytes;
    this.route(knock.remote, ["F", knockId, seq, data, knock.side]);
  }

  /**
   * `doorEnd` from `socket`: the other end is told and the knock is
   * forgotten. The holder's own `done` accepts the knock first.
   */
  async end(
    socket: DoorSocket,
    knockId: string,
    reason: DoorEndReason,
  ): Promise<void> {
    const knock = this.endOf(socket, knockId);
    if (!knock) return;
    if (knock.side === "h" && reason === "done")
      await this.store.accept(knockId, knock.instance);
    if (this.knocks.get(`${knock.side}:${knock.id}`) !== knock) return;
    // The arrival's own ending is its to answer for, whatever the reason.
    const settled = this.finish(knock, reason, true);
    this.route(knock.remote, ["X", knockId, reason, knock.side]);
    // The arrival's next frame waits until this knock is counted.
    await settled;
  }

  // ---------------------------------------------------------------- sockets

  /**
   * A protocol-8 socket closed: its knocks end with `gone` for the other
   * end, its doors keep their keys for DOOR_LIMITS.graceMs, and its
   * admissions go.
   */
  socketClosed(socket: DoorSocket): void {
    this.closed.add(socket);
    // An arrival that walks away answers for its knocks.
    for (const knock of [...(this.taking.get(socket) ?? [])])
      this.abort(knock, "gone", false, true);
    for (const holding of [...(this.held.get(socket) ?? [])]) {
      this.release(holding);
      void this.store.startGrace(holding.instance).catch(() => {
        // Not renewed any more: the sweep turns it into a grace.
      });
    }
    void this.store.forgetSocket(socket.id).catch(() => {
      // The sweep removes it with its door or at its expiry.
    });
  }

  // ---------------------------------------------------------------- workers

  /** A message from the worker `from` (service.ts, or this one). */
  receive(from: string, message: DoorWorkerMessage): void {
    switch (message[0]) {
      case "K": {
        const [, knockId, tagHex, instance] = message;
        const holding = this.holdings.get(instance);
        // The door changed hands, closed or moved since the knock read its
        // row: the knock was meant for another instance and is turned away.
        if (!holding || !this.tagsOf(holding).has(tagHex)) {
          this.route(from, ["N", knockId, "absent", 1]);
          return;
        }
        if (this.knocks.has(`h:${knockId}`)) {
          this.route(from, ["N", knockId, "busy", 1]);
          return;
        }
        const wait = this.chargeDoor(holding);
        if (wait > 0) {
          this.route(from, ["N", knockId, "busy", wait]);
          return;
        }
        this.startKnock({
          id: knockId,
          side: "h",
          socket: holding.socket,
          remote: from,
          instance,
          tableTag: holding.tableTag,
          holding,
        });
        holding.socket.deliver({
          type: "doorKnocked",
          protocolVersion: DOOR_PROTOCOL_VERSION,
          knockId,
          locator: holding.locator,
        });
        return;
      }
      case "N": {
        const [, knockId, outcome, retryAfterSeconds] = message;
        const knock = this.knocks.get(`a:${knockId}`);
        if (knock?.remote !== from) return;
        this.tell(knock.socket, knockId, outcome, retryAfterSeconds);
        this.finish(knock, "undelivered", false);
        return;
      }
      case "F": {
        const [, knockId, seq, data, side] = message;
        const knock = this.knocks.get(`${side === "a" ? "h" : "a"}:${knockId}`);
        if (knock?.remote !== from) return;
        knock.peerFrames++;
        knock.socket.deliver({
          type: "doorFrame",
          protocolVersion: DOOR_PROTOCOL_VERSION,
          knockId,
          seq,
          data,
        });
        return;
      }
      case "X": {
        const [, knockId, reason, side] = message;
        const knock = this.knocks.get(`${side === "a" ? "h" : "a"}:${knockId}`);
        if (knock?.remote !== from) return;
        knock.socket.deliver({
          type: "doorEnd",
          protocolVersion: DOOR_PROTOCOL_VERSION,
          knockId,
          reason,
        });
        // On the arrival's end: the holder's side ended it. Only a refused
        // PIN is the arrival's to answer for; busy, gone (the holder's own
        // failures, its socket closing, its door closing, moving or being
        // taken over, its time running out) and done are not.
        this.finish(knock, reason, side === "h" && reason === "refused");
        return;
      }
      case "R": {
        const holding = this.holdings.get(message[1]);
        if (holding) this.replaced(holding, message[2]);
        return;
      }
    }
  }

  /**
   * The sibling `from` is gone: every knock with an end there ends with
   * `gone`. Its doors' rows stop being renewed and turn into graces
   * (store.sweep); their holders open them again elsewhere.
   */
  siblingLost(from: string): void {
    for (const knock of [...this.knocks.values()])
      if (knock.remote === from) {
        knock.socket.deliver({
          type: "doorEnd",
          protocolVersion: DOOR_PROTOCOL_VERSION,
          knockId: knock.id,
          reason: "gone",
        });
        this.finish(knock, "gone", false);
      }
  }

  /**
   * Count a knock against its door: 0 when admitted, otherwise the seconds
   * to wait (DOOR_LIMITS.openKnocksPerDoor, knocksPerDoorPerMinute). Kept by
   * the holder's worker, which every knock for the door reaches.
   */
  private chargeDoor(holding: Holding): number {
    const now = this.now();
    if (now - holding.windowStart >= 60_000) {
      holding.windowStart = now;
      holding.windowCount = 0;
    }
    if (holding.knocks.size >= DOOR_LIMITS.openKnocksPerDoor) return 5;
    if (holding.windowCount >= DOOR_LIMITS.knocksPerDoorPerMinute)
      return Math.max(
        1,
        Math.ceil((holding.windowStart + 60_000 - now) / 1000),
      );
    holding.windowCount++;
    return 0;
  }
}

/**
 * Door relay grants a socket may draw on (security review of 5 December,
 * findings 4 and 12): each eligible socket has its own small budget, so one
 * person with the words and PIN cannot use up what the room's holder and
 * other arrivals need. A holder's socket gets RELAY_LIMITS' four an hour, an
 * accepted arrival's socket two for its admission (900 s).
 */
export const DOOR_RELAY_GRANTS = Object.freeze({ holder: 4, arrival: 2 });

/**
 * The relay-grant principal of a door session's socket in `role`. Its
 * account is a random value drawn when the socket logged in and kept only in
 * that worker's memory (handleDoorMessage.ts), so the grant rows, which are
 * in a logged table, hold SHA-512 of a random value: nothing derived from a
 * door, a locator or a tag, and nothing the database maps to one.
 */
export const doorRelayPrincipal = (
  role: "holder" | "arrival",
  grantAccount: string,
): { kind: "account"; id: string; grantsPerHour: number } => ({
  kind: "account",
  id: `door-${role}:${grantAccount}`,
  grantsPerHour: DOOR_RELAY_GRANTS[role],
});
