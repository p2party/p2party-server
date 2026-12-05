import { existsSync, readdirSync, statSync, unlinkSync, watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { join } from "node:path";

import type { Socket, UnixSocketListener } from "bun";

import type { DoorSiblingMessage } from "./door/registry";

/**
 * The messages siblings exchange. Every one names its target peer; none
 * carries anything a PendingSignal row does not.
 *
 *   ["hello", serverId]                the writer's server id, first on a link
 *   ["d", peer, payload]               a frame for the peer's current socket
 *   ["r", peer, room, generation, payload]
 *                                      a relayed frame whose sender is a
 *                                      verified member of `room`; deliver
 *                                      only if the peer is too
 *   ["e", peer, generation]            close that socket: replaced elsewhere
 *   ["h", peer, generation]            the writer now holds the peer's socket
 *   ["g", peer, generation]            the writer no longer holds it
 *
 * and door mode's messages (door/registry.ts, DoorSiblingMessage): the
 * doors and graces each process holds, and knocks and their frames for a
 * door held by another process. Those name a locator or a knock id, never a
 * peer, and nothing of them is written anywhere.
 */
export type SiblingMessage =
  | ["hello", string]
  | ["d", string, string]
  | ["r", string, string, string, string]
  | ["e", string, string]
  | ["h", string, string]
  | ["g", string, string]
  | DoorSiblingMessage;

export interface SiblingHandlers {
  /** A message from the sibling `from`. */
  message(from: string, message: SiblingMessage): void;
  /** The link from `from` closed: what it announced no longer holds. */
  lost(from: string): void;
  /** This process's current sockets, announced first on every new link. */
  presence(): Iterable<readonly [peer: string, generation: string]>;
  /** Further state announced after them: the doors this process holds. */
  announcements?(): Iterable<SiblingMessage>;
}

/** A server id as SERVER_ID writes it: a lowercase UUID. */
const SERVER_ID_FILE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.sock$/;
/** Bytes one link may hold unsent before senders fall back to PostgreSQL. */
export const SIBLING_LINK_MAX_QUEUED_BYTES = 32 * 1024 * 1024;
/** The longest line a link accepts: a relayed description is under 1 MiB. */
const MAX_LINE_CHARS = 4 * 1024 * 1024;
const RESCAN_MS = 2_000;
/** How long a socket file may refuse connections before it is removed. */
const STALE_SOCKET_MS = 10_000;
const RETRY_MIN_MS = 50;
const RETRY_MAX_MS = 2_000;

interface Outbound {
  serverId: string;
  socket?: Socket<undefined>;
  open: boolean;
  /** Lines waiting for the next flush. */
  lines: string[];
  queuedBytes: number;
  flushing: boolean;
  /** Bytes the kernel did not take yet, written again on drain. */
  backlog?: Uint8Array;
  retry?: ReturnType<typeof setTimeout>;
  delay: number;
}

interface Inbound {
  from?: string;
  rest: string;
  decoder: TextDecoder;
}

/**
 * The links between the signaling processes of one host: each listens on
 * `<dir>/<SERVER_ID>.sock` and keeps one connection to every other socket
 * file in the directory, written only by it, so messages from one process
 * to another arrive in the order they were sent. Newline-delimited JSON;
 * the writes of one event-loop turn go out as one write.
 *
 * It is the same program on both ends; the directory (systemd's
 * RuntimeDirectory, mode 0700) is the trust boundary. A sibling is
 * whatever process owns a socket file there. A file whose listener is gone
 * (its process died) refuses connections and is removed.
 */
export class SiblingMesh {
  private listener?: UnixSocketListener<Inbound>;
  private readonly links = new Map<string, Outbound>();
  /** Server ids with no socket file here: instances on other hosts. */
  private readonly remote = new Set<string>();
  /** Open links from each sibling to this process, by its server id. */
  private readonly inbound = new Map<string, number>();
  private watcher?: FSWatcher;
  private rescan?: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(
    readonly dir: string,
    readonly self: string,
    private readonly handlers: SiblingHandlers,
  ) {}

  get path(): string {
    return join(this.dir, `${this.self}.sock`);
  }

  /** Listen, then connect to every sibling already there. */
  start(): void {
    const path = this.path;
    if (existsSync(path)) unlinkSync(path);
    this.listener = Bun.listen<Inbound>({
      unix: path,
      socket: {
        open: (socket) => {
          socket.data = { rest: "", decoder: new TextDecoder() };
        },
        data: (socket, chunk) => {
          this.receive(socket, chunk);
        },
        close: (socket) => {
          const from = socket.data?.from;
          if (!from) return;
          const open = (this.inbound.get(from) ?? 1) - 1;
          if (open > 0) this.inbound.set(from, open);
          else this.inbound.delete(from);
          this.handlers.lost(from);
        },
        error: (socket) => {
          socket.end();
        },
      },
    });
    this.scan();
    try {
      this.watcher = watch(this.dir, () => {
        this.scan();
      });
    } catch {
      // The periodic rescan finds siblings all the same.
    }
    this.rescan = setInterval(() => {
      this.scan();
    }, RESCAN_MS);
    this.rescan.unref();
  }

  /** Whether `serverId` is a sibling with an open link from this process. */
  linked(serverId: string): boolean {
    return this.links.get(serverId)?.open === true;
  }

  /**
   * Whether this process's link to `serverId` is open and `serverId`'s link
   * to this process is too: what one sends the other arrives over a link.
   */
  linkedBothWays(serverId: string): boolean {
    return this.linked(serverId) && (this.inbound.get(serverId) ?? 0) > 0;
  }

  /**
   * Queue `message` for the sibling `serverId`; false when there is no open
   * link to it or its link holds SIBLING_LINK_MAX_QUEUED_BYTES unsent, and
   * the caller takes the PostgreSQL path instead.
   */
  send(serverId: string, message: SiblingMessage): boolean {
    const link = this.links.get(serverId);
    if (link?.open) return this.enqueue(link, message);
    // A server id this process has not met: a sibling that started since the
    // last scan, or an instance on another host. A sibling creates its file
    // before it claims any peer, so a claim naming an id with no file here
    // names another host, for good.
    if (!link && !this.remote.has(serverId)) {
      if (existsSync(join(this.dir, `${serverId}.sock`)))
        this.connect(serverId);
      else {
        if (this.remote.size >= 4096) this.remote.clear();
        this.remote.add(serverId);
      }
    }
    return false;
  }

  /** Queue `message` for every sibling with an open link. */
  broadcast(message: SiblingMessage): void {
    for (const link of this.links.values())
      if (link.open) this.enqueue(link, message);
  }

  stop(): void {
    this.stopped = true;
    this.watcher?.close();
    if (this.rescan) clearInterval(this.rescan);
    for (const link of this.links.values()) {
      if (link.retry) clearTimeout(link.retry);
      link.socket?.end();
    }
    this.links.clear();
    this.listener?.stop(true);
    try {
      unlinkSync(this.path);
    } catch {
      // Already gone.
    }
  }

  private scan(): void {
    if (this.stopped) return;
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      const id = SERVER_ID_FILE.exec(name)?.[1];
      if (id && id !== this.self && !this.links.has(id)) this.connect(id);
    }
  }

  private connect(serverId: string): void {
    if (this.stopped) return;
    let link = this.links.get(serverId);
    if (!link) {
      link = {
        serverId,
        open: false,
        lines: [],
        queuedBytes: 0,
        flushing: false,
        delay: RETRY_MIN_MS,
      };
      this.links.set(serverId, link);
    }
    const current = link;
    const path = join(this.dir, `${serverId}.sock`);
    void Bun.connect({
      unix: path,
      socket: {
        open: (socket) => {
          if (this.stopped || this.links.get(serverId) !== current) {
            socket.end();
            return;
          }
          current.socket = socket;
          current.open = true;
          current.delay = RETRY_MIN_MS;
          current.lines = [];
          current.queuedBytes = 0;
          current.backlog = undefined;
          // Who this is, then what it holds, before anything else it sends.
          this.enqueue(current, ["hello", this.self]);
          for (const [peer, generation] of this.handlers.presence())
            this.enqueue(current, ["h", peer, generation]);
          for (const message of this.handlers.announcements?.() ?? [])
            this.enqueue(current, message);
        },
        drain: () => {
          this.flush(current);
        },
        data: () => {},
        close: () => {
          this.closed(current);
        },
        error: () => {
          this.closed(current);
        },
        connectError: (_socket, error) => {
          const code = (error as { code?: string }).code;
          // No listener behind the file. A sibling's file exists from its
          // bind until its listen, a moment in which a connection is refused
          // too, and the directory watch fires within it; only a file that has
          // refused connections for STALE_SOCKET_MS belongs to a process that
          // is gone.
          if (code === "ECONNREFUSED")
            try {
              if (Date.now() - statSync(path).mtimeMs > STALE_SOCKET_MS)
                unlinkSync(path);
            } catch {
              // Removed already.
            }
          // Not a socket at all: nothing to link to.
          if (code === "ENOTSOCK" && this.links.get(serverId) === current) {
            this.links.delete(serverId);
            this.remote.add(serverId);
            return;
          }
          this.closed(current);
        },
      },
    }).catch(() => undefined);
  }

  private closed(link: Outbound): void {
    link.open = false;
    link.socket = undefined;
    link.lines = [];
    link.queuedBytes = 0;
    link.backlog = undefined;
    if (this.stopped || this.links.get(link.serverId) !== link || link.retry)
      return;
    if (!existsSync(join(this.dir, `${link.serverId}.sock`))) {
      this.links.delete(link.serverId);
      return;
    }
    const wait = link.delay;
    link.delay = Math.min(RETRY_MAX_MS, link.delay * 2);
    link.retry = setTimeout(() => {
      link.retry = undefined;
      if (!this.stopped && this.links.get(link.serverId) === link)
        this.connect(link.serverId);
    }, wait);
    link.retry.unref();
  }

  private enqueue(link: Outbound, message: SiblingMessage): boolean {
    if (link.queuedBytes > SIBLING_LINK_MAX_QUEUED_BYTES) return false;
    const line = JSON.stringify(message) + "\n";
    link.lines.push(line);
    link.queuedBytes += line.length;
    if (!link.flushing) {
      link.flushing = true;
      queueMicrotask(() => {
        link.flushing = false;
        this.flush(link);
      });
    }
    return true;
  }

  private flush(link: Outbound): void {
    const socket = link.socket;
    if (!socket || !link.open) return;
    if (link.backlog) {
      const written = socket.write(link.backlog);
      if (written < link.backlog.length) {
        link.backlog = link.backlog.subarray(Math.max(0, written));
        return;
      }
      link.backlog = undefined;
    }
    if (link.lines.length === 0) return;
    const bytes = Buffer.from(link.lines.join(""));
    link.lines = [];
    link.queuedBytes = 0;
    const written = socket.write(bytes);
    if (written < bytes.length) {
      link.backlog = bytes.subarray(Math.max(0, written));
      link.queuedBytes = link.backlog.length;
    }
  }

  private receive(socket: Socket<Inbound>, chunk: Uint8Array): void {
    const state = socket.data;
    state.rest += state.decoder.decode(chunk, { stream: true });
    let start = 0;
    for (;;) {
      const end = state.rest.indexOf("\n", start);
      if (end < 0) break;
      const line = state.rest.slice(start, end);
      start = end + 1;
      let message: SiblingMessage;
      try {
        message = JSON.parse(line) as SiblingMessage;
      } catch {
        socket.end();
        return;
      }
      if (message[0] === "hello") {
        if (!state.from)
          this.inbound.set(message[1], (this.inbound.get(message[1]) ?? 0) + 1);
        state.from = message[1];
        continue;
      }
      if (state.from) this.handlers.message(state.from, message);
    }
    state.rest = state.rest.slice(start);
    if (state.rest.length > MAX_LINE_CHARS) socket.end();
  }
}
