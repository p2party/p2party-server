import { describe, expect, test } from "bun:test";

import {
  activateVerifiedSocket,
  consumeSocketChallenge,
  createFreshSocketChallenge,
  isCurrentProofOwnerSocket,
  isCurrentVerifiedSocket,
  isSocketChallengeBound,
  registerVerifiedSocket,
  unregisterSocketIfCurrent,
} from "../../src/utils/socketAuth";
import { SIGNALING_PROTOCOL_VERSION } from "../../src/utils/signalingProtocol";

import type {
  ReplaceableSocketAuthClient,
  SocketAuthState,
} from "../../src/utils/socketAuth";

const PEER_ID = "00000000-0000-4000-8000-000000000001";
const CHALLENGE_ID = "00000000-0000-4000-8000-000000000002";

const state = (): SocketAuthState => ({
  peerId: "",
  publicKey: "",
  challengeNonce: "",
  challengeId: "",
  socketGeneration: "",
  isVerified: false,
  isAuthenticating: false,
});

const replaceableSocket = (): ReplaceableSocketAuthClient & {
  closeCalls: number;
  closeArgs: { code?: number; reason?: string }[];
} => ({
  data: state(),
  readyState: 1,
  closeCalls: 0,
  closeArgs: [],
  close(code?: number, reason?: string) {
    this.closeCalls += 1;
    this.closeArgs.push({ code, reason });
  },
});

describe("fresh per-WebSocket authentication state", () => {
  test("a new challenge replaces prior socket auth and exposes no bearer signature", () => {
    const auth = state();
    auth.isVerified = true;
    auth.challengeNonce = "old";
    auth.challengeId = "old";

    const request = createFreshSocketChallenge(
      auth,
      "cd".repeat(32),
      CHALLENGE_ID,
    );

    expect(request).toEqual({
      type: "authChallenge",
      challenge: "cd".repeat(32),
      protocolVersion: SIGNALING_PROTOCOL_VERSION,
    });
    expect("signature" in request).toBe(false);
    expect("credential" in request).toBe(false);
    expect(auth.isVerified).toBe(false);
    expect(isSocketChallengeBound(auth, "cd".repeat(32))).toBe(true);
  });

  test("successful proof consumes the nonce so it cannot be replayed", () => {
    const auth = state();
    createFreshSocketChallenge(auth, "cd".repeat(32), CHALLENGE_ID);

    expect(consumeSocketChallenge(auth)).toBe(CHALLENGE_ID);
    expect(auth.isVerified).toBe(true);
    expect(auth.challengeNonce).toBe("");
    expect(auth.challengeId).toBe("");
    expect(isSocketChallengeBound(auth, "cd".repeat(32))).toBe(false);
  });
});

