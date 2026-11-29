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
 * bound: every socket's queued frames together. A frame that brings the
 * total past `limit` is still queued (its bytes are already in memory), but
 * its socket stops being read, so its client meets TCP backpressure and
 * sends no more into this process. Once the total is back to half the
 * limit, every stopped socket is read again, oldest stop first. A socket
 * still stopped after INBOUND_PAUSE_GRACE_MS is closed with 1013, which the
 * client retries.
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
  /** Stopped sockets, in the order they were stopped, with their grace timers. */
  const paused = new Map<QueuedSocket, unknown>();
  const release = (ws: QueuedSocket) => {
    const timer = paused.get(ws);
    if (timer === undefined && !paused.has(ws)) return;
    timers.clearTimeout(timer);
    paused.delete(ws);
  };
  const budget = {
    get total() {
      return total;
    },
    get paused() {
      return paused.size;
    },
    limit,
    /** Count a queued frame; stop reading its socket if the total passes the limit. */
    add(ws: QueuedSocket, bytes: number) {
      total += bytes;
      if (total <= limit || paused.has(ws) || !ws.pause) return;
      ws.pause();
      paused.set(
        ws,
        timers.setTimeout(() => {
          if (!paused.has(ws)) return;
          paused.delete(ws);
          closeSocketMessageQueue(ws, budget);
          ws.close(1013, INBOUND_OVERLOAD_CLOSE_REASON);
        }, INBOUND_PAUSE_GRACE_MS),
      );
    },
    /** A queued frame was handled or dropped; read stopped sockets again once there is room. */
    remove(bytes: number) {
      total = Math.max(0, total - bytes);
      if (total > limit / 2) return;
      for (const ws of [...paused.keys()]) {
        release(ws);
        if (ws.readyState === 1) ws.resume?.();
      }
    },
    /** A socket's queue was closed: it is no longer stopped or counted. */
    forget(ws: QueuedSocket) {
      release(ws);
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
  budget.remove(ws.data.messageQueueBytes ?? 0);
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
          budget.remove(bytes);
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
