import { expect, test } from "bun:test";
import { createECDH, createPublicKey, randomBytes, verify } from "node:crypto";
import { Bookings } from "../src/rendezvous/bookings";
import { gateway, hostedGatewayConfig } from "../src/rendezvous/gateway";
import { pushAlerts } from "../src/rendezvous/pushAlerts";

const app = "https://app.example";
const stores = ["https://first.example", "https://second.example"];
const privateKey = createECDH("prime256v1");
const point = privateKey.generateKeys();
const config = {
  P2PARTY_PUSH_ORIGIN: app,
  P2PARTY_PUSH_SUBJECT: "mailto:ops@example.org",
  P2PARTY_PUSH_PRIVATE_KEY: Buffer.from(
    privateKey.getPrivateKey("hex").padStart(64, "0"),
    "hex",
  ).toString("base64url"),
  P2PARTY_PUSH_TICKET_KEY: randomBytes(32).toString("base64url"),
};
const token = randomBytes(128).toString("base64url");
const apple = "https://web.push.apple.com/" + token;
function fixture(status = 201) {
  const sent: { endpoint: string; init: RequestInit }[] = [];
  let time = Date.now();
  const alerts = pushAlerts(
    config,
    async (endpoint, init) => {
      sent.push({ endpoint, init });
      return new Response(null, { status });
    },
    () => time,
  );
  const bookings = new Bookings("postgresql://127.0.0.1:1/unreachable");
  const handle = gateway(
    bookings,
    stores,
    stores,
    undefined,
    undefined,
    undefined,
    alerts,
  );
  const call = (op: string, data?: unknown, origin = app, host = stores[0]) =>
    handle(
      new Request(host + "/service/alerts/v1/" + op, {
        method: data ? "POST" : "GET",
        headers: { origin, "content-type": "application/json" },
        body: data ? JSON.stringify(data) : undefined,
      }),
    );
  const subscribe = async (endpoint: string) => {
    const response = await call("subscribe", { endpoint });
    expect(response.status).toBe(200);
    const { ticket } = (await response.json()) as { ticket: string };
    expect(ticket).toMatch(/^[a-zA-Z0-9_-]{1,4096}$/);
    expect(ticket.includes(token)).toBe(false);
    return ticket;
  };
  return {
    sent,
    call,
    subscribe,
    advance: (ms: number) => {
      time += ms;
    },
    close: () => bookings.close(),
  };
}

test("alerts require independent keys and an explicit application origin", async () => {
  expect(hostedGatewayConfig({}).alerts).toBeUndefined();
  expect(hostedGatewayConfig(config).alerts).toBeFunction();
  expect(() => pushAlerts({ P2PARTY_PUSH_ORIGIN: app })).toThrow();
  expect(() => pushAlerts({ ...config, P2PARTY_PUSH_ORIGIN: "*" })).toThrow();
  expect(() =>
    pushAlerts({
      ...config,
      P2PARTY_PUSH_TICKET_KEY: config.P2PARTY_PUSH_PRIVATE_KEY,
    }),
  ).toThrow();
  const f = fixture();
  try {
    expect((await f.call("key", undefined, app, stores[1])).status).toBe(404);
    expect((await f.call("key", undefined, "null")).status).toBe(403);
    expect(
      (await f.call("subscribe", { endpoint: apple }, "https://other.example"))
        .status,
    ).toBe(403);
    expect((await f.call("notify", { endpoint: apple })).status).toBe(400);
    for (const endpoint of [
      "https://other.example/" + token,
      "http://web.push.apple.com/" + token,
      apple + "?value=1",
      apple + "#value",
      apple + "/path",
      "https://web.push.apple.com:9443/" + token,
      "https://user@web.push.apple.com/" + token,
      "https://fcm.googleapis.com/other/" + token,
      "https://updates.push.services.mozilla.com/m/" + token,
    ])
      expect((await f.call("subscribe", { endpoint })).status).toBe(400);
    expect(
      (await f.call("subscribe", { endpoint: apple, room: "extra" })).status,
    ).toBe(400);
    expect(f.sent).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("tickets open on another worker, expire after 48 hours and coalesce empty alerts", async () => {
  const first = fixture(),
    second = fixture();
  try {
    const ticket = await first.subscribe(apple);
    const retry = await first.subscribe(apple);
    expect(retry).not.toBe(ticket);
    const modified = (ticket[0] === "A" ? "B" : "A") + ticket.slice(1);
    expect((await second.call("notify", { ticket: modified })).status).toBe(
      400,
    );
    expect((await second.call("notify", { ticket })).status).toBe(204);
    expect((await second.call("notify", { ticket: retry })).status).toBe(204);
    expect(second.sent).toHaveLength(1);
    second.advance(48 * 3600 * 1000);
    expect((await second.call("notify", { ticket })).status).toBe(400);
    expect(second.sent).toHaveLength(1);
    expect(first.sent).toHaveLength(0);
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});

test("each allowed provider gets an empty RFC 8030 Web Push with a verifiable ES256 VAPID token", async () => {
  for (const endpoint of [
    apple,
    "https://updates.push.services.mozilla.com/wpush/v2/" + token,
    "https://fcm.googleapis.com/fcm/send/xyz:" + token,
    "https://fcm.googleapis.com/wp/" + token,
  ]) {
    const f = fixture();
    try {
      const key = await f.call("key");
      expect(key.headers.get("access-control-allow-origin")).toBe(app);
      expect(await key.json()).toEqual({
        publicKey: point.toString("base64url"),
      });
      const ticket = await f.subscribe(endpoint);
      expect((await f.call("notify", { ticket })).status).toBe(204);
      expect(f.sent).toHaveLength(1);
      const { init } = f.sent[0];
      expect(f.sent[0].endpoint).toBe(endpoint);
      expect(init.method).toBe("POST");
      expect(init.redirect).toBe("error");
      expect(init.credentials).toBe("omit");
      expect(init.body).toBeUndefined();
      const headers = new Headers(init.headers);
      expect(headers.get("ttl")).toBe("86400");
      expect(headers.get("urgency")).toBe("normal");
      expect(headers.get("topic")).toBe("p2party");
      const [, jwt, pub] = headers
        .get("authorization")!
        .match(/^vapid t=([^,]+), k=(.+)$/)!;
      expect(pub).toBe(point.toString("base64url"));
      const [alg, claims, signature] = jwt.split(".");
      const decode = (value: string) =>
        JSON.parse(Buffer.from(value, "base64url").toString());
      expect(decode(alg)).toEqual({ typ: "JWT", alg: "ES256" });
      const { aud, sub, exp } = decode(claims);
      expect(aud).toBe(new URL(endpoint).origin);
      expect(sub).toBe(config.P2PARTY_PUSH_SUBJECT);
      expect(exp).toBeGreaterThan(Date.now() / 1000);
      expect(exp).toBeLessThan(Date.now() / 1000 + 86400);
      const publicKey = createPublicKey({
        format: "jwk",
        key: {
          kty: "EC",
          crv: "P-256",
          x: point.subarray(1, 33).toString("base64url"),
          y: point.subarray(33).toString("base64url"),
        },
      });
      expect(
        verify(
          "sha256",
          Buffer.from(alg + "." + claims),
          { key: publicKey, dsaEncoding: "ieee-p1363" },
          Buffer.from(signature, "base64url"),
        ),
      ).toBe(true);
    } finally {
      await f.close();
    }
  }
});
