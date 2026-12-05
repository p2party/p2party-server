/**
 * Signaling protocol 8: the words-and-PIN door of a one room
 * (research/plans/2026-12-02/08-one-room-spec.md, sections 2 and 3).
 *
 * A member that holds a room's door registers the room's locator with
 * `doorOpen`; an arrival that typed the words knocks with `doorKnock`, and
 * the server relays the PIN handshake between the two sockets as opaque
 * `doorFrame`s until one end sends `doorEnd`. Login, `ping`, `pong` and the
 * relay frames keep their protocol-7 shapes with `protocolVersion: 8`.
 *
 * Every byte field is unpadded base64url; the locator alone is 128 hex
 * digits, as the room index has always sent it. Nothing here is written to
 * PostgreSQL or a log: the door state lives in the memory of the worker that
 * holds the socket (registry.ts).
 */
import { isUUID } from "../utils/formats";
import { isRoomLocator } from "../utils/roomIdentifier";

/** The protocol version of door mode. */
export const DOOR_PROTOCOL_VERSION = 8;

/**
 * Until the site's cutover, a socket opened on `/ws?protocol=8` speaks
 * protocol 8 and any other speaks 7; the first frame the server sends
 * (`authChallenge`) already carries the socket's version.
 */
export const DOOR_PROTOCOL_QUERY = "protocol";

/** The fixed bounds of door mode (spec sections 2.2, 2.3 and 3.3). */
export const DOOR_LIMITS = Object.freeze({
  /** Doors one socket may hold at once. */
  doorsPerSocket: 16,
  /** How long a door's key is kept after its holder's socket closes. */
  graceMs: 120_000,
  /** How long a knock may last, from the knock to its end. */
  knockMs: 60_000,
  /** Bytes one `doorFrame` may carry, decoded. */
  frameBytes: 16 * 1024,
  /** Frames each end may send on one knock (`seq` 0 to 63). */
  framesPerDirection: 64,
  /** Bytes each end may send on one knock, decoded. */
  bytesPerDirection: 256 * 1024,
  /** Knocks a minute from one source: an IPv4 address or an IPv6 /64. */
  knocksPerSourcePerMinute: 10,
  /** Knocks a minute from one IPv4 /24 or IPv6 /48. */
  knocksPerAggregatePerMinute: 60,
  /** The window in which a source's refused knocks are counted. */
  refusalWindowMs: 10 * 60_000,
  /** Refusals in the window after which a source waits before each knock. */
  refusalsBeforeBackoff: 3,
  /** The wait after that many refusals; it doubles with each further one. */
  backoffBaseMs: 500,
  /** The longest wait. */
  backoffMaxMs: 5 * 60_000,
  /** Knocks one door may have open at once. */
  openKnocksPerDoor: 4,
  /** Knocks one door may receive a minute. */
  knocksPerDoorPerMinute: 30,
  /** What an arrival is told to wait when no door answers. */
  absentRetrySeconds: 30,
});

/**
 * The longest protocol-8 frame, in characters: a login proof of the largest
 * post-quantum suite (SLH-DSA-SHA2-192s, 32,546 hex digits) or a `doorFrame`
 * at its 16 KiB bound (21,846 base64url characters), with room to spare.
 */
export const MAX_DOOR_MESSAGE_CHARS = 64 * 1024;

/** Why a knock ended (`doorEnd.reason`). */
export const DOOR_END_REASONS = ["done", "refused", "busy", "gone"] as const;
export type DoorEndReason = (typeof DOOR_END_REASONS)[number];

/** Why a `doorOpen` was refused (`doorRefused.reason`); see the README. */
export type DoorRefusal = "proof" | "limit";

const BASE64URL = /^[A-Za-z0-9_-]*$/;

/**
 * Exactly `size` bytes as canonical unpadded base64url, or undefined: the
 * same text the SDK's encoder produces for those bytes, and no other.
 */
export const decodeFixed = (
  value: unknown,
  size: number,
): Buffer | undefined => {
  if (
    typeof value !== "string" ||
    value.length !== Math.ceil((size * 4) / 3) ||
    !BASE64URL.test(value)
  )
    return undefined;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === size && bytes.toString("base64url") === value
    ? bytes
    : undefined;
};

/**
 * The decoded size of a `doorFrame`'s data, or -1 when it is not unpadded
 * base64url of 1 to DOOR_LIMITS.frameBytes bytes. Only the length is read:
 * the server forwards the text as it came.
 */
export const frameDataBytes = (value: unknown): number => {
  if (
    typeof value !== "string" ||
    value.length < 2 ||
    value.length % 4 === 1 ||
    value.length > Math.ceil((DOOR_LIMITS.frameBytes * 4) / 3) ||
    !BASE64URL.test(value)
  )
    return -1;
  return Math.floor((value.length * 3) / 4);
};

export const isLocator = isRoomLocator;
/** A knock id: 16 random bytes, unpadded base64url (22 characters). */
export const isKnockId = (value: unknown): value is string =>
  decodeFixed(value, 16) !== undefined;
/** An Ed25519 public key: 32 bytes, unpadded base64url. */
export const isDoorKey = (value: unknown): value is string =>
  decodeFixed(value, 32) !== undefined;
/** An Ed25519 signature: 64 bytes, unpadded base64url. */
export const isDoorProof = (value: unknown): value is string =>
  decodeFixed(value, 64) !== undefined;
export const isDoorEndReason = (value: unknown): value is DoorEndReason =>
  (DOOR_END_REASONS as readonly unknown[]).includes(value);
