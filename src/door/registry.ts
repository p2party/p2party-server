import { createHmac, randomBytes } from "node:crypto";

import { KnockLimits, type KnockSource } from "./knockLimits";
import {
  DOOR_LIMITS,
  DOOR_PROTOCOL_VERSION,
  type DoorEndReason,
  type DoorServerFrame,
} from "./protocol";

/**
 * Door mode's state, in the memory of one signaling worker and nowhere else
 * (spec section 2.3):
 *
 * - a door: locator → the holder's socket, its door key and when it opened,
 *   while that socket is open;
 * - a grace: locator → door key, for DOOR_LIMITS.graceMs after the holder's
 *   socket closed, then nothing;
 * - a knock: knock id → the two sockets and their counters, until `doorEnd`,
 *   until either socket closes, or for DOOR_LIMITS.knockMs;
 * - the knock limits' per-source counters (knockLimits.ts).
 *
 * There is no member list and nothing is written to PostgreSQL or a log.
 *
 * The workers of one host share their doors over the sibling links
 * (siblings.ts): each announces the doors and graces it holds, and a knock
 * that lands on another worker than the door's goes to the holder's worker,
 * which relays the session's frames back the same way. A door belongs to the
 * worker whose socket holds it; when two workers register one locator at
 * once, both apply the same rule (see `fromSibling`) and one keeps it.
 */

/** A protocol-8 socket, as the registry sees it. */
export interface DoorSocket {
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

/**
 * What the workers of one host tell each other about doors:
 *
 *   ["o", locator, doorKey, since, replace]  the writer holds the door
 *   ["w", locator, doorKey, until]           the writer keeps its grace
 *   ["c", locator]                           the writer holds neither now
 *   ["k", knockId, locator]                  a knock for the writer's door…
 *   ["n", knockId, outcome, retryAfter]      …refused at the holder's worker
 *   ["a", knockId]                           the holder accepted the knock
 *   ["f", knockId, seq, data]                a frame for the other end
 *   ["x", knockId, reason]                   the knock ended at the writer
 */
export type DoorSiblingMessage =
  | ["o", string, string, number, 0 | 1]
  | ["w", string, string, number]
  | ["c", string]
  | ["k", string, string]
  | ["n", string, "absent" | "busy", number]
  | ["a", string]
  | ["f", string, number, string]
  | ["x", string, DoorEndReason];

export const DOOR_SIBLING_TAGS: ReadonlySet<string> = new Set([
  "o",
  "w",
  "c",
  "k",
  "n",
  "a",
  "f",
  "x",
]);

/** This worker's links to its siblings (pubsub.ts gives the real ones). */
export interface DoorLink {
  send(serverId: string, message: DoorSiblingMessage): boolean;
  broadcast(message: DoorSiblingMessage): void;
  linked(serverId: string): boolean;
}

export interface DoorClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realClock: DoorClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return timer;
  },
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

interface Door {
  locator: string;
  tag: string;
  socket: DoorSocket;
  key: string;
  since: number;
  /** Registered with `replace`: it won a swap. */
  replaced: boolean;
  knocks: Set<Knock>;
  windowStart: number;
  windowCount: number;
}

interface Grace {
  key: string;
  until: number;
  timer: unknown;
}

interface RemoteDoor {
  held: boolean;
  key: string;
  since: number;
  until: number;
}

interface Direction {
  frames: number;
  bytes: number;
}

interface Knock {
  id: string;
  locator: string;
  tag: string;
  /** The arrival's socket, when it is on this worker. */
  arrival?: DoorSocket;
  /** The holder's socket, when it is on this worker. */
  holder?: DoorSocket;
  /** The worker of the other end, when one end is elsewhere. */
  remote?: string;
  /** The door, on the holder's worker. */
  door?: Door;
  /**
   * The key of the door the knock reached, when it was sent there: an
   * acceptance and an admission are valid only while the door registered at
   * the locator still has this key.
   */
  doorKey: string;
  fromArrival: Direction;
  fromHolder: Direction;
  timer: unknown;
  /**
   * The holder accepted the arrival (`doorAccept`, or its own `doorEnd
   * {done}`): its PIN handshake succeeded. Known on both ends' workers.
   */
  accepted: boolean;
}

export type DoorOpenOutcome =
  | { kind: "opened" }
  | { kind: "held"; doorKey: string }
  | { kind: "refused"; reason: "limit" };

