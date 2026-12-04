import { describe, expect, test } from "bun:test";
import { SERVER_ID } from "../../src/pubsub";
import { createHandlePeers } from "../../src/utils/handlePeers";
import type { P2PartyWSClient, P2PartyWSData } from "../../src/wsServer";

const roomId = "00000000-0000-4000-8000-000000000010";
const ids = [1, 2, 3].map(
  (n) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`,
);
const members = ids.map((id, n) => ({
  id,
  publicKey: (n + 1).toString().repeat(64),
}));
const requestId = "11111111-1111-4111-8111-111111111111";
/** A member's row as the room read returns it: its claim names its socket here. */
const row = (
  member: (typeof members)[number] & { serverId?: string | null },
) => ({
  serverId: SERVER_ID,
  socketGeneration: requestId,
  ...member,
});

const fixture = () => {
  let roster = members.map(row);
  const frames: Record<string, unknown>[][] = [[], [], []];
  const clients = new Map<string, P2PartyWSClient>();
  const sockets = members.map((member, n) => {
    const ws = {
      data: {
        peerId: member.id,
        publicKey: member.publicKey,
        challengeNonce: "",
        challengeId: "",
        socketGeneration: requestId,
        isVerified: true,
        isAuthenticating: false,
        isAlive: false,
      } satisfies P2PartyWSData,
      readyState: 1,
      getBufferedAmount: () => 0,
      send: (frame: string) => {
        frames[n].push(JSON.parse(frame));
        return 1;
      },
      close: () => {},
    } as unknown as P2PartyWSClient;
    clients.set(member.id, ws);
    return ws;
  });
  // The room read returns each member's claim: a claim naming this worker
  // holds while the member's socket is registered here, and is gone with it.
  const database = {
    $queryRaw: async () => [{ serverId: SERVER_ID }],
    peer: { findUnique: async () => members[0] },
    room: {
      findUnique: async () => ({
        id: roomId,
        peers: roster.map((member) =>
          clients.has(member.id) || member.serverId !== SERVER_ID
            ? member
            : { ...member, serverId: null, socketGeneration: null },
        ),
      }),
    },
  };
  const handler = createHandlePeers(database as never, {
    clients,
    sendToPeerOnServer: async () => true,
  });
  return {
    handler,
    sockets,
    clients,
    frames,
    roster: (next: typeof members) => {
      roster = next.map(row);
    },
    database,
  };
};

describe("explicit membership snapshots", () => {
  test("three-member snapshot reaches the requester even when no peer accepts", async () => {
    const f = fixture();
    f.clients.delete(ids[2]); // Offline remains membership; generation is unknown.
    await f.handler(ids[0], f.sockets[0], roomId, requestId);
    expect(f.frames[0]).toEqual([
      {
        type: "peers",
        rosterKind: "snapshot",
        rosterRequestId: requestId,
        roomId,
        peers: [{ ...members[1], socketGeneration: requestId }, members[2]],
        protocolVersion: 7,
      },
    ]);
    expect(f.frames[1][0]?.type).toBe("peerConnection");
  });

  test("only requested members receive introductions and snapshots include every member", async () => {
    const f = fixture();
    await f.handler(ids[0], f.sockets[0], roomId, requestId, [ids[2]]);
    expect((f.frames[0][0]?.peers as unknown[]).length).toBe(2);
    expect(f.frames[1]).toEqual([]);
    expect(f.frames[2][0]?.type).toBe("peerConnection");
  });

  test("a request past the identity's snapshot budget gets the introduction-only answer", async () => {
    const f = fixture();
    let snapshots = 1;
    f.sockets[0].data.admission = {
      rosterSnapshot: () => snapshots-- > 0,
      peersRequest: () => true,
      introductions: () => true,
    } as unknown as P2PartyWSData["admission"];
    await f.handler(ids[0], f.sockets[0], roomId, requestId);
    expect(f.frames[0]).toHaveLength(1);
    expect(f.frames[0][0]?.rosterKind).toBe("snapshot");
    await f.handler(ids[0], f.sockets[0], roomId, ids[2]);
    // No second snapshot; the other members are still introduced, so their
    // acceptances reach the requester as deltas.
    expect(f.frames[0]).toHaveLength(1);
    expect(f.frames[1].map((frame) => frame.type)).toEqual([
      "peerConnection",
      "peerConnection",
    ]);
    expect(f.frames[2].map((frame) => frame.type)).toEqual([
      "peerConnection",
      "peerConnection",
    ]);
  });

  test("members the room read shows offline are not looked up; members held elsewhere are queued once", async () => {
    const f = fixture();
    const routed: string[] = [];
    f.clients.delete(ids[1]);
    f.clients.delete(ids[2]);
    f.roster([
      members[0],
      // Held by another instance.
      { ...members[1], serverId: "33333333-3333-4333-8333-333333333333" },
      // Offline: no claim.
      { ...members[2], serverId: null },
    ] as typeof members);
    const handler = createHandlePeers(f.database as never, {
      clients: f.clients,
      sendToPeerOnServer: async (peerId, serverId) => {
        routed.push(`${peerId}@${serverId}`);
        return true;
      },
    });
    await handler(ids[0], f.sockets[0], roomId);
    expect(routed).toEqual([`${ids[1]}@33333333-3333-4333-8333-333333333333`]);
  });

  test("introductions stop at the requester's bucket for the room; the snapshot still goes", async () => {
    const f = fixture();
    let rounds = 2;
    f.sockets[0].data.admission = {
      rosterSnapshot: () => true,
      peersRequest: () => true,
      introductions: () => rounds-- > 0,
    } as unknown as P2PartyWSData["admission"];
    for (let i = 0; i < 5; i++)
      await f.handler(
        ids[0],
        f.sockets[0],
        roomId,
        `${requestId.slice(0, -1)}${i}`,
      );
    expect(f.frames[1]).toHaveLength(2);
    expect(f.frames[2]).toHaveLength(2);
    expect(
      f.frames[0].filter((frame) => frame.rosterKind === "snapshot"),
    ).toHaveLength(5);
  });

  test("a peers request past the identity's rate is dropped before any database work", async () => {
    const f = fixture();
    let reads = 0;
    f.database.room.findUnique = async () => {
      reads++;
      return { id: roomId, peers: members.map(row) };
    };
    f.sockets[0].data.admission = {
      rosterSnapshot: () => true,
      peersRequest: () => false,
      introductions: () => true,
    } as unknown as P2PartyWSData["admission"];
    await f.handler(ids[0], f.sockets[0], roomId, requestId);
    expect(reads).toBe(0);
    expect(f.frames).toEqual([[], [], []]);
  });

  test("legacy requests retain acceptance-only behavior", async () => {
    const f = fixture();
    await f.handler(ids[0], f.sockets[0], roomId);
    expect(f.frames[0]).toEqual([]);
    expect(f.frames[1][0]?.type).toBe("peerConnection");
  });

  test("member targets narrow introductions including the empty list and snapshots stay complete", async () => {
    const f = fixture();
    await f.handler(ids[0], f.sockets[0], roomId, requestId, [ids[2]]);
    expect((f.frames[0][0]?.peers as unknown[]).length).toBe(2);
    expect(f.frames[1]).toEqual([]);
    expect(f.frames[2][0]?.type).toBe("peerConnection");
    f.frames[2].length = 0;
    await f.handler(ids[0], f.sockets[0], roomId, ids[1], []);
    expect((f.frames[0][1]?.peers as unknown[]).length).toBe(2);
    expect(f.frames[1]).toEqual([]);
    expect(f.frames[2]).toEqual([]);
  });

  test("a later request reflects departures and authoritative empty membership", async () => {
    const f = fixture();
    await f.handler(ids[0], f.sockets[0], roomId, requestId);
    f.roster([members[0]]);
    await f.handler(ids[0], f.sockets[0], roomId, ids[2]);
    expect(f.frames[0][1]?.peers).toEqual([]);
    expect(f.frames[0][1]?.rosterRequestId).toBe(ids[2]);
  });

  test("a requester which left or was displaced gets no snapshot", async () => {
    for (const cause of ["left", "displaced"]) {
      const f = fixture();
      if (cause === "left") f.roster([members[1]]);
      else f.clients.delete(ids[0]);
      await f.handler(ids[0], f.sockets[0], roomId, requestId);
      expect(f.frames[0].some((frame) => frame.type === "peers")).toBe(false);
      expect(f.frames[1]).toEqual([]);
    }
  });

  test("replacement while a room lookup is pending fences snapshot and introductions", async () => {
    const f = fixture();
    f.database.room.findUnique = async () => {
      f.clients.delete(ids[0]);
      return { id: roomId, peers: members.map(row) };
    };
    await f.handler(ids[0], f.sockets[0], roomId, requestId);
    expect(f.frames).toEqual([[], [], []]);
  });
});