describe("verified socket registry", () => {
  test("synchronously deauthorizes and closes a replaced same-instance socket", () => {
    const clients = new Map<string, ReplaceableSocketAuthClient>();
    const oldSocket = replaceableSocket();
    const replacement = replaceableSocket();
    oldSocket.data.peerId = PEER_ID;
    oldSocket.data.publicKey = "ab".repeat(32);
    replacement.data.peerId = PEER_ID;
    replacement.data.publicKey = "ab".repeat(32);

    expect(registerVerifiedSocket(clients, oldSocket)).toBe(false);
    oldSocket.data.isVerified = true;
    replacement.data.isVerified = true;
    expect(registerVerifiedSocket(clients, oldSocket)).toBe(true);
    expect(isCurrentVerifiedSocket(clients, oldSocket)).toBe(true);
    expect(registerVerifiedSocket(clients, replacement)).toBe(true);
    expect(oldSocket.data.isVerified).toBe(false);
    expect(oldSocket.closeCalls).toBe(1);
    expect(isCurrentVerifiedSocket(clients, oldSocket)).toBe(false);
    expect(isCurrentVerifiedSocket(clients, replacement)).toBe(true);
    expect(unregisterSocketIfCurrent(clients, oldSocket)).toBe(false);
    expect(clients.get(PEER_ID)).toBe(replacement);
    expect(unregisterSocketIfCurrent(clients, replacement)).toBe(true);
    expect(clients.has(PEER_ID)).toBe(false);
  });

  /**
   * The client's signaling reconnect ladder retries every close except
   * codes 1003/1008/1010 chosen BY THE SERVER, which it treats as
   * permanent. A bare close() reaches the client as 1005 ("no status
   * received"), which the client deliberately retries -- otherwise the
   * reconnect fix itself would be undone. Before that reconnect ladder
   * existed, an evicted predecessor (a second tab, or a phrase-restored
   * second device reconnecting as the same identity) just went quiet. Now
   * a bare close here makes the evicted tab reconnect, evict whichever
   * socket displaced it, and the two sockets evict each other forever --
   * reintroducing the exact desync class this feature exists to fix, one
   * layer up. 1008 (policy violation) is in the client's permanent set, so
   * the evicted predecessor must be closed with it: "do not retry, another
   * session has taken over this identity" is exactly the right verdict for
   * a socket that was never invalid, only superseded.
   */
  test("eviction closes the predecessor with 1008 so it cannot retry into another eviction loop", () => {
    const clients = new Map<string, ReplaceableSocketAuthClient>();
    const predecessor = replaceableSocket();
    const successor = replaceableSocket();
    predecessor.data.peerId = PEER_ID;
    predecessor.data.publicKey = "ab".repeat(32);
    predecessor.data.isVerified = true;
    successor.data.peerId = PEER_ID;
    successor.data.publicKey = "ab".repeat(32);
    successor.data.isVerified = true;

    expect(registerVerifiedSocket(clients, predecessor)).toBe(true);
    expect(registerVerifiedSocket(clients, successor)).toBe(true);

    expect(predecessor.closeCalls).toBe(1);
    expect(predecessor.closeArgs).toEqual([
      { code: 1008, reason: expect.any(String) },
    ]);
    expect(predecessor.closeArgs[0]!.reason!.length).toBeGreaterThan(0);
    // The surviving socket must be completely untouched by the eviction.
    expect(successor.closeCalls).toBe(0);
    expect(successor.data.isVerified).toBe(true);
  });

  test("a failed commit closes the socket, registers nothing and has nothing to undo", async () => {
    const clients = new Map<string, ReplaceableSocketAuthClient>();
    const socket = replaceableSocket();
    socket.data.peerId = PEER_ID;
    socket.data.publicKey = "ab".repeat(32);
    socket.data.isVerified = true;
    const undone: unknown[] = [];

    expect(
      await activateVerifiedSocket(
        clients,
        socket,
        async () => false,
        async (commit) => {
          undone.push(commit);
        },
      ),
    ).toBe(false);
    expect(socket.data.isVerified).toBe(false);
    expect(socket.data.isAuthenticating).toBe(false);
    expect(socket.closeCalls).toBe(1);
    expect(clients.has(PEER_ID)).toBe(false);
    expect(undone).toEqual([]);
  });

  test("claim completion cannot activate a socket a later one replaced during the await", async () => {
    const clients = new Map<string, ReplaceableSocketAuthClient>();
    const displaced = replaceableSocket();
    const replacement = replaceableSocket();
    for (const socket of [displaced, replacement]) {
      socket.data.peerId = PEER_ID;
      socket.data.publicKey = "ab".repeat(32);
      socket.data.isVerified = true;
    }
    let resolveCommit!: (commit: { by: string }) => void;
    const displacedCommit = new Promise<{ by: string }>((resolve) => {
      resolveCommit = resolve;
    });
    const undone: unknown[] = [];

    const activation = activateVerifiedSocket(
      clients,
      displaced,
      () => displacedCommit,
      async (commit) => {
        undone.push(commit);
      },
    );
    // Proved and claiming: its pong is accepted, but it owns nothing yet.
    expect(clients.has(PEER_ID)).toBe(false);
    expect(displaced.data.isAuthenticating).toBe(true);
    expect(isCurrentProofOwnerSocket(clients, displaced)).toBe(true);
    expect(isCurrentVerifiedSocket(clients, displaced)).toBe(false);

    // A socket that began activating later commits first.
    expect(
      await activateVerifiedSocket(
        clients,
        replacement,
        async () => ({ by: "replacement" }),
        async () => {
          throw new Error("the current socket undoes nothing");
        },
      ),
    ).toEqual({ by: "replacement" });
    resolveCommit({ by: "displaced" });

    expect(await activation).toBe(false);
    expect(displaced.data.isVerified).toBe(false);
    expect(displaced.closeArgs).toEqual([
      { code: 1008, reason: "Replaced by a newer session for this identity" },
    ]);
    expect(isCurrentVerifiedSocket(clients, replacement)).toBe(true);
    expect(replacement.closeCalls).toBe(0);
    // What the displaced socket wrote is handed back to be taken back.
    expect(undone).toEqual([{ by: "displaced" }]);
  });

  test("only a successful exact-owner commit completes activation", async () => {
    const clients = new Map<string, ReplaceableSocketAuthClient>();
    const socket = replaceableSocket();
    socket.data.peerId = PEER_ID;
    socket.data.publicKey = "ab".repeat(32);
    socket.data.isVerified = true;

    expect(
      await activateVerifiedSocket(
        clients,
        socket,
        async () => ({ committed: true }),
        async () => {
          throw new Error("successful activation must not undo its commit");
        },
      ),
    ).toEqual({ committed: true });
    expect(socket.data.isAuthenticating).toBe(false);
    expect(isCurrentVerifiedSocket(clients, socket)).toBe(true);
    expect(socket.closeCalls).toBe(0);
  });

  test("a commit that lands after the socket closed is undone", async () => {
    const clients = new Map<string, ReplaceableSocketAuthClient>();
    const socket = replaceableSocket();
    socket.data.peerId = PEER_ID;
    socket.data.publicKey = "ab".repeat(32);
    socket.data.isVerified = true;
    let resolveCommit!: (commit: { late: true }) => void;
    const commit = new Promise<{ late: true }>((resolve) => {
      resolveCommit = resolve;
    });
    const undone: unknown[] = [];

    const activation = activateVerifiedSocket(
      clients,
      socket,
      () => commit,
      async (committed) => {
        undone.push(committed);
      },
    );
    // Models the WebSocket close winning the race with the commit.
    socket.readyState = 3;
    resolveCommit({ late: true });

    expect(await activation).toBe(false);
    expect(undone).toEqual([{ late: true }]);
    expect(clients.has(PEER_ID)).toBe(false);
  });
});
