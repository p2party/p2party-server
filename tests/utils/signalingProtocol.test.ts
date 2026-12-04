import { describe, expect, test } from "bun:test";

import {
  areBoundedLabels,
  isSupportedProtocol,
  MAX_DATA_CHANNEL_LABEL_CHARS,
  MAX_DATA_CHANNEL_LABELS,
  MAX_ICE_FIELD_CHARS,
  MAX_ICE_CANDIDATE_CHARS,
  MAX_SDP_CHARS,
  relayedCandidate,
  relayedDescription,
} from "../../src/utils/signalingProtocol";

const isBoundedDescription = (value: unknown) =>
  relayedDescription(value) !== undefined;
const isBoundedCandidate = (value: unknown) =>
  relayedCandidate(value) !== undefined;

describe("protocol-v7 signaling boundary", () => {
  test("accepts only exact version 7", () => {
    expect(isSupportedProtocol(7)).toBe(true);
    expect(isSupportedProtocol(6)).toBe(false);
    expect(isSupportedProtocol(5)).toBe(false);
    expect(isSupportedProtocol(4)).toBe(false);
    expect(isSupportedProtocol(2)).toBe(false);
    expect(isSupportedProtocol("4")).toBe(false);
    expect(isSupportedProtocol(undefined)).toBe(false);
  });

  test("bounds descriptions, candidates, and labels", () => {
    expect(isBoundedDescription({ type: "offer", sdp: "x" })).toBe(true);
    expect(
      isBoundedDescription({ type: "offer", sdp: "x".repeat(MAX_SDP_CHARS) }),
    ).toBe(true);
    expect(
      isBoundedDescription({
        type: "offer",
        sdp: "x".repeat(MAX_SDP_CHARS + 1),
      }),
    ).toBe(false);
    expect(isBoundedDescription({ sdp: "x" })).toBe(false);
    expect(isBoundedCandidate({ candidate: "x" })).toBe(true);
    expect(
      isBoundedCandidate({
        candidate: "x".repeat(MAX_ICE_CANDIDATE_CHARS),
      }),
    ).toBe(true);
    expect(
      isBoundedCandidate({
        candidate: "x".repeat(MAX_ICE_CANDIDATE_CHARS + 1),
      }),
    ).toBe(false);
    expect(
      isBoundedCandidate({
        candidate: "x",
        sdpMid: "x".repeat(MAX_ICE_FIELD_CHARS + 1),
      }),
    ).toBe(false);
    expect(areBoundedLabels(["main"])).toBe(true);
    expect(areBoundedLabels(["x".repeat(MAX_DATA_CHANNEL_LABEL_CHARS)])).toBe(
      true,
    );
    expect(
      areBoundedLabels(["x".repeat(MAX_DATA_CHANNEL_LABEL_CHARS + 1)]),
    ).toBe(false);
    expect(
      areBoundedLabels(
        Array.from({ length: MAX_DATA_CHANNEL_LABELS + 1 }, () => "main"),
      ),
    ).toBe(false);
  });

  test("relayed descriptions and candidates are rebuilt from their validated fields; any other own key refuses them", () => {
    expect(relayedDescription({ type: "answer", sdp: "v=0" })).toEqual({
      type: "answer",
      sdp: "v=0",
    });
    for (const frame of [
      `{"type":"offer","sdp":"v=0","injected":"${"x".repeat(200)}"}`,
      '{"type":"offer","sdp":"v=0","__proto__":{"polluted":true}}',
      '{"type":"offer","sdp":"v=0","toJSON":1}',
      '{"type":"offer"}',
      '{"type":"unknown","sdp":"v=0"}',
    ]) {
      const parsed: unknown = JSON.parse(frame);
      expect(relayedDescription(parsed), frame).toBeUndefined();
    }
    // An RTCIceCandidate's JSON, whole or with fields absent.
    const full = {
      candidate: "candidate:1 1 udp 1 192.0.2.1 9 typ host",
      sdpMid: "0",
      sdpMLineIndex: 0,
      usernameFragment: null,
    };
    expect(relayedCandidate(full)).toEqual(full);
    expect(relayedCandidate({ candidate: "c" })).toEqual({ candidate: "c" });
    expect(
      Object.keys(relayedCandidate({ candidate: "c", sdpMid: null })!),
    ).toEqual(["candidate", "sdpMid"]);
    for (const frame of [
      '{"candidate":"c","extra":{"nested":[1,2,3]}}',
      '{"candidate":"c","__proto__":{}}',
      '{"candidate":"c","sdpMLineIndex":-1}',
      '{"candidate":"c","sdpMLineIndex":65536}',
      '{"candidate":"c","sdpMLineIndex":1.5}',
      '{"candidate":"c","sdpMLineIndex":"0"}',
      '{"candidate":"c","usernameFragment":7}',
    ]) {
      const parsed: unknown = JSON.parse(frame);
      expect(relayedCandidate(parsed), frame).toBeUndefined();
    }
    // The bound applies to what is forwarded: nothing rides along with it.
    const forwarded = JSON.stringify(
      relayedDescription({ type: "offer", sdp: "x".repeat(MAX_SDP_CHARS) }),
    );
    expect(forwarded.length).toBe(
      MAX_SDP_CHARS + '{"type":"offer","sdp":""}'.length,
    );
  });
});