export const isSeq = (value: unknown): value is number =>
  Number.isInteger(value) &&
  (value as number) >= 0 &&
  (value as number) < DOOR_LIMITS.framesPerDirection;

/**
 * What `doorOpen.proof` signs, with the door key:
 * `"p2party/door-open/v1\0" ‖ host ‖ "\0" ‖ challengeId ‖ "\0" ‖ locator ‖
 * "\0" ‖ requestId`, as UTF-8. `host` is the socket's public authority (the
 * same SIGNALING_HOST the login proof binds) and `challengeId` the one the
 * server's login answer named, so a proof made for one socket opens no door
 * on another.
 */
export const doorOpenProof = (
  host: string,
  challengeId: string,
  locator: string,
  requestId: string,
): Uint8Array<ArrayBuffer> =>
  new Uint8Array(
    Buffer.from(
      `p2party/door-open/v1\0${host}\0${challengeId}\0${locator}\0${requestId}`,
      "utf8",
    ),
  );

const hasExactKeys = (
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean => {
  const keys = Object.keys(value);
  return (
    required.every((key) => keys.includes(key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key))
  );
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isVersion = (value: unknown): boolean => value === DOOR_PROTOCOL_VERSION;

export interface DoorOpenFrame {
  type: "doorOpen";
  protocolVersion: 8;
  requestId: string;
  locator: string;
  doorKey: string;
  proof: string;
  replace?: true;
}
export interface DoorCloseFrame {
  type: "doorClose";
  protocolVersion: 8;
  requestId: string;
  locator: string;
}
export interface DoorKnockFrame {
  type: "doorKnock";
  protocolVersion: 8;
  knockId: string;
  locator: string;
}
export interface DoorAcceptFrame {
  type: "doorAccept";
  protocolVersion: 8;
  knockId: string;
}
export interface DoorDataFrame {
  type: "doorFrame";
  protocolVersion: 8;
  knockId: string;
  seq: number;
  data: string;
}
export interface DoorEndFrame {
  type: "doorEnd";
  protocolVersion: 8;
  knockId: string;
  reason: DoorEndReason;
}

export const isDoorOpenFrame = (value: unknown): value is DoorOpenFrame =>
  isRecord(value) &&
  hasExactKeys(
    value,
    ["type", "protocolVersion", "requestId", "locator", "doorKey", "proof"],
    ["replace"],
  ) &&
  value.type === "doorOpen" &&
  isVersion(value.protocolVersion) &&
  isUUID(value.requestId, 4) &&
  isLocator(value.locator) &&
  isDoorKey(value.doorKey) &&
  isDoorProof(value.proof) &&
  (!("replace" in value) || value.replace === true);

export const isDoorCloseFrame = (value: unknown): value is DoorCloseFrame =>
  isRecord(value) &&
  hasExactKeys(value, ["type", "protocolVersion", "requestId", "locator"]) &&
  value.type === "doorClose" &&
  isVersion(value.protocolVersion) &&
  isUUID(value.requestId, 4) &&
  isLocator(value.locator);

export const isDoorKnockFrame = (value: unknown): value is DoorKnockFrame =>
  isRecord(value) &&
  hasExactKeys(value, ["type", "protocolVersion", "knockId", "locator"]) &&
  value.type === "doorKnock" &&
  isVersion(value.protocolVersion) &&
  isKnockId(value.knockId) &&
  isLocator(value.locator);

export const isDoorAcceptFrame = (value: unknown): value is DoorAcceptFrame =>
  isRecord(value) &&
  hasExactKeys(value, ["type", "protocolVersion", "knockId"]) &&
  value.type === "doorAccept" &&
  isVersion(value.protocolVersion) &&
  isKnockId(value.knockId);

export const isDoorDataFrame = (value: unknown): value is DoorDataFrame =>
  isRecord(value) &&
  hasExactKeys(value, ["type", "protocolVersion", "knockId", "seq", "data"]) &&
  value.type === "doorFrame" &&
  isVersion(value.protocolVersion) &&
  isKnockId(value.knockId) &&
  isSeq(value.seq) &&
  frameDataBytes(value.data) >= 0;

export const isDoorEndFrame = (value: unknown): value is DoorEndFrame =>
  isRecord(value) &&
  hasExactKeys(value, ["type", "protocolVersion", "knockId", "reason"]) &&
  value.type === "doorEnd" &&
  isVersion(value.protocolVersion) &&
  isKnockId(value.knockId) &&
  isDoorEndReason(value.reason);

/** The frames the server sends on a protocol-8 socket, door mode's alone. */
export type DoorServerFrame =
  | {
      type: "doorOpened" | "doorClosed";
      protocolVersion: 8;
      requestId: string;
      locator: string;
    }
  | {
      type: "doorHeld";
      protocolVersion: 8;
      requestId: string;
      locator: string;
      doorKey: string;
    }
  | {
      type: "doorRefused";
      protocolVersion: 8;
      requestId: string;
      locator: string;
      reason: DoorRefusal;
    }
  | { type: "doorReplaced"; protocolVersion: 8; locator: string }
  | {
      type: "doorKnocked";
      protocolVersion: 8;
      knockId: string;
      locator: string;
    }
  | {
      type: "doorAbsent" | "doorBusy";
      protocolVersion: 8;
      knockId: string;
      retryAfterSeconds: number;
    }
  | {
      type: "doorFrame";
      protocolVersion: 8;
      knockId: string;
      seq: number;
      data: string;
    }
  | {
      type: "doorEnd";
      protocolVersion: 8;
      knockId: string;
      reason: DoorEndReason;
    };
