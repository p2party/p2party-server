/**
 * Two workers' registries joined in memory, over a stub store: a knock is
 * delivered only to a holder that still holds the door instance the knock
 * read, a knock turned away before any holder saw it counts nothing against
 * the arrival's source, (security review of 5 December, finding 12) a knock
 * is charged only for endings that are the arrival's to answer for, and an
 * accepted knock that ends with `done` admits its arrival's socket to the
 * relay grants for as long as that socket stays open.
 */
import { describe, expect, jest, test } from "bun:test";

import type { DoorServerFrame } from "../../src/door/protocol";
import {
  DoorRegistry,
  tableTag,
  type DoorSocket,
  type DoorWorkerMessage,
} from "../../src/door/registry";
import type { DoorStore } from "../../src/door/store";
import { DoorTags } from "../../src/door/tags";

const tags = new DoorTags(Buffer.alloc(32, 7));

/** What the registries ask of the store, with the door's row in memory. */
const stubStore = () => {
  const state = {
    instance: "11111111-1111-4111-8111-111111111111",
    worker: "worker-a",
    /** What route() answers; a stale read keeps the old instance. */
    routed: undefined as string | undefined,
    accepted: new Set<string>(),
    /** The first door's tag has `instance`; any other door its own. */
    doors: new Map<string, string>(),
  };
  const instanceOf = (tag: Buffer) => {
    const hex = tag.toString("hex");
    let instance = state.doors.get(hex);
    if (!instance) {
      instance = state.doors.size === 0 ? state.instance : crypto.randomUUID();
      state.doors.set(hex, instance);
    }
    return instance;
  };
  const store = {
    register: async (tag: Buffer) => ({
      kind: "opened",
      instance: instanceOf(tag),
    }),
    registerMany: async () => new Set<string>(),
    startGrace: async () => {},
    close: async () => {},
    heartbeat: async () => new Set<string>(),
    route: async (tag: Buffer) => ({
      instance: state.routed ?? instanceOf(tag),
      worker: state.worker,
      host: "h",
    }),
    insertKnock: async () => true,
    accept: async (id: string) => {
      state.accepted.add(id);
      return true;
    },
    finishKnock: async (id: string) => state.accepted.has(id),
    relayRole: async () => undefined,
    sweep: async () => {},
  };
  return { state, store: store as unknown as DoorStore };
};

const socket = (n: number) => {
  const frames: DoorServerFrame[] = [];
  const end: DoorSocket & { frames: DoorServerFrame[] } = {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    source: { key: `10.0.0.${String(n)}`, aggregate: `10.0.${String(n)}.0/24` },
    frames,
    deliver: (frame) => frames.push(frame),
  };
  return end;
};

