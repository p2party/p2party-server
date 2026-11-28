import { describe, expect, test } from "bun:test";

import {
  AdmissionController,
  admissionLimits,
  EVICTED_CLOSE_REASON,
  type AdmissionLease,
} from "../../src/utils/admission";

/**
 * A socket as admission sees it, with what Bun does to its unsent bytes, as
 * measured: terminate() on an open socket frees them at once; close() keeps
 * them until Bun's close timeout (the linger), and terminate() after close()
 * frees nothing.
 */
class FakeSocket {
  open = true;
  freed = false;
  closes: { code: number; reason: string }[] = [];
  terminated = false;
  constructor(
    readonly name: string,
    readonly lease: AdmissionLease,
    readonly holdsBytes: boolean,
  ) {}
  close(code: number, reason: string) {
    this.closes.push({ code, reason });
    this.open = false;
  }
  terminate() {
    this.terminated = true;
    if (this.open) this.freed = true;
    this.open = false;
  }
  /** Bun's close timeout ended the connection. */
  release() {
    if (!this.open) this.freed = true;
  }
  /** What the server's close handler tells admission. */
  closeHandler() {
    (this.lease as { closed?: (holdsBytes: boolean) => void }).closed?.(
      this.holdsBytes,
    );
  }
  /** Bytes this socket may hold that nothing has freed. */
  get holding() {
    return this.holdsBytes && !this.freed;
  }
}

const fixture = (limits: Partial<typeof admissionLimits> = {}) => {
  const lingers: (() => void)[] = [];
  const guard = new AdmissionController(
    {
      ...admissionLimits,
      connections: 4,
      connectionsPerIp: 1,
      aggregateSharePercent: 100,
      coarseSharePercent: 100,
      unauthenticatedSharePercent: 100,
      lingeringSharePercent: 25,
      ...limits,
    },
    () => 100000,
    (release) => lingers.push(release),
  );
  const sockets: FakeSocket[] = [];
  const open = (ip: string, name: string, holdsBytes = true) => {
    const lease = guard.reserve(ip);
    if (!lease) return undefined;
    const socket = new FakeSocket(name, lease, holdsBytes);
    (
      lease.attach as unknown as (
        close: (code: number, reason: string) => void,
        holdsBytes: () => boolean,
        terminate: () => void,
        isOpen: () => boolean,
      ) => void
    )(
      (code, reason) => socket.close(code, reason),
      () => socket.holdsBytes,
      () => socket.terminate(),
      () => socket.open,
    );
    expect(lease.authenticate(name)).toBe(true);
    lease.current();
    sockets.push(socket);
    return socket;
  };
  /** The documented bound: MAX_CONNECTIONS + the lingering share. */
  const bound = 4 + 1;
  const holding = () => sockets.filter((s) => s.holding).length;
  const checkBound = () => {
    expect(holding()).toBeLessThanOrEqual(bound);
    const counted = (guard as unknown as { byteHolders?: number }).byteHolders;
    if (counted !== undefined) {
      expect(counted).toBeGreaterThanOrEqual(holding());
      expect(counted).toBeLessThanOrEqual(bound);
    }
  };
  /** Bun's close timeout passes: lingering bytes are freed, then counted free. */
  const lingerEnds = () => {
    for (const s of sockets) s.release();
    for (const release of lingers.splice(0)) release();
  };
  return { guard, open, sockets, checkBound, lingerEnds, lingers };
};

