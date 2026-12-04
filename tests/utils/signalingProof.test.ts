import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { describe, expect, test } from "bun:test";

import ondemos from "@ondemos/core";

import {
  SHARED_VERIFIER_MESSAGE_BYTES,
  verifyEd25519,
} from "../../src/utils/signalingProof";

/**
 * The login verifier keeps one libdemos instance for the process
 * (signalingProof.ts). Its verdicts must be exactly those of `ondemos.verify`
 * on a fresh instance per call, which is what the server ran before: the same
 * libsodium crypto_sign_verify_detached, with its rejection of small-order
 * and non-canonical points and of a non-canonical S. Each vector is checked
 * on both paths, alone, interleaved with others and after rejections, so no
 * state of one call can leak into the next.
 */

const hex = (value: string) => Uint8Array.fromHex(value);
const bytes = (value: Buffer | Uint8Array) => new Uint8Array(value);

/** RFC 8032, section 7.1, tests 1 to 3. */
const RFC8032 = [
  {
    publicKey:
      "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
    message: "",
    signature:
      "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
  },
  {
    publicKey:
      "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
    message: "72",
    signature:
      "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
  },
  {
    publicKey:
      "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025",
    message: "af82",
    signature:
      "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
  },
];

/** The eight points of small order, as libsodium lists them, and their non-canonical twins. */
const SMALL_ORDER = [
  "0100000000000000000000000000000000000000000000000000000000000000",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
  "0000000000000000000000000000000000000000000000000000000000000080",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000080",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
];

/** The group order L, little-endian. */
const L = hex(
  "edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010",
);

/** S + L: the same scalar, not canonically encoded. */
const nonCanonicalS = (signature: Uint8Array): Uint8Array => {
  const out = Uint8Array.from(signature);
  let carry = 0;
  for (let i = 0; i < 32; i++) {
    const sum = out[32 + i]! + L[i]! + carry;
    out[32 + i] = sum & 0xff;
    carry = sum >> 8;
  }
  return out;
};

interface Vector {
  name: string;
  message: Uint8Array;
  signature: Uint8Array;
  publicKey: Uint8Array;
  expected: boolean;
}

const fresh = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  return { privateKey, publicKey: bytes(raw) };
};

const vectors = (): Vector[] => {
  const out: Vector[] = RFC8032.map((v, i) => ({
    name: `RFC 8032 test ${String(i + 1)}`,
    message: hex(v.message),
    signature: hex(v.signature),
    publicKey: hex(v.publicKey),
    expected: true,
  }));
  const key = fresh();
  const login = bytes(
    Buffer.concat([
      Buffer.from("p2party-signaling-auth-v2\0signaling.example\0"),
      randomBytes(32),
    ]),
  );
  const signature = bytes(sign(null, login, key.privateKey));
  out.push(
    {
      name: "a login proof",
      message: login,
      signature,
      publicKey: key.publicKey,
      expected: true,
    },
    {
      name: "a login proof with one message bit flipped",
      message: login.map((b, i) => (i === 7 ? b ^ 1 : b)),
      signature,
      publicKey: key.publicKey,
      expected: false,
    },
    {
      name: "a login proof with one signature bit flipped",
      message: login,
      signature: signature.map((b, i) => (i === 40 ? b ^ 0x80 : b)),
      publicKey: key.publicKey,
      expected: false,
    },
    {
      name: "a login proof under another key",
      message: login,
      signature,
      publicKey: fresh().publicKey,
      expected: false,
    },
    {
      name: "a login proof with S + L (non-canonical S)",
      message: login,
      signature: nonCanonicalS(signature),
      publicKey: key.publicKey,
      expected: false,
    },
    {
      name: "an all-zero signature",
      message: login,
      signature: new Uint8Array(64),
      publicKey: key.publicKey,
      expected: false,
    },
  );
  for (const point of SMALL_ORDER) {
    // R = the point, S = 0: under a small-order key a cofactorless check
    // accepts this for every message unless the key is refused first.
    const forged = new Uint8Array(64);
    forged.set(hex(point));
    out.push(
      {
        name: `small-order or non-canonical public key ${point.slice(0, 8)}…${point.slice(-2)}`,
        message: login,
        signature: forged,
        publicKey: hex(point),
        expected: false,
      },
      {
        name: `small-order or non-canonical R ${point.slice(0, 8)}…${point.slice(-2)} under an honest key`,
        message: login,
        signature: Uint8Array.from([...hex(point), ...signature.slice(32)]),
        publicKey: key.publicKey,
        expected: false,
      },
    );
  }
  return out;
};

describe("the shared libdemos verifier", () => {
  test("gives every vector the verdict a fresh libdemos instance gives", async () => {
    for (const v of vectors()) {
      const perCall = await ondemos.verify(v.message, v.signature, v.publicKey);
      const shared = await verifyEd25519(v.message, v.signature, v.publicKey);
      expect({ name: v.name, verdict: perCall }).toEqual({
        name: v.name,
        verdict: v.expected,
      });
      expect({ name: v.name, verdict: shared }).toEqual({
        name: v.name,
        verdict: perCall,
      });
    }
  });

  test("keeps every verdict when calls interleave and repeat", async () => {
    const all = vectors();
    const order = Array.from({ length: 2_000 }, (_, i) => all[i % all.length]!);
    const verdicts = await Promise.all(
      order.map((v) => verifyEd25519(v.message, v.signature, v.publicKey)),
    );
    expect(verdicts).toEqual(order.map((v) => v.expected));
  });

  test("verifies a message longer than the shared memory on its own instance", async () => {
    const key = fresh();
    const message = bytes(randomBytes(SHARED_VERIFIER_MESSAGE_BYTES + 1));
    const signature = bytes(sign(null, message, key.privateKey));
    expect(await verifyEd25519(message, signature, key.publicKey)).toBe(true);
    expect(
      await verifyEd25519(
        message.map((b, i) => (i === 0 ? b ^ 1 : b)),
        signature,
        key.publicKey,
      ),
    ).toBe(false);
  });

  test("costs a small fraction of a fresh instance per verification", async () => {
    const key = fresh();
    const message = bytes(randomBytes(96));
    const signature = bytes(sign(null, message, key.privateKey));
    const time = async (run: () => Promise<boolean>, count: number) => {
      await run();
      const start = performance.now();
      for (let i = 0; i < count; i++) expect(await run()).toBe(true);
      return (performance.now() - start) / count;
    };
    const perCall = await time(
      () => ondemos.verify(message, signature, key.publicKey),
      100,
    );
    const shared = await time(
      () => verifyEd25519(message, signature, key.publicKey),
      500,
    );
    // Measured on an M2 Max: 1.3 ms against 0.09 ms of wall time.
    expect(shared * 4).toBeLessThan(perCall);
  });
});