export type DoorKnockOutcome = "forwarded" | "absent" | "busy";

/** Drawn once per process and never stored or logged. */
const PROCESS_KEY = randomBytes(64);

const keyed = (label: string, locator: string): string =>
  createHmac("sha512", PROCESS_KEY)
    .update(`${label}\0${locator}`)
    .digest("hex");

/**
 * The relay-grant principal of a door session (spec section 2.3):
 * HMAC-SHA-512 of the locator under this process's key, so the grant rows
 * PostgreSQL keeps for 900 s name no locator.
 */
export const doorRelayPrincipal = (locator: string): string =>
  "door:" + keyed("p2party/door/relay-principal/v1", locator);

/** The socket table's opaque name for a door. */
const tableTag = (locator: string): string =>
  "door:" + keyed("p2party/door/table/v1", locator).slice(0, 32);

const older = (
  a: { since: number; server: string },
  b: { since: number; server: string },
): boolean => a.since < b.since || (a.since === b.since && a.server < b.server);

export class DoorRegistry {
  private readonly doors = new Map<string, Door>();
  private readonly grace = new Map<string, Grace>();
  private readonly remote = new Map<string, Map<string, RemoteDoor>>();
  private readonly remoteBy = new Map<string, Set<string>>();
  private readonly knocks = new Map<string, Knock>();
  private readonly held = new Map<DoorSocket, Set<string>>();
  private readonly taking = new Map<DoorSocket, Set<Knock>>();
  /**
   * Doors whose holder accepted this socket as an arrival in a knock that
   * then ended with `done`, by locator, with the door key they were granted
   * under: it may draw on that door's relay grants while the door registered
   * at the locator has that key (relayLocator).
   */
  private readonly admitted = new Map<DoorSocket, Map<string, string>>();
  private link?: DoorLink;
  private self = "";
  readonly limits: KnockLimits;

  constructor(private readonly clock: DoorClock = realClock) {
    this.limits = new KnockLimits(() => this.clock.now());
  }

  /** Join the sibling links; `self` is this worker's SERVER_ID. */
  attach(self: string, link: DoorLink): void {
    this.self = self;
    this.link = link;
  }

  detach(): void {
    this.link = undefined;
  }

  /** What this worker holds, announced first on every new sibling link. */
  announcements(): DoorSiblingMessage[] {
    const out: DoorSiblingMessage[] = [];
    for (const door of this.doors.values())
      out.push(["o", door.locator, door.key, door.since, 0]);
    for (const [locator, grace] of this.grace)
      out.push(["w", locator, grace.key, grace.until]);
    return out;
  }

  /** The sizes of every map; for the test hook and the tests. */
  counts() {
    let remote = 0;
    let remoteGrace = 0;
    for (const entries of this.remote.values())
      for (const entry of entries.values()) {
        remote++;
        if (!entry.held) remoteGrace++;
      }
    return {
      doors: this.doors.size,
      grace: this.grace.size,
      remote,
      remoteGrace,
      knocks: this.knocks.size,
      sockets: new Set([
        ...this.held.keys(),
        ...this.taking.keys(),
        ...this.admitted.keys(),
      ]).size,
    };
  }

  // ---------------------------------------------------------------- doors

  /**
   * `doorOpen` from `socket`, its proof already verified (spec 2.2):
   *
   * - a free locator is registered;
   * - a door held under the same key is swapped with `replace`, and its old
   *   holder told `doorReplaced`; without `replace`, `doorHeld`;
   * - a door held under another key, or in its grace under another key, is
   *   `doorHeld` with the key that holds it;
   * - a door in its grace under the same key opens, with or without
   *   `replace`: there is no live holder to protect;
   * - a socket holds at most DOOR_LIMITS.doorsPerSocket doors.
   */
  open(
    socket: DoorSocket,
    locator: string,
    key: string,
    replace: boolean,
  ): DoorOpenOutcome {
    const local = this.doors.get(locator);
    if (local) {
      if (local.socket === socket && local.key === key)
        return { kind: "opened" };
      if (local.key !== key || !replace)
        return { kind: "held", doorKey: local.key };
      if (!this.hasRoom(socket, locator))
        return { kind: "refused", reason: "limit" };
      this.dropDoor(local, true);
      return this.register(socket, locator, key, true);
    }
    const remote = this.remoteHolder(locator);
    if (remote) {
      if (remote.key !== key || !replace)
        return { kind: "held", doorKey: remote.key };
      if (!this.hasRoom(socket, locator))
        return { kind: "refused", reason: "limit" };
      // The holder's worker drops its door when this announcement arrives.
      return this.register(socket, locator, key, true);
    }
    const grace = this.grace.get(locator) ?? this.remoteGrace(locator);
    if (grace && grace.key !== key) return { kind: "held", doorKey: grace.key };
    if (!this.hasRoom(socket, locator))
      return { kind: "refused", reason: "limit" };
    this.endGrace(locator, false);
    return this.register(socket, locator, key, replace);
  }

