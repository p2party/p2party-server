import { admissionLimits, SOCKET_LINGER_MS } from "./admission";

/**
 * Close code for a refusal caused by load: the contract's "overloaded", after
 * which the client backs off and retries.
 */
export const OVERLOADED_CLOSE_CODE = 1013;

/** The reason sent with OVERLOADED_CLOSE_CODE to a client that stopped reading. */
export const SOCKET_BACKLOG_CLOSE_REASON =
  "Client is not reading its signaling socket";

/** What a bounded send needs from a socket; Bun's ServerWebSocket has all of it. */
export interface BoundedSocket {
  readyState: number;
  getBufferedAmount(): number;
  send(data: string): number;
  close(code?: number, reason?: string): void;
}

/**
 * Sockets that held unsent bytes after their last send and have not drained
 * since. Bun keeps a closed socket's unsent bytes until the client reads them
 * or its close timeout ends the connection, which took 16 to 20 seconds in
 * measurement; see SOCKET_LINGER_MS.
 */
const backlogged = new WeakSet<object>();

/**
 * Send one server-originated frame without holding more than
 * MAX_SOCKET_BACKLOG_BYTES for the socket in user space.
 *
 * Bun keeps every byte the kernel has not taken. A client that stops reading
 * would otherwise make the server hold everything sent to it. Before queueing,
 * the frame's bytes are added to what is already buffered. A frame that would
 * pass the limit is not queued. The socket is closed as overloaded instead, so
 * its client backs off and reconnects once it reads again.
 *
 * Returns whether the frame was queued.
 */
export const sendBounded = (
  ws: BoundedSocket,
  payload: string,
  limit: number = admissionLimits.socketBacklogBytes,
): boolean => {
  if (ws.readyState !== 1) return false;
  if (ws.getBufferedAmount() + Buffer.byteLength(payload, "utf8") > limit) {
    backlogged.add(ws);
    ws.close(OVERLOADED_CLOSE_CODE, SOCKET_BACKLOG_CLOSE_REASON);
    return false;
  }
  // Bun returns 0 for a frame it dropped.
  const queued = ws.send(payload) !== 0;
  if (ws.getBufferedAmount() > 0) backlogged.add(ws);
  return queued;
};

/** Bun's `drain` event: the socket took what was queued for it. */
export const noteSocketDrained = (ws: BoundedSocket): void => {
  if (ws.getBufferedAmount() === 0) backlogged.delete(ws);
};

/**
 * Whether a socket that just closed may still hold unsent bytes in this
 * process: its admission lease is then released only after SOCKET_LINGER_MS,
 * so the bytes keep counting against its source and the socket table.
 */
export const mayLinger = (ws: object): boolean => backlogged.has(ws);