/** A few turns of the microtask queue: the stub store answers in one. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe("knocks between two workers", () => {
  const setup = () => {
    const { state, store } = stubStore();
    const a = new DoorRegistry("worker-a", store, tags);
    const b = new DoorRegistry("worker-b", store, tags);
    const queue: [DoorRegistry, string, DoorWorkerMessage][] = [];
    a.attach({ send: (_to, m) => queue.push([b, "worker-a", m]) });
    b.attach({ send: (_to, m) => queue.push([a, "worker-b", m]) });
    const flush = async () => {
      await settle();
      while (queue.length) {
        const [to, from, message] = queue.shift()!;
        to.receive(from, message);
        await settle();
      }
    };
    return { state, a, b, flush };
  };
  const locator = "cd".repeat(64);
  const door = tableTag(locator);
  const knockId = (n: number) => String(n).padStart(22, "k");

  test("a knock that read the door's current instance reaches the holder", async () => {
    const { a, b, flush } = setup();
    const holder = socket(1);
    expect((await a.open(holder, locator, "K".repeat(43), false)).kind).toBe(
      "opened",
    );
    const arrival = socket(2);
    await b.knock(arrival, knockId(1), locator);
    await flush();
    expect(holder.frames.map((f) => f.type)).toEqual(["doorKnocked"]);
  });

  test("a knock that read an instance the holder no longer holds is turned away, uncharged", async () => {
    const { state, a, b, flush } = setup();
    const holder = socket(3);
    await a.open(holder, locator, "K".repeat(43), false);
    // The door was handed over after the arrival's worker read its row.
    state.routed = "22222222-2222-4222-8222-222222222222";
    const arrival = socket(4);
    for (let i = 0; i < 5; i++) {
      await b.knock(arrival, knockId(10 + i), locator);
      await flush();
    }
    expect(holder.frames).toEqual([]);
    expect(arrival.frames.map((f) => f.type)).toEqual(
      Array(5).fill("doorAbsent"),
    );
    expect(b.limits.refusalsOf(arrival.source, door)).toBe(0);
  });

  test("an unaccepted knock counts against the arrival's source on its own worker; an accepted done does not", async () => {
    const { a, b, flush } = setup();
    const holder = socket(5);
    await a.open(holder, locator, "K".repeat(43), false);
    const arrival = socket(6);
    await b.knock(arrival, knockId(20), locator);
    await flush();
    await a.end(holder, knockId(20), "refused");
    await flush();
    expect(arrival.frames.at(-1)).toMatchObject({
      type: "doorEnd",
      reason: "refused",
    });
    expect(b.limits.refusalsOf(arrival.source, door)).toBe(1);
    expect(a.limits.refusalsOf(arrival.source, door)).toBe(0);
    // The arrival leaves before an answer: counted too.
    await b.knock(arrival, knockId(21), locator);
    await flush();
    b.socketClosed(arrival);
    await flush();
    expect(b.limits.refusalsOf(arrival.source, door)).toBe(2);
    expect(holder.frames.at(-1)).toMatchObject({
      type: "doorEnd",
      reason: "gone",
    });
    // Accepted and ended with done: not counted.
    const welcome = socket(7);
    await b.knock(welcome, knockId(22), locator);
    await flush();
    await a.accept(holder, knockId(22));
    await b.end(welcome, knockId(22), "done");
    await flush();
    expect(b.limits.refusalsOf(welcome.source, door)).toBe(0);
    expect(a.counts().knocks + b.counts().knocks).toBe(0);
  });

  test("the door taken over elsewhere: the old holder is told and its knocks end", async () => {
    const { a, b, flush } = setup();
    const holder = socket(8);
    await a.open(holder, locator, "K".repeat(43), false);
    const arrival = socket(9);
    await b.knock(arrival, knockId(30), locator);
    await flush();
    a.receive("worker-b", [
      "R",
      "11111111-1111-4111-8111-111111111111",
      "N".repeat(43),
    ]);
    await flush();
    expect(holder.frames.map((f) => f.type)).toEqual([
      "doorKnocked",
      "doorEnd",
      "doorReplaced",
    ]);
    // It names the key that took the door.
    expect(holder.frames.at(-1)).toMatchObject({ doorKey: "N".repeat(43) });
    expect(arrival.frames.at(-1)).toMatchObject({
      type: "doorEnd",
      reason: "gone",
    });
  });
});

describe("how a knock ends for its arrival: the charge (finding 12) and the admission", () => {
  const locator = "ef".repeat(64);
  const door = tableTag(locator);
  let n = 100;
  const setup = async () => {
    const { state, store } = stubStore();
    const a = new DoorRegistry("worker-a", store, tags);
    const b = new DoorRegistry("worker-b", store, tags);
    const queue: [DoorRegistry, string, DoorWorkerMessage][] = [];
    a.attach({ send: (_to, m) => queue.push([b, "worker-a", m]) });
    b.attach({ send: (_to, m) => queue.push([a, "worker-b", m]) });
    const flush = async () => {
      await settle();
      while (queue.length) {
        const [to, from, message] = queue.shift()!;
        to.receive(from, message);
        await settle();
      }
    };
    const holder = socket(n++);
    await a.open(holder, locator, "K".repeat(43), false);
    /** A knock from a fresh source on worker b, delivered to the holder. */
    const knock = async () => {
      const arrival = socket(n++);
      const id = String(n).padStart(22, "q");
      await b.knock(arrival, id, locator);
      await flush();
      expect(holder.frames.at(-1)).toMatchObject({
        type: "doorKnocked",
        knockId: id,
      });
      return { arrival, id };
    };
    const charged = (arrival: DoorSocket) =>
      b.limits.refusalsOf(arrival.source, door);
    return { state, a, b, flush, holder, knock, charged };
  };

  test("the holder's own endings are not charged: busy, gone, its socket, its door closing or moving, its worker lost", async () => {
    const { a, b, flush, holder, knock, charged } = await setup();
    for (const reason of ["busy", "gone"] as const) {
      const { arrival, id } = await knock();
      a.frame(holder, id, 0, "AAAA", 3); // the holder ran its side
      await a.end(holder, id, reason);
      await flush();
      expect(arrival.frames.at(-1)).toMatchObject({ type: "doorEnd", reason });
      expect(charged(arrival)).toBe(0);
    }
    // The door is taken over elsewhere: its knocks end with gone.
    {
      const { arrival } = await knock();
      a.receive("worker-b", [
        "R",
        "11111111-1111-4111-8111-111111111111",
        "N".repeat(43),
      ]);
      await flush();
      expect(arrival.frames.at(-1)).toMatchObject({
        type: "doorEnd",
        reason: "gone",
      });
      expect(charged(arrival)).toBe(0);
    }
    // The holder's socket closes; then its door closes (doorClose).
    for (const how of ["socket", "close"] as const) {
      const next = socket(n++);
      await a.open(next, locator, "K".repeat(43), false);
      const arrival = socket(n++);
      const id = String(n).padStart(22, "c");
      await b.knock(arrival, id, locator);
      await flush();
      if (how === "socket") a.socketClosed(next);
      else await a.close(next, locator);
      await flush();
      expect(arrival.frames.at(-1)).toMatchObject({
        type: "doorEnd",
        reason: "gone",
      });
      expect(charged(arrival)).toBe(0);
    }
    // The holder's worker is lost.
    {
      const next = socket(n++);
      await a.open(next, locator, "K".repeat(43), false);
      const arrival = socket(n++);
      await b.knock(arrival, String(n).padStart(22, "s"), locator);
      await flush();
      b.siblingLost("worker-a");
      await flush();
      expect(arrival.frames.at(-1)).toMatchObject({
        type: "doorEnd",
        reason: "gone",
      });
      expect(charged(arrival)).toBe(0);
    }
    void holder;
  });

  test("the arrival's endings and a refused PIN are charged; an accepted knock never is", async () => {
    const { a, b, flush, holder, knock, charged } = await setup();
    // The holder refuses the PIN.
    {
      const { arrival, id } = await knock();
      await a.end(holder, id, "refused");
      await flush();
      expect(charged(arrival)).toBe(1);
    }
    // The arrival ends it itself, with gone or with an unaccepted done, or
    // walks away by closing its socket, or breaks the frame order.
    for (const how of ["gone", "done", "close", "order"] as const) {
      const { arrival, id } = await knock();
      if (how === "close") b.socketClosed(arrival);
      else if (how === "order") b.frame(arrival, id, 5, "AAAA", 3);
      else await b.end(arrival, id, how);
      await flush();
      expect(charged(arrival)).toBe(1);
      expect(holder.frames.at(-1)).toMatchObject({
        type: "doorEnd",
        knockId: id,
      });
    }
    // Accepted: whatever ends it afterwards, nothing is charged, and the
    // charge taken at once is given back.
    for (const how of [
      "arrival-gone",
      "holder-gone",
      "close",
      "done",
    ] as const) {
      const { arrival, id } = await knock();
      await a.accept(holder, id);
      if (how === "arrival-gone") await b.end(arrival, id, "gone");
      else if (how === "holder-gone") await a.end(holder, id, "gone");
      else if (how === "close") b.socketClosed(arrival);
      else await b.end(arrival, id, "done");
      await flush();
      expect(charged(arrival)).toBe(0);
      expect(b.limits.aggregateRefusalsOf(arrival.source, door)).toBe(0);
    }
    expect(a.counts().knocks + b.counts().knocks).toBe(0);
  });

  test("one /24 or /48 holds one of a door's open knocks at a time (finding 2)", async () => {
    const { b, flush, holder, knock } = await setup();
    const network = "198.51.100.0/24";
    const from = (host: number) => ({
      ...socket(n++),
      source: { key: `198.51.100.${String(host)}`, aggregate: network },
    });
    const first = from(1);
    const firstId = "first".padStart(22, "x");
    await b.knock(first, firstId, locator);
    await flush();
    expect(holder.frames.at(-1)).toMatchObject({ knockId: firstId });
    // A second address of the same /24, while the first knock is open: busy,
    // and the holder never sees it.
    const second = from(2);
    const secondId = "second".padStart(22, "x");
    await b.knock(second, secondId, locator);
    await flush();
    expect(second.frames).toEqual([
      {
        type: "doorBusy",
        protocolVersion: 8,
        knockId: secondId,
        retryAfterSeconds: 2,
      },
    ]);
    expect(holder.frames.at(-1)).toMatchObject({ knockId: firstId });
    // Another network is not held back.
    await knock();
    // Once the first knock ends, the same /24 knocks again.
    await b.end(first, firstId, "gone");
    await flush();
    const again = "again".padStart(22, "x");
    await b.knock(second, again, locator);
    await flush();
    expect(holder.frames.at(-1)).toMatchObject({
      type: "doorKnocked",
      knockId: again,
    });
    await b.end(second, again, "gone");
    await flush();
    expect(b.counts().shares).toBe(1); // the other network's knock
  });

  test("a knock that runs out of time is charged unless the arrival spoke and the holder never answered (M4)", async () => {
    jest.useFakeTimers();
    try {
      const { a, b, flush, holder, knock, charged } = await setup();
      // Neither end sent a frame: the arrival held the door's slot for the
      // minute without an answer.
      const silent = await knock();
      // The holder ran its side of the handshake.
      const engaged = await knock();
      a.frame(holder, engaged.id, 0, "AAAA", 3);
      // The arrival spoke and the holder stalled.
      const stalled = await knock();
      b.frame(stalled.arrival, stalled.id, 0, "AAAA", 3);
      await flush();
      jest.advanceTimersByTime(60_000);
      await flush();
      for (const { arrival } of [silent, engaged, stalled])
        expect(arrival.frames.at(-1)).toMatchObject({
          type: "doorEnd",
          reason: "gone",
        });
      expect(charged(silent.arrival)).toBe(1);
      expect(charged(engaged.arrival)).toBe(1);
      expect(charged(stalled.arrival)).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a charge costs its source at the door it was made at, and nowhere else (L3, M4)", async () => {
    const { a, b, flush, holder } = await setup();
    // A second door, held on the same worker by another holder.
    const other = "a1".repeat(64);
    const otherHolder = socket(n++);
    await a.open(otherHolder, other, "L".repeat(43), false);
    // One source refused three times at the first door, as a hostile holder
    // that refuses every PIN would: it waits there…
    const arrival = socket(n++);
    for (let i = 0; i < 3; i++) {
      const id = `${String(i)}`.padStart(22, "h");
      await b.knock(arrival, id, locator);
      await flush();
      await a.end(holder, id, "refused");
      await flush();
    }
    expect(b.limits.refusalsOf(arrival.source, door)).toBe(3);
    expect(b.limits.aggregateRefusalsOf(arrival.source, door)).toBe(3);
    await b.knock(arrival, "wait".padStart(22, "h"), locator);
    expect(arrival.frames.at(-1)).toMatchObject({ type: "doorBusy" });
    // …but knocks at another door at once, uncharged there.
    expect(b.limits.refusalsOf(arrival.source, tableTag(other))).toBe(0);
    const id = "elsewhere".padStart(22, "h");
    await b.knock(arrival, id, other);
    await flush();
    expect(otherHolder.frames.at(-1)).toMatchObject({
      type: "doorKnocked",
      knockId: id,
    });
    await b.end(arrival, id, "gone");
    await flush();
    // And an arrival from another network reaches the first door at once.
    const honest = socket(n++);
    const honestId = "honest".padStart(22, "h");
    await b.knock(honest, honestId, locator);
    await flush();
    expect(holder.frames.at(-1)).toMatchObject({
      type: "doorKnocked",
      knockId: honestId,
    });
  });

  // The stub store's table names nobody: every role below is the arrival's
  // worker's own memory of an admission.
  test("an accepted knock that ends with done admits the arrival's socket until it closes, whatever becomes of the door", async () => {
    const { a, b, flush, holder, knock } = await setup();
    const { arrival, id } = await knock();
    await a.accept(holder, id);
    await b.end(arrival, id, "done");
    await flush();
    expect(await b.relayRole(arrival)).toBe("arrival");
    expect(b.counts().admitted).toBe(1);
    // The door closes, as a one-use link's door does once it admitted its
    // guest, and its holder leaves: the admission is the arrival's socket's.
    await a.close(holder, locator);
    a.socketClosed(holder);
    await flush();
    expect(await b.relayRole(arrival)).toBe("arrival");
    // The arrival's socket closes: the admission ends with it.
    b.socketClosed(arrival);
    expect(await b.relayRole(arrival)).toBeUndefined();
    expect(b.counts().admitted).toBe(0);
  });

  test("no admission without the holder's acceptance and a done, nor for a socket that closed while its knock was settled", async () => {
    const { a, b, flush, holder, knock } = await setup();
    const unadmitted: DoorSocket[] = [];
    // Ended with done by an arrival the holder never accepted.
    {
      const { arrival, id } = await knock();
      await b.end(arrival, id, "done");
      unadmitted.push(arrival);
    }
    // Refused by the holder.
    {
      const { arrival, id } = await knock();
      await a.end(holder, id, "refused");
      unadmitted.push(arrival);
    }
    // Accepted, then ended with gone by either end.
    for (const by of ["arrival", "holder"] as const) {
      const { arrival, id } = await knock();
      await a.accept(holder, id);
      if (by === "arrival") await b.end(arrival, id, "gone");
      else await a.end(holder, id, "gone");
      unadmitted.push(arrival);
    }
    // Accepted and ended with done, but its socket closed before the
    // knock's row was read.
    {
      const { arrival, id } = await knock();
      await a.accept(holder, id);
      const ending = b.end(arrival, id, "done");
      b.socketClosed(arrival);
      await ending;
      unadmitted.push(arrival);
    }
    await flush();
    for (const arrival of unadmitted)
      expect(await b.relayRole(arrival)).toBeUndefined();
    expect(b.counts().admitted).toBe(0);
    // The holder's own done accepts the knock and admits its arrival.
    const { arrival, id } = await knock();
    await a.end(holder, id, "done");
    await flush();
    expect(await b.relayRole(arrival)).toBe("arrival");
  });
});