  /** `doorClose`: a door this socket holds is forgotten at once, key and all. */
  close(socket: DoorSocket, locator: string): void {
    const door = this.doors.get(locator);
    if (door?.socket === socket) {
      this.dropDoor(door, false);
      this.forgetAdmissions(locator);
    }
  }

  /**
   * The door whose relay grants `socket` may draw on (spec section 2.3), or
   * undefined: a door it holds; else one whose holder accepted it in a knock
   * that is still open, or that ended with `done`, while the door registered
   * at that locator, here or on a sibling, has the key it was accepted
   * under. Asked at every relay request, so a refused, abandoned or pending
   * arrival gets nothing, and neither does one whose door closed or was
   * registered again under another key (a rotation, or a squatter).
   */
  relayLocator(socket: DoorSocket): string | undefined {
    let found: string | undefined;
    for (const knock of this.taking.get(socket) ?? [])
      if (
        knock.arrival === socket &&
        knock.accepted &&
        this.currentKey(knock.locator) === knock.doorKey
      )
        found = knock.locator;
    if (found) return found;
    for (const [locator, key] of this.admitted.get(socket) ?? [])
      if (this.currentKey(locator) === key) found = locator;
    if (found) return found;
    for (const locator of this.held.get(socket) ?? []) return locator;
    return undefined;
  }

  /** The key of the door held at `locator`, here or on a linked sibling. */
  private currentKey(locator: string): string | undefined {
    return this.doors.get(locator)?.key ?? this.remoteHolder(locator)?.key;
  }

  /**
   * Forget the admissions to the door at `locator`: all of them, or with
   * `keep` those granted under any other key than `keep`.
   */
  private forgetAdmissions(locator: string, keep?: string): void {
    for (const [socket, locators] of this.admitted) {
      const key = locators.get(locator);
      if (key === undefined || key === keep) continue;
      locators.delete(locator);
      if (locators.size === 0) this.admitted.delete(socket);
    }
  }

  /** Whether this worker knows of a door or grace for `locator` anywhere. */
  private doorKnown(locator: string): boolean {
    if (this.doors.has(locator) || this.grace.has(locator)) return true;
    for (const [server] of this.remote.get(locator) ?? [])
      if (this.link?.linked(server)) return true;
    return false;
  }

  private hasRoom(socket: DoorSocket, locator: string): boolean {
    const doors = this.held.get(socket);
    return (
      !doors || doors.has(locator) || doors.size < DOOR_LIMITS.doorsPerSocket
    );
  }

  private register(
    socket: DoorSocket,
    locator: string,
    key: string,
    replaced: boolean,
  ): DoorOpenOutcome {
    const now = this.clock.now();
    const door: Door = {
      locator,
      tag: tableTag(locator),
      socket,
      key,
      since: now,
      replaced,
      knocks: new Set(),
      windowStart: now,
      windowCount: 0,
    };
    this.doors.set(locator, door);
    let doors = this.held.get(socket);
    if (!doors) this.held.set(socket, (doors = new Set()));
    doors.add(locator);
    socket.joined?.(door.tag);
    this.forgetAdmissions(locator, key);
    this.link?.broadcast(["o", locator, key, now, replaced ? 1 : 0]);
    return { kind: "opened" };
  }

  /**
   * Forget a door held here: its knocks end, siblings are told, and with
   * `replaced` its holder learns another socket holds it now.
   */
  private dropDoor(door: Door, replaced: boolean): void {
    for (const knock of [...door.knocks]) this.abort(knock, "gone");
    this.unregister(door);
    this.link?.broadcast(["c", door.locator]);
    if (replaced)
      door.socket.deliver({
        type: "doorReplaced",
        protocolVersion: DOOR_PROTOCOL_VERSION,
        locator: door.locator,
      });
  }

