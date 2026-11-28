import { describe, expect, test } from "bun:test";

import { admissionLimits } from "../../src/utils/admission";
import {
  mayLinger,
  noteSocketDrained,
  OVERLOADED_CLOSE_CODE,
  SOCKET_BACKLOG_CLOSE_REASON,
  sendBounded,
} from "../../src/utils/socketSend";
import { MAX_SIGNALING_MESSAGE_CHARS } from "../../src/utils/signalingProtocol";

const socket = (buffered: number, readyState = 1) => {
  const sent: string[] = [];
  const closes: { code?: number; reason?: string }[] = [];
  return {
    sent,
    closes,
    readyState,
    getBufferedAmount: () => buffered,
    send: (payload: string) => {
      sent.push(payload);
      return payload.length;
    },
    close: (code?: number, reason?: string) => {
      closes.push({ code, reason });
    },
  };
};

describe("bounded server-originated sends", () => {
  test("a frame that fits beside the backlog is queued", () => {
    const ws = socket(1000);
    expect(sendBounded(ws, "x".repeat(23), 1023)).toBe(true);
    expect(ws.sent).toHaveLength(1);
    expect(ws.closes).toEqual([]);
  });

  test("a frame that would pass the limit is not queued and the socket closes as overloaded", () => {
    const ws = socket(1000);
    expect(sendBounded(ws, "x".repeat(24), 1023)).toBe(false);
    expect(ws.sent).toEqual([]);
    expect(ws.closes).toEqual([
      { code: OVERLOADED_CLOSE_CODE, reason: SOCKET_BACKLOG_CLOSE_REASON },
    ]);
    expect(OVERLOADED_CLOSE_CODE).toBe(1013);
  });

  test("the limit counts bytes, not characters", () => {
    // 8 characters, 24 bytes in UTF-8.
    const ws = socket(0);
    expect(sendBounded(ws, "€".repeat(8), 23)).toBe(false);
    expect(ws.sent).toEqual([]);
  });

  test("a closed socket is sent nothing and not closed again", () => {
    const ws = socket(0, 3);
    expect(sendBounded(ws, "{}")).toBe(false);
    expect(ws.sent).toEqual([]);
    expect(ws.closes).toEqual([]);
  });

  test("a frame Bun dropped is reported as not queued", () => {
    const ws = { ...socket(0), send: () => 0 };
    expect(sendBounded(ws, "{}")).toBe(false);
  });

  test("a socket that may still hold unsent bytes is remembered until it drains", () => {
    let buffered = 0;
    const ws = { ...socket(0), getBufferedAmount: () => buffered };
    expect(sendBounded(ws, "{}")).toBe(true);
    expect(mayLinger(ws)).toBe(false);
    buffered = 10;
    expect(sendBounded(ws, "{}")).toBe(true);
    expect(mayLinger(ws)).toBe(true);
    noteSocketDrained(ws);
    expect(mayLinger(ws)).toBe(true);
    buffered = 0;
    noteSocketDrained(ws);
    expect(mayLinger(ws)).toBe(false);
    // Closed for its backlog: it lingers whatever it reports afterwards.
    expect(sendBounded(ws, "x".repeat(32), 16)).toBe(false);
    expect(mayLinger(ws)).toBe(true);
  });

  test("the default holds the largest frame a client can be relayed, twice", () => {
    expect(admissionLimits.socketBacklogBytes).toBe(1024 * 1024);
    expect(admissionLimits.socketBacklogBytes).toBeGreaterThanOrEqual(
      2 * MAX_SIGNALING_MESSAGE_CHARS,
    );
    const ws = socket(0);
    expect(sendBounded(ws, "x".repeat(MAX_SIGNALING_MESSAGE_CHARS))).toBe(true);
  });
});
