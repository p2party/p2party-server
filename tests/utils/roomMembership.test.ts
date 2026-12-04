import { describe, expect, test } from "bun:test";

import { createFindRoomTarget } from "../../src/utils/findRoomPeers";
import {
  knownMember,
  learnMembership,
  membershipEpoch,
  noteJoined,
  noteLeft,
} from "../../src/utils/roomMembership";

import type { RoomTarget } from "../../src/utils/findRoomPeers";
import type { P2PartyWSClient, P2PartyWSData } from "../../src/wsServer";

const SELF = "00000000-0000-4000-8000-0000000000aa";
const SIBLING = "00000000-0000-4000-8000-0000000000bb";
const ROOM = "00000000-0000-4000-8000-000000000010";
const OTHER_ROOM = "00000000-0000-4000-8000-000000000011";
const SOURCE = "00000000-0000-4000-8000-000000000001";
const TARGET = "00000000-0000-4000-8000-000000000002";

const socket = (peerId: string, key: string, generation: string) =>
  ({
    data: {
      peerId,
      publicKey: key.repeat(32),
      challengeNonce: "",
      challengeId: "",
      socketGeneration: generation,
      isVerified: true,
      isAuthenticating: false,
      isAlive: true,
    } satisfies P2PartyWSData,
    readyState: 1,
  }) as unknown as P2PartyWSClient;

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const fixture = () => {
  const source = socket(SOURCE, "aa", "00000000-0000-4000-8000-0000000000e1");
  const target = socket(TARGET, "bb", "00000000-0000-4000-8000-0000000000e2");
  const clients = new Map([
    [SOURCE, source],
    [TARGET, target],
  ]);
  const queries: string[] = [];
  let answer: () => Promise<RoomTarget | null> = async () => ({
    serverId: SELF,
    socketGeneration: target.data.socketGeneration,
  });
  let presence: { serverId: string; generation: string } | undefined;
  let trusted = true;
  const find = createFindRoomTarget({} as never, clients, {
    cache: true,
    self: SELF,
    trustLocal: () => trusted,
    presence: () => presence,
    query: async (roomId, from, _key, to) => {
      queries.push(`${from}->${to}@${roomId}`);
      return answer();
    },
  });
  return {
    source,
    target,
    clients,
    queries,
    find: () => find(source, ROOM, SOURCE, TARGET),
    answer: (next: () => Promise<RoomTarget | null>) => {
      answer = next;
    },
    presence: (next: typeof presence) => {
      presence = next;
    },
    trust: (next: boolean) => {
      trusted = next;
    },
  };
};

describe("the membership cache", () => {
  test("records joins, forgets a left room by its locator, and everything for an unknown one", () => {
    const ws = socket(SOURCE, "aa", "g");
    noteJoined(ws, ROOM, "locator-a");
    noteJoined(ws, OTHER_ROOM, "locator-b");
    expect(knownMember(ws, ROOM)).toBe(true);
    noteLeft(ws, "locator-a");
    expect(knownMember(ws, ROOM)).toBe(false);
    expect(knownMember(ws, OTHER_ROOM)).toBe(true);
    noteLeft(ws, "never-joined-here");
    expect(knownMember(ws, OTHER_ROOM)).toBe(false);
  });

  test("a confirmation read before a join or a leave began is not recorded", () => {
    const ws = socket(SOURCE, "aa", "g");
    const before = membershipEpoch(ws);
    noteLeft(ws, "locator-a");
    learnMembership(ws, ROOM, before);
    expect(knownMember(ws, ROOM)).toBe(false);
    learnMembership(ws, ROOM, membershipEpoch(ws));
    expect(knownMember(ws, ROOM)).toBe(true);
  });

  test("a frame between two members held here, both seen joining, needs no query", async () => {
    const f = fixture();
    noteJoined(f.source, ROOM, "locator");
    noteJoined(f.target, ROOM, "locator");
    expect(await f.find()).toEqual({
      serverId: SELF,
      socketGeneration: f.target.data.socketGeneration,
    });
    expect(f.queries).toEqual([]);
  });

  test("the first frame reads the database and records both members; the next needs no query", async () => {
    const f = fixture();
    expect(await f.find()).toMatchObject({ serverId: SELF });
    expect(await f.find()).toMatchObject({ serverId: SELF });
    expect(f.queries).toHaveLength(1);
  });

  test("a read that overlapped the target's leave is not recorded", async () => {
    const f = fixture();
    noteJoined(f.source, ROOM, "locator");
    const read = deferred<RoomTarget | null>();
    f.answer(() => read.promise);
    const first = f.find();
    // The target's leave begins and ends while the read is in flight.
    noteLeft(f.target, "locator");
    read.resolve({
      serverId: SELF,
      socketGeneration: f.target.data.socketGeneration,
    });
    expect(await first).toMatchObject({ serverId: SELF });
    expect(knownMember(f.target, ROOM)).toBe(false);
    f.answer(async () => null);
    expect(await f.find()).toBeUndefined();
    expect(f.queries).toHaveLength(2);
  });

  test("a target a sibling announced is handed to it to check, without a query", async () => {
    const f = fixture();
    f.clients.delete(TARGET);
    noteJoined(f.source, ROOM, "locator");
    f.presence({ serverId: SIBLING, generation: "g2" });
    expect(await f.find()).toEqual({
      serverId: SIBLING,
      socketGeneration: "g2",
      unverifiedRoom: ROOM,
    });
    expect(f.queries).toEqual([]);
  });

  test("a sender this process never saw join reads the database, sibling or not", async () => {
    const f = fixture();
    f.clients.delete(TARGET);
    f.presence({ serverId: SIBLING, generation: "g2" });
    f.answer(async () => ({ serverId: SIBLING, socketGeneration: "g2" }));
    expect(await f.find()).toEqual({
      serverId: SIBLING,
      socketGeneration: "g2",
    });
    expect(f.queries).toHaveLength(1);
  });

  test("with a worker live on another host, a target held here is found by its claim", async () => {
    const f = fixture();
    noteJoined(f.source, ROOM, "locator");
    noteJoined(f.target, ROOM, "locator");
    f.trust(false);
    expect(await f.find()).toMatchObject({ serverId: SELF });
    expect(f.queries).toHaveLength(1);
  });

  test("a replaced sender relays nothing, from memory or after a read", async () => {
    const f = fixture();
    noteJoined(f.source, ROOM, "locator");
    noteJoined(f.target, ROOM, "locator");
    f.source.data.isVerified = false;
    expect(await f.find()).toBeUndefined();
    expect(f.queries).toEqual([]);
  });
});
