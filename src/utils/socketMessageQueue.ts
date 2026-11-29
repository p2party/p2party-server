import { admissionLimits } from "./admission";
import { describeError } from "./logError";
import {
  MAX_ICE_CANDIDATE_CHARS,
  MAX_SIGNALING_MESSAGE_CHARS,
} from "./signalingProtocol";

export const MAX_QUEUED_MESSAGES_PER_SOCKET = 64;
/**
 * Bytes of inbound frames one socket may have queued, the frame in hand
 * included: 768 KiB. What one honest client needs is one frame at the
 * protocol's maximum, 512 KiB (MAX_SIGNALING_MESSAGE_CHARS of ASCII, the
 * largest SDP a description may carry), beside a full queue of frames at an
 * ICE candidate's maximum, 64 × 4 KiB. Every other frame an honest client
 * sends is smaller than a candidate's bound or rare (a `connection` with 64
 * labels is about 13 KB). A frame past it closes the socket with 1013.
 */
export const MAX_QUEUED_MESSAGE_BYTES_PER_SOCKET =
  MAX_SIGNALING_MESSAGE_CHARS +
  MAX_QUEUED_MESSAGES_PER_SOCKET * MAX_ICE_CANDIDATE_CHARS;
/**
 * How long a socket the process-wide inbound budget stopped reading may stay
 * stopped before it is closed with 1013: two pings' worth. A stall of the
 * database longer than this is not one a socket's queue should wait out.
 */
export const INBOUND_PAUSE_GRACE_MS = 10_000;
/** The reason sent with 1013 to a socket closed past that grace. */
export const INBOUND_OVERLOAD_CLOSE_REASON =
  "Signaling server is not reading new frames";

/**
 * What Bun hands a websocket `message` handler (a string or a Buffer). Bun's
 * own ArrayBufferView, a typed array or DataView, is what its `send` and
 * `publish` accept; the DOM interface of the same name is wider.
 */
export type SocketMessage = string | Bun.ArrayBufferView;

export interface SocketMessageQueueState {
  messageQueue?: SocketMessage[];
  messageQueueBytes?: number;
  messageDrain?: Promise<void>;
  messageQueueClosed?: boolean;
}

interface QueuedSocket {
  data: SocketMessageQueueState;
  readyState: number;
  close: (code?: number, reason?: string) => unknown;
  /** Stop and restart reading the socket (Bun's ServerWebSocket has both). */
  pause?: () => void;
  resume?: () => void;
}

const messageBytes = (message: SocketMessage): number =>
  typeof message === "string"
    ? Buffer.byteLength(message, "utf8")
    : message.byteLength;