  private unregister(door: Door): void {
    if (this.doors.get(door.locator) === door) this.doors.delete(door.locator);
    const doors = this.held.get(door.socket);
    if (doors?.delete(door.locator) && doors.size === 0)
      this.held.delete(door.socket);
    door.socket.left?.(door.tag);
  }

  private startGrace(door: Door): void {
    this.unregister(door);
    const until = this.clock.now() + DOOR_LIMITS.graceMs;
    this.endGrace(door.locator, false);
    const grace: Grace = { key: door.key, until, timer: undefined };
    grace.timer = this.clock.setTimeout(() => {
      if (this.grace.get(door.locator) === grace) {
        this.grace.delete(door.locator);
        this.link?.broadcast(["c", door.locator]);
        if (!this.doorKnown(door.locator)) this.forgetAdmissions(door.locator);
      }
    }, DOOR_LIMITS.graceMs);
    this.grace.set(door.locator, grace);
    this.link?.broadcast(["w", door.locator, door.key, until]);
  }

  /** End this worker's grace for `locator`, if any; tell siblings when `announce`. */
  private endGrace(locator: string, announce: boolean): void {
    const grace = this.grace.get(locator);
    if (!grace) return;
    this.clock.clearTimeout(grace.timer);
    this.grace.delete(locator);
    if (announce) this.link?.broadcast(["c", locator]);
  }

  /** The newest door a linked sibling announced for `locator`. */
  private remoteHolder(
    locator: string,
  ): { server: string; key: string } | undefined {
    let found: { server: string; key: string; since: number } | undefined;
    for (const [server, entry] of this.remote.get(locator) ?? [])
      if (
        entry.held &&
        this.link?.linked(server) &&
        (!found || entry.since > found.since)
      )
        found = { server, key: entry.key, since: entry.since };
    return found;
  }

  /** A grace a linked sibling keeps for `locator`, if one has time left. */
  private remoteGrace(locator: string): { key: string } | undefined {
    const now = this.clock.now();
    for (const [server, entry] of this.remote.get(locator) ?? []) {
      if (entry.held) continue;
      if (entry.until <= now) {
        this.deleteRemote(locator, server);
        continue;
      }
      if (this.link?.linked(server)) return { key: entry.key };
    }
    return undefined;
  }

  private setRemote(locator: string, server: string, entry: RemoteDoor): void {
    let entries = this.remote.get(locator);
    if (!entries) this.remote.set(locator, (entries = new Map()));
    entries.set(server, entry);
    let locators = this.remoteBy.get(server);
    if (!locators) this.remoteBy.set(server, (locators = new Set()));
    locators.add(locator);
  }

  private deleteRemote(locator: string, server: string): void {
    const entries = this.remote.get(locator);
    if (entries?.delete(server) && entries.size === 0)
      this.remote.delete(locator);
    const locators = this.remoteBy.get(server);
    if (locators?.delete(locator) && locators.size === 0)
      this.remoteBy.delete(server);
  }

  // ---------------------------------------------------------------- knocks

  /**
   * `doorKnock` from `socket`: counted against its source (knockLimits.ts),
   * then routed to the door, here or on the sibling that holds it.
   */
  knock(
    socket: DoorSocket,
    knockId: string,
    locator: string,
  ): DoorKnockOutcome {
    if (this.knocks.has(knockId)) {
      this.tellArrival(socket, knockId, "busy", 1);
      return "busy";
    }
    const admission = this.limits.admit(socket.source);
    if (!admission.admitted) {
      this.tellArrival(socket, knockId, "busy", admission.retryAfterSeconds);
      return "busy";
    }
    const door = this.doors.get(locator);
    if (door) {
      const wait = this.chargeDoor(door);
      if (wait > 0) {
        this.tellArrival(socket, knockId, "busy", wait);
        return "busy";
      }
      this.startKnock({
        id: knockId,
        locator,
        arrival: socket,
        door,
        doorKey: door.key,
      });
      return "forwarded";
    }
    const remote = this.remoteHolder(locator);
    if (remote && this.link?.send(remote.server, ["k", knockId, locator])) {
      this.startKnock({
        id: knockId,
        locator,
        arrival: socket,
        remote: remote.server,
        doorKey: remote.key,
      });
      return "forwarded";
    }
    this.tellArrival(socket, knockId, "absent", DOOR_LIMITS.absentRetrySeconds);
    return "absent";
  }

