/** The one signaling protocol version this server speaks; there is no negotiation. */
export const SIGNALING_PROTOCOL_VERSION = 7;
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
export const MAX_SIGNALING_MESSAGE_CHARS = 512 * 1024;
export const MAX_SDP_CHARS = 256 * 1024;
export const MAX_ICE_CANDIDATE_CHARS = 4096;
export const MAX_ICE_FIELD_CHARS = 256;
export const MAX_DATA_CHANNEL_LABELS = 64;
export const MAX_DATA_CHANNEL_LABEL_CHARS = 193;

export const isSupportedProtocol = (
  value: unknown,
): value is typeof SIGNALING_PROTOCOL_VERSION =>
  value === SIGNALING_PROTOCOL_VERSION;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** A session description exactly as the relay forwards it. */
export interface RelayedDescription {
  type: "offer" | "answer" | "pranswer" | "rollback";
  sdp: string;
}

/** An ICE candidate exactly as the relay forwards it. */
export interface RelayedCandidate {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

/** The keys an RTCIceCandidate's JSON has; any of the last three may be absent. */
const CANDIDATE_KEYS = [
  "candidate",
  "sdpMid",
  "sdpMLineIndex",
  "usernameFragment",
] as const;

const isBoundedField = (value: unknown): value is string | null | undefined =>
  value == null ||
  (typeof value === "string" && value.length <= MAX_ICE_FIELD_CHARS);

/**
 * The description a relay forwards, rebuilt from its validated fields: an
 * RTCSessionDescription's JSON, `{type, sdp}`, and nothing else. Undefined for
 * an object with any other own key (`__proto__` included, which JSON.parse
 * makes an own key) or a value outside the SDK's protocol-v7 bounds, so the
 * server never forwards a value it did not check or the receiving SDK cannot
 * admit, and MAX_SDP_CHARS bounds what is forwarded.
 */
export const relayedDescription = (
  value: unknown,
): RelayedDescription | undefined => {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  const { type, sdp } = value;
  if (
    keys.length !== 2 ||
    !keys.includes("type") ||
    !keys.includes("sdp") ||
    (type !== "offer" &&
      type !== "answer" &&
      type !== "pranswer" &&
      type !== "rollback") ||
    typeof sdp !== "string" ||
    sdp.length > MAX_SDP_CHARS
  )
    return undefined;
  return { type, sdp };
};

/**
 * The candidate a relay forwards, rebuilt from its validated fields: an
 * RTCIceCandidate's JSON, of which only `candidate` is required. Undefined for
 * any other own key or a value outside the bounds; `sdpMLineIndex` is an
 * unsigned 16-bit integer, as WebRTC defines it. Absent fields stay absent.
 */
export const relayedCandidate = (
  value: unknown,
): RelayedCandidate | undefined => {
  if (!isRecord(value)) return undefined;
  if (
    !Object.keys(value).every((key) =>
      (CANDIDATE_KEYS as readonly string[]).includes(key),
    )
  )
    return undefined;
  const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = value;
  if (
    typeof candidate !== "string" ||
    candidate.length > MAX_ICE_CANDIDATE_CHARS ||
    !isBoundedField(sdpMid) ||
    !isBoundedField(usernameFragment) ||
    !(
      sdpMLineIndex == null ||
      (Number.isInteger(sdpMLineIndex) &&
        (sdpMLineIndex as number) >= 0 &&
        (sdpMLineIndex as number) <= 65535)
    )
  )
    return undefined;
  const relayed: RelayedCandidate = { candidate };
  if ("sdpMid" in value) relayed.sdpMid = sdpMid;
  if ("sdpMLineIndex" in value)
    relayed.sdpMLineIndex = sdpMLineIndex as number | null;
  if ("usernameFragment" in value) relayed.usernameFragment = usernameFragment;
  return relayed;
};

export const areBoundedLabels = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length <= MAX_DATA_CHANNEL_LABELS &&
  value.every(
    (label) =>
      typeof label === "string" &&
      label.length > 0 &&
      label.length <= MAX_DATA_CHANNEL_LABEL_CHARS,
  );