/** The timer functions the inbound budget's grace uses; injectable for tests. */
export interface InboundTimers {
  setTimeout: (run: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

/**
 * The process-wide budget of queued inbound bytes, beside the per-socket
 * bound: every socket's queued frames together.
 *
 * Who is stopped is decided by who holds the bytes, not by whose frame
 * happened to cross the limit. While the total is over `limit`, the fair
 * share is `limit` divided by the number of sockets with bytes queued, and
 * every socket holding more than that share stops being read: its client
 * meets TCP backpressure and sends no more into this process. A socket at or
 * below its share is never stopped or closed by this budget (its own
 * MAX_QUEUED_MESSAGE_BYTES_PER_SOCKET still applies). Every stopped socket
 * is read again once the total is back to half the limit. When a stopped
 * socket's INBOUND_PAUSE_GRACE_MS ends, it is closed with 1013, which the
 * client retries, only if the total is still over the limit and the socket
 * still over its share; otherwise it is read again.
 *
 * With n sockets holding bytes the share is limit / n, so a socket under it
 * holds under 1/n of the budget: 8 flooders that fill a 128 MiB budget are
 * stopped at 16 MiB each, and an honest socket with a few KiB queued beside
 * them is not. What one source can hold is bounded by how many sockets it
 * may open, MAX_CONNECTIONS_PER_IP (32 an address), and the shares of
 * MAX_SHARE_PERCENT_PER_AGGREGATE and MAX_SHARE_PERCENT_PER_COARSE_PREFIX
 * (85 and 255 sockets an origin pool): at most that many sockets at 768 KiB
 * each, 24 MiB from one address, 64 MiB from one /24 or /48 and 191 MiB from
 * one /16 or /32, of which everything over each socket's share is stopped
 * and, past the grace, closed. The cost to honest sockets: with every socket
 * of a full table holding bytes the share is 128 MiB / 1700, 77 KiB, so an
 * honest socket that queued more than that in a stall (a large description)
 * may be stopped too, and is closed only if it is still over its share when
 * its grace ends.
 */
export const createInboundBudget = (
  limit: number,
  timers: InboundTimers = {
    setTimeout: (run, ms) => setTimeout(run, ms),
    clearTimeout: (handle) => {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
  },
) => {
  let total = 0;
  /** Bytes queued by each socket that has any. */
  const holders = new Map<QueuedSocket, number>();
  /** Stopped sockets, in the order they were stopped, with their grace timers. */
  const paused = new Map<QueuedSocket, unknown>();
  const share = () => limit / Math.max(1, holders.size);
  const overShare = (ws: QueuedSocket) =>
    total > limit && (holders.get(ws) ?? 0) > share();
  const release = (ws: QueuedSocket) => {
    if (!paused.has(ws)) return;
    timers.clearTimeout(paused.get(ws));
    paused.delete(ws);
  };
  const resume = (ws: QueuedSocket) => {
    release(ws);
    if (ws.readyState === 1) ws.resume?.();
  };
  /** Stop every socket over its share that is not stopped already. */
  const stopOverShare = () => {
    if (total <= limit) return;
    for (const ws of holders.keys()) {
      if (paused.has(ws) || !ws.pause || !overShare(ws)) continue;
      ws.pause();
      paused.set(
        ws,
        timers.setTimeout(() => {
          if (!paused.has(ws)) return;
          if (!overShare(ws)) {
            resume(ws);
            return;
          }
          release(ws);
          closeSocketMessageQueue(ws, budget);
          ws.close(1013, INBOUND_OVERLOAD_CLOSE_REASON);
        }, INBOUND_PAUSE_GRACE_MS),
      );
    }
  };
  const budget = {
    get total() {
      return total;
    },
    get paused() {
      return paused.size;
    },
    limit,
    /** Count a queued frame of `ws`; stop the sockets over their share if the total passes the limit. */
    add(ws: QueuedSocket, bytes: number) {
      total += bytes;
      holders.set(ws, (holders.get(ws) ?? 0) + bytes);
      stopOverShare();
    },
    /** A queued frame of `ws` was handled or dropped; read stopped sockets again once there is room. */
    remove(ws: QueuedSocket, bytes: number) {
      const held = Math.min(holders.get(ws) ?? 0, bytes);
      total = Math.max(0, total - held);
      if ((holders.get(ws) ?? 0) - held > 0)
        holders.set(ws, holders.get(ws)! - held);
      else holders.delete(ws);
      if (total > limit / 2) return;
      for (const stopped of [...paused.keys()]) resume(stopped);
    },
    /** A socket's queue was closed: it is no longer stopped or counted. */
    forget(ws: QueuedSocket) {
      release(ws);
      const held = holders.get(ws) ?? 0;
      total = Math.max(0, total - held);
      holders.delete(ws);
    },
  };
  return budget;
};

export type InboundBudget = ReturnType<typeof createInboundBudget>;

/** This process's budget: MAX_QUEUED_INBOUND_BYTES (admission.ts). */
export const inboundBudget: InboundBudget = createInboundBudget(
  admissionLimits.queuedInboundBytes,
);

export const closeSocketMessageQueue = (
  ws: QueuedSocket,
  budget: InboundBudget = inboundBudget,
): void => {
  ws.data.messageQueueClosed = true;
  ws.data.messageQueue?.splice(0);
  budget.forget(ws);
  ws.data.messageQueueBytes = 0;
};

/**
 * Serialize async signaling handlers per socket.
 *
 * Bun documents that `message` may return a Promise, but does not promise that
 * later callbacks wait for it. The queue therefore owns ordering explicitly.
 * It is bounded so a client cannot turn one slow database operation into
 * unbounded retained messages.
 */
export const enqueueSocketMessage = <Socket extends QueuedSocket>(
  ws: Socket,
  message: SocketMessage,
  handle: (ws: Socket, message: SocketMessage) => Promise<void>,
  budget: InboundBudget = inboundBudget,
): Promise<void> => {
  if (ws.data.messageQueueClosed) return Promise.resolve();

  const queue = (ws.data.messageQueue ??= []);
  const weight = messageBytes(message);
  const queuedBytes = ws.data.messageQueueBytes ?? 0;
  if (
    queue.length >= MAX_QUEUED_MESSAGES_PER_SOCKET ||
    weight > MAX_QUEUED_MESSAGE_BYTES_PER_SOCKET - queuedBytes
  ) {
    closeSocketMessageQueue(ws, budget);
    ws.close(1013, "Signaling queue overloaded");
    return ws.data.messageDrain ?? Promise.resolve();
  }
  queue.push(message);
  ws.data.messageQueueBytes = queuedBytes + weight;
  budget.add(ws, weight);

  if (ws.data.messageDrain) return ws.data.messageDrain;

  const drain = (async () => {
    try {
      while (!ws.data.messageQueueClosed && queue.length > 0) {
        // Keep the in-flight frame in both bounds until its handler releases
        // the reference. Otherwise one maximum-size active frame could sit on
        // top of the advertised 2 MiB queue budget.
        const next = queue[0]!;
        await handle(ws, next);
        if (queue[0] === next) {
          queue.shift();
          const bytes = messageBytes(next);
          ws.data.messageQueueBytes = Math.max(
            0,
            (ws.data.messageQueueBytes ?? 0) - bytes,
          );
          budget.remove(ws, bytes);
        }
        if (ws.readyState !== 1) {
          closeSocketMessageQueue(ws, budget);
          break;
        }
      }
    } catch (error) {
      console.error(
        "p2party: signaling queue failed closed",
        describeError(error),
      );
      closeSocketMessageQueue(ws, budget);
      ws.close(1011, "Signaling handler failed");
    } finally {
      ws.data.messageDrain = undefined;
    }
  })();

  ws.data.messageDrain = drain;
  return drain;
};