  /**
   * Count a knock against its door: 0 when admitted, otherwise the seconds
   * to wait (DOOR_LIMITS.openKnocksPerDoor, knocksPerDoorPerMinute).
   */
  private chargeDoor(door: Door): number {
    const now = this.clock.now();
    if (now - door.windowStart >= 60_000) {
      door.windowStart = now;
      door.windowCount = 0;
    }
    if (door.knocks.size >= DOOR_LIMITS.openKnocksPerDoor) return 5;
    if (door.windowCount >= DOOR_LIMITS.knocksPerDoorPerMinute)
      return Math.max(1, Math.ceil((door.windowStart + 60_000 - now) / 1000));
    door.windowCount++;
    return 0;
  }

  private tellArrival(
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

  private startKnock(parts: {
    id: string;
    locator: string;
    arrival?: DoorSocket;
    remote?: string;
    door?: Door;
    doorKey: string;
  }): void {
    const knock: Knock = {
      ...parts,
      tag: parts.door?.tag ?? tableTag(parts.locator),
      holder: parts.door?.socket,
      fromArrival: { frames: 0, bytes: 0 },
      fromHolder: { frames: 0, bytes: 0 },
      timer: undefined,
      accepted: false,
    };
    knock.timer = this.clock.setTimeout(() => {
      if (this.knocks.get(knock.id) === knock) this.abort(knock, "gone");
    }, DOOR_LIMITS.knockMs);
    this.knocks.set(knock.id, knock);
    knock.door?.knocks.add(knock);
    for (const end of [knock.arrival, knock.holder]) {
      if (!end) continue;
      let knocks = this.taking.get(end);
      if (!knocks) this.taking.set(end, (knocks = new Set()));
      knocks.add(knock);
      end.joined?.(knock.tag);
    }
    knock.holder?.deliver({
      type: "doorKnocked",
      protocolVersion: DOOR_PROTOCOL_VERSION,
      knockId: knock.id,
      locator: knock.locator,
    });
  }

  /**
   * Forget a knock. On the arrival's worker, a knock that reached a holder
   * counts as a refused guess against the arrival's source (knockLimits.ts)
   * unless the holder accepted it and it ended with `done`, however else it
   * ends: refused, abandoned, timed out, or a socket closed. Only
   * `undelivered`, a knock the holder's worker turned away before any holder
   * saw it, counts nothing. An accepted knock that ends with `done` admits
   * the arrival (relayLocator).
   */
  private finishKnock(
    knock: Knock,
    ending: DoorEndReason | "undelivered",
  ): void {
    if (this.knocks.get(knock.id) !== knock) return;
    const arrival = knock.arrival;
    if (arrival && ending !== "undelivered") {
      if (!knock.accepted || ending !== "done")
        this.limits.refused(arrival.source);
      else {
        let locators = this.admitted.get(arrival);
        if (!locators) this.admitted.set(arrival, (locators = new Map()));
        locators.set(knock.locator, knock.doorKey);
      }
    }
    this.knocks.delete(knock.id);
    this.clock.clearTimeout(knock.timer);
    knock.door?.knocks.delete(knock);
    for (const end of [knock.arrival, knock.holder]) {
      if (!end) continue;
      const knocks = this.taking.get(end);
      if (knocks?.delete(knock) && knocks.size === 0) this.taking.delete(end);
      end.left?.(knock.tag);
    }
  }

  /** End a knock on the server's own account: both ends are told `reason`. */
  private abort(knock: Knock, reason: DoorEndReason): void {
    if (this.knocks.get(knock.id) !== knock) return;
    const frame: DoorServerFrame = {
      type: "doorEnd",
      protocolVersion: DOOR_PROTOCOL_VERSION,
      knockId: knock.id,
      reason,
    };
    knock.arrival?.deliver(frame);
    knock.holder?.deliver(frame);
    if (knock.remote) this.link?.send(knock.remote, ["x", knock.id, reason]);
    this.finishKnock(knock, reason);
  }

  /**
   * `doorAccept` from the holder of a knock: the PIN handshake succeeded. The
   * arrival may now draw on the door's relay grants, and the knock does not
   * count as a refused guess if it ends with `done`. Only the knock's holder
   * may accept it; anything else is ignored.
   */
  accept(socket: DoorSocket, knockId: string): void {
    const knock = this.knocks.get(knockId);
    if (!knock || knock.holder !== socket || knock.accepted) return;
    knock.accepted = true;
    if (!knock.arrival && knock.remote)
      this.link?.send(knock.remote, ["a", knockId]);
  }

  /**
   * `doorFrame` from `socket`: forwarded to the knock's other end. Each end
   * sends `seq` 0, 1, 2… in order, at most DOOR_LIMITS.framesPerDirection
   * frames and bytesPerDirection bytes; a frame outside that ends the knock
   * for both. A frame for a knock this socket is not an end of is dropped.
   */
  frame(
    socket: DoorSocket,
    knockId: string,
    seq: number,
    data: string,
    bytes: number,
  ): void {
    const knock = this.knocks.get(knockId);
    if (!knock) return;
    let direction: Direction;
    let to: DoorSocket | undefined;
    if (knock.arrival === socket) {
      direction = knock.fromArrival;
      to = knock.holder;
    } else if (knock.holder === socket) {
      direction = knock.fromHolder;
      to = knock.arrival;
    } else return;
    if (
      seq !== direction.frames ||
      direction.frames >= DOOR_LIMITS.framesPerDirection ||
      bytes > DOOR_LIMITS.frameBytes ||
      direction.bytes + bytes > DOOR_LIMITS.bytesPerDirection
    ) {
      this.abort(knock, "gone");
      return;
    }
    direction.frames++;
    direction.bytes += bytes;
    if (to)
      to.deliver({
        type: "doorFrame",
        protocolVersion: DOOR_PROTOCOL_VERSION,
        knockId,
        seq,
        data,
      });
    else if (
      !knock.remote ||
      !this.link?.send(knock.remote, ["f", knockId, seq, data])
    )
      this.abort(knock, "gone");
  }

  /**
   * `doorEnd` from `socket`: forwarded to the other end, and the knock is
   * forgotten. A holder's `refused` counts against the arrival's source.
   */
  end(socket: DoorSocket, knockId: string, reason: DoorEndReason): void {
    const knock = this.knocks.get(knockId);
    if (!knock) return;
    const fromHolder = knock.holder === socket;
    if (!fromHolder && knock.arrival !== socket) return;
    // The holder ending its own knock with `done` accepts it.
    if (fromHolder && reason === "done") this.accept(socket, knockId);
    const other = fromHolder ? knock.arrival : knock.holder;
    if (other)
      other.deliver({
        type: "doorEnd",
        protocolVersion: DOOR_PROTOCOL_VERSION,
        knockId,
        reason,
      });
    else if (knock.remote)
      this.link?.send(knock.remote, ["x", knockId, reason]);
    this.finishKnock(knock, reason);
  }

  // ---------------------------------------------------------------- sockets

  /**
   * A protocol-8 socket closed: its knocks end with `gone` for the other
   * end, and each door it held keeps its key for DOOR_LIMITS.graceMs.
   */
  socketClosed(socket: DoorSocket): void {
    for (const knock of [...(this.taking.get(socket) ?? [])]) {
      const other = knock.arrival === socket ? knock.holder : knock.arrival;
      const frame: DoorServerFrame = {
        type: "doorEnd",
        protocolVersion: DOOR_PROTOCOL_VERSION,
        knockId: knock.id,
        reason: "gone",
      };
      if (other) other.deliver(frame);
      else if (knock.remote)
        this.link?.send(knock.remote, ["x", knock.id, "gone"]);
      this.finishKnock(knock, "gone");
    }
    this.taking.delete(socket);
    this.admitted.delete(socket);
    for (const locator of [...(this.held.get(socket) ?? [])]) {
      const door = this.doors.get(locator);
      if (door?.socket === socket) this.startGrace(door);
    }
    this.held.delete(socket);
  }

  // ---------------------------------------------------------------- siblings

  /** A door message from the sibling worker `from`. */
  fromSibling(from: string, message: DoorSiblingMessage): void {
    switch (message[0]) {
      case "o": {
        const [, locator, key, since, replace] = message;
        this.setRemote(locator, from, {
          held: true,
          key,
          since,
          until: Number.POSITIVE_INFINITY,
        });
        // A holder with the certified key took over: the grace is over.
        if (this.grace.get(locator)?.key === key) this.endGrace(locator, true);
        // Admissions under any other key are void.
        this.forgetAdmissions(locator, key);
        const local = this.doors.get(locator);
        if (!local) return;
        // Two workers hold one locator. Both decide alike: a swap with the
        // same key wins over a plain registration, the newer of two swaps
        // wins, and otherwise the older registration does. The loser drops
        // its door and its holder is told `doorReplaced`; the winner answers
        // with its own announcement, so a loser that has not heard of it yet
        // does the same.
        const theirs = { since, server: from };
        const ours = { since: local.since, server: this.self };
        const theyReplace = replace === 1 && key === local.key;
        const weReplace = local.replaced && key === local.key;
        const theyWin =
          theyReplace && weReplace
            ? older(ours, theirs)
            : theyReplace
              ? true
              : weReplace
                ? false
                : older(theirs, ours);
        if (theyWin) {
          this.dropDoor(local, true);
          this.forgetAdmissions(locator);
        } else
          this.link?.send(from, [
            "o",
            locator,
            local.key,
            local.since,
            local.replaced ? 1 : 0,
          ]);
        return;
      }
      case "w": {
        const [, locator, key, until] = message;
        this.setRemote(locator, from, { held: false, key, since: 0, until });
        return;
      }
      case "c":
        this.deleteRemote(message[1], from);
        // The door closed, or its grace ended, with no holder left anywhere.
        if (!this.doorKnown(message[1])) this.forgetAdmissions(message[1]);
        return;
      case "k": {
        const [, knockId, locator] = message;
        const door = this.doors.get(locator);
        if (!door) {
          this.link?.send(from, [
            "n",
            knockId,
            "absent",
            DOOR_LIMITS.absentRetrySeconds,
          ]);
          return;
        }
        if (this.knocks.has(knockId)) {
          this.link?.send(from, ["n", knockId, "busy", 1]);
          return;
        }
        const wait = this.chargeDoor(door);
        if (wait > 0) {
          this.link?.send(from, ["n", knockId, "busy", wait]);
          return;
        }
        this.startKnock({
          id: knockId,
          locator,
          remote: from,
          door,
          doorKey: door.key,
        });
        return;
      }
      case "n": {
        const [, knockId, outcome, retryAfterSeconds] = message;
        const knock = this.knocks.get(knockId);
        if (!knock?.arrival || knock.holder || knock.remote !== from) return;
        this.tellArrival(knock.arrival, knockId, outcome, retryAfterSeconds);
        this.finishKnock(knock, "undelivered");
        return;
      }
      case "a": {
        const knock = this.knocks.get(message[1]);
        if (knock?.arrival && !knock.holder && knock.remote === from)
          knock.accepted = true;
        return;
      }
      case "f": {
        const [, knockId, seq, data] = message;
        const knock = this.knocks.get(knockId);
        if (knock?.remote !== from) return;
        (knock.arrival ?? knock.holder)?.deliver({
          type: "doorFrame",
          protocolVersion: DOOR_PROTOCOL_VERSION,
          knockId,
          seq,
          data,
        });
        return;
      }
      case "x": {
        const [, knockId, reason] = message;
        const knock = this.knocks.get(knockId);
        if (knock?.remote !== from) return;
        (knock.arrival ?? knock.holder)?.deliver({
          type: "doorEnd",
          protocolVersion: DOOR_PROTOCOL_VERSION,
          knockId,
          reason,
        });
        // The holder's `done` accepts the knock, as on the holder's worker.
        if (reason === "done" && knock.arrival && !knock.holder)
          knock.accepted = true;
        this.finishKnock(knock, reason);
        return;
      }
    }
  }

  /**
   * The link from `from` closed: that worker's doors and graces are gone
   * from here (a dead worker's doors vanish; their holders reopen them), and
   * every knock with an end there ends with `gone`.
   */
  siblingLost(from: string): void {
    for (const locator of [...(this.remoteBy.get(from) ?? [])]) {
      const held = this.remote.get(locator)?.get(from)?.held === true;
      this.deleteRemote(locator, from);
      // Admissions granted through a door it held go with it.
      if (held) this.forgetAdmissions(locator);
    }
    for (const knock of [...this.knocks.values()])
      if (knock.remote === from) {
        (knock.arrival ?? knock.holder)?.deliver({
          type: "doorEnd",
          protocolVersion: DOOR_PROTOCOL_VERSION,
          knockId: knock.id,
          reason: "gone",
        });
        this.finishKnock(knock, "gone");
      }
  }
}

/** This process's registry. */
export const doorRegistry = new DoorRegistry();
