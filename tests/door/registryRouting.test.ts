/**
 * Two workers' registries joined in memory, over a stub store: a knock is
 * delivered only to a holder that still holds the door instance the knock
 * read, and a knock turned away before any holder saw it counts nothing
 * against the arrival's source.
 */
import { describe, expect, test } from "bun:test";

import type { DoorServerFrame } from "../../src/door/protocol";
import {
  DoorRegistry,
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
  };
  const store = {
    register: async () => ({ kind: "opened", instance: state.instance }),
    registerMany: async () => new Set<string>(),
    startGrace: async () => {},
    close: async () => {},
    heartbeat: async () => new Set<string>(),
    route: async () => ({
      instance: state.routed ?? state.instance,
      worker: state.worker,
      host: "h",
    }),
    insertKnock: async () => true,
    accept: async (id: string) => {
      state.accepted.add(id);
      return true;
    },
    finishKnock: async (id: string) => ({
      accepted: state.accepted.has(id),
      tag: Buffer.alloc(64),
      instance: state.instance,
    }),
    admit: async () => {},
    forgetSocket: async () => {},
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

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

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
    expect(b.limits.refusalsOf(arrival.source)).toBe(0);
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
    expect(b.limits.refusalsOf(arrival.source)).toBe(1);
    expect(a.limits.refusalsOf(arrival.source)).toBe(0);
    // The arrival leaves before an answer: counted too.
    await b.knock(arrival, knockId(21), locator);
    await flush();
    b.socketClosed(arrival);
    await flush();
    expect(b.limits.refusalsOf(arrival.source)).toBe(2);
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
    expect(b.limits.refusalsOf(welcome.source)).toBe(0);
    expect(a.counts().knocks + b.counts().knocks).toBe(0);
  });

  test("the door taken over elsewhere: the old holder is told and its knocks end", async () => {
    const { a, b, flush } = setup();
    const holder = socket(8);
    await a.open(holder, locator, "K".repeat(43), false);
    const arrival = socket(9);
    await b.knock(arrival, knockId(30), locator);
    await flush();
    a.receive("worker-b", ["R", "11111111-1111-4111-8111-111111111111"]);
    await flush();
    expect(holder.frames.map((f) => f.type)).toEqual([
      "doorKnocked",
      "doorEnd",
      "doorReplaced",
    ]);
    expect(arrival.frames.at(-1)).toMatchObject({
      type: "doorEnd",
      reason: "gone",
    });
  });
});
