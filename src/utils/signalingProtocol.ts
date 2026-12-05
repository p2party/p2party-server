/**
 * The one signaling protocol version this server speaks: protocol 8, door
 * mode (src/door/). There is no negotiation and no fallback.
 */
export const SIGNALING_PROTOCOL_VERSION = 8;
/**
 * The one path that accepts a WebSocket upgrade, in every worker (wsServer.ts),
 * and the one the operator directory publishes (roles.ts).
 */
export const SIGNALING_PATH = "/ws";
/**
 * The close-code contract's code for a build mismatch, which retrying on a
 * new socket cannot fix: the SDK's 1003 ("unsupported data"), which its
 * reconnect ladder treats as final. Defined here once; socketAuth.ts names it
 * MALFORMED_PROTOCOL_CLOSE_CODE for frames of the right version and the
 * wrong shape.
 */
export const BUILD_MISMATCH_CLOSE_CODE = 1003;
/**
 * The close for a frame whose `protocolVersion` is not SIGNALING_PROTOCOL_VERSION, or
 * that has none (only `pong` carries no version): the same build sends the
 * same version on every socket. The reason names only this server's version,
 * never a value the client sent.
 */
export const PROTOCOL_VERSION_MISMATCH_CLOSE_CODE = BUILD_MISMATCH_CLOSE_CODE;
export const PROTOCOL_VERSION_MISMATCH_REASON = `Unsupported signaling protocol version; this server speaks version ${String(SIGNALING_PROTOCOL_VERSION)}`;
/**
 * The largest frame Bun accepts and the inbound queue accounts for, in
 * characters. A protocol-8 frame is at most MAX_DOOR_MESSAGE_CHARS (64 KiB,
 * door/protocol.ts); the handler refuses anything longer. The socket budgets
 * of admission.ts and socketMessageQueue.ts are sized from this bound.
 */
export const MAX_SIGNALING_MESSAGE_CHARS = 512 * 1024;
/**
 * The size of a small frame in the inbound queue's budget
 * (socketMessageQueue.ts): 64 such frames may wait beside one of the largest.
 */
export const SMALL_FRAME_CHARS = 4096;