describe("bytes a socket may hold stay counted until they are freed", () => {
  test("evicting a socket whose close handler already ran, with the lingering share full", () => {
    const f = fixture();
    const s1 = f.open("198.51.0.1", "s1")!;
    const s2 = f.open("198.51.1.1", "s2")!;
    f.open("198.51.2.1", "s3");
    f.open("198.51.3.1", "s4");
    f.checkBound();
    // A newcomer evicts s1, an open socket with bytes: the share is now full.
    f.open("203.0.113.1", "n1");
    expect(s1.closes).toEqual([{ code: 1013, reason: EVICTED_CLOSE_REASON }]);
    f.checkBound();
    // s2 stops reading and is closed for its backlog; its close handler runs.
    s2.close(1013, "Client is not reading its signaling socket");
    s2.closeHandler();
    f.checkBound();
    // Another newcomer: s2 is the longest idle, but evicting it now could
    // free nothing.
    f.open("203.0.114.1", "n2");
    f.checkBound();
    // A replacement from s2's address is not admitted beyond its limit of one
    // while s2's bytes may be held.
    expect(f.guard.reserve("198.51.1.1")).toBeUndefined();
    expect(f.guard.lastRefusal).toBe("source");
    f.checkBound();
    // Once Bun lets the bytes go, the address is free again.
    f.lingerEnds();
    f.checkBound();
    expect(f.open("198.51.1.1", "s2-again")).toBeDefined();
    f.checkBound();
  });

  test("a normal close without bytes gives up seat and source at once", () => {
    const f = fixture();
    const s = f.open("198.51.0.1", "s", false)!;
    s.close(1000, "");
    s.closeHandler();
    expect(f.open("198.51.0.1", "again", false)).toBeDefined();
    expect(f.lingers).toHaveLength(0);
  });

  test("a socket closed with bytes keeps seat and source until the linger and is never evicted", () => {
    const f = fixture({ connections: 2 });
    const closed = f.open("198.51.0.1", "closed")!;
    const idle = f.open("198.51.1.1", "idle")!;
    closed.close(1013, "Client is not reading its signaling socket");
    closed.closeHandler();
    // The table is full: the newcomer evicts the open socket, not the
    // closed one, although that one is the longer idle.
    f.open("203.0.113.1", "newcomer");
    expect(idle.terminated || idle.closes.length > 0).toBe(true);
    expect(closed.terminated).toBe(false);
    f.checkBound();
    expect(f.guard.reserve("198.51.0.1")).toBeUndefined();
    f.lingerEnds();
    expect(f.guard.reserve("198.51.0.1")).toBeDefined();
  });

  test("an evicted open socket inside the share frees its seat at once and its source at the linger; past the share it is terminated", () => {
    const f = fixture();
    const sockets = ["a", "b", "c", "d"].map((name, i) =>
      f.open(`198.51.${i}.1`, name)!,
    );
    f.open("203.0.113.1", "n1");
    // Inside the share: closed with 1013, still counted against its address.
    expect(sockets[0]!.closes).toEqual([
      { code: 1013, reason: EVICTED_CLOSE_REASON },
    ]);
    expect(sockets[0]!.terminated).toBe(false);
    expect(f.guard.reserve("198.51.0.1")).toBeUndefined();
    // Past the share: terminated, which frees its bytes, so nothing is held.
    f.open("203.0.114.1", "n2");
    expect(sockets[1]!.terminated).toBe(true);
    expect(sockets[1]!.freed).toBe(true);
    f.checkBound();
    expect(f.open("198.51.1.1", "b-again")).toBeDefined();
    f.checkBound();
  });

  test("a socket that closed but whose close handler has not run is skipped by eviction", () => {
    const f = fixture({ connections: 2 });
    const closing = f.open("198.51.0.1", "closing")!;
    const idle = f.open("198.51.1.1", "idle")!;
    closing.close(1000, "");
    f.open("203.0.113.1", "newcomer");
    expect(closing.terminated).toBe(false);
    expect(idle.closes.length > 0 || idle.terminated).toBe(true);
    // Its handler runs later and settles it.
    closing.closeHandler();
    f.checkBound();
  });

  test("a socket evicted before its close handler runs is not released twice", () => {
    const f = fixture({ connections: 1, lingeringSharePercent: 100 });
    const s = f.open("198.51.0.1", "s")!;
    f.open("203.0.113.1", "newcomer");
    s.closeHandler();
    s.lease.release();
    f.lingerEnds();
    // One seat, held by the newcomer: a second newcomer still evicts it,
    // and the counts never went negative or double-freed s's source.
    expect(f.open("198.18.0.1", "second")).toBeDefined();
    expect(f.open("198.51.0.1", "s-again")).toBeDefined();
  });
});
