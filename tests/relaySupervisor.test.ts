import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { relayConfig } from "../src/relay/grants";
import { coturnConfig, superviseCoturn } from "../src/relay/supervisor";

const settings = {
  COTURN_SECRET: randomBytes(32).toString("hex"),
  COTURN_URLS: "turn:relay.test:58681?transport=udp",
  P2PARTY_TURN_LISTEN_IP: "127.0.0.1",
  P2PARTY_TURN_PORT: "58681",
  P2PARTY_TURN_TLS_PORT: "58682",
  P2PARTY_TURN_MIN_PORT: "58791",
  P2PARTY_TURN_MAX_PORT: "58840",
};

test("the relay role inherits the grant limits and restricted peer ranges", () => {
  const text = coturnConfig(
    settings,
    relayConfig(settings),
    true,
    "/tmp/test-relay",
  ).text;
  for (const setting of [
    "use-auth-secret",
    "max-bps=32000",
    "bps-capacity=4000000",
    "total-quota=200",
    "user-quota=4",
    "max-allocate-lifetime=600",
    "no-tcp-relay",
    "no-multicast-peers",
    "no-cli",
    "denied-peer-ip=127.0.0.0-127.255.255.255",
    "denied-peer-ip=::1",
    "denied-peer-ip=::ffff:0:0-::ffff:ffff:ffff",
    // Security review of 6 December, M3: the unspecified address, the
    // local-use NAT64 prefix and the relay's own listening address.
    "denied-peer-ip=::",
    "denied-peer-ip=64:ff9b:1::-64:ff9b:1:ffff:ffff:ffff:ffff:ffff",
    "denied-peer-ip=127.0.0.1",
  ]) {
    expect(text.split("\n")).toContain(setting);
  }
  // The relay address too, when it is set apart from the listener.
  const relayed = coturnConfig(
    { ...settings, P2PARTY_TURN_RELAY_IP: "203.0.113.9" },
    relayConfig(settings),
    true,
    "/tmp/test-relay",
  ).text;
  expect(relayed.split("\n")).toContain("denied-peer-ip=203.0.113.9");
  const lookup = coturnConfig(
    settings,
    undefined,
    true,
    "/tmp/test-relay",
  ).text;
  expect(lookup.split("\n")).toContain("stun-only");
  expect(lookup).not.toContain("static-auth-secret");
});

test("TURN over TLS accepts TLS 1.3 only and names no curve", () => {
  const withTls = coturnConfig(
    {
      ...settings,
      P2PARTY_TURN_CERT: "/etc/coturn/fullchain.pem",
      P2PARTY_TURN_KEY: "/etc/coturn/privkey.pem",
    },
    relayConfig(settings),
    true,
    "/tmp/test-relay",
  ).text.split("\n");
  expect(withTls).toContain("tls-listening-port=58682");
  expect(withTls).toContain("no-tlsv1_2");
  expect(
    withTls.filter((line) => /^(tlsv1|ec-curve-name|cipher-list)/.test(line)),
  ).toEqual([]);
  const withoutTls = coturnConfig(
    settings,
    relayConfig(settings),
    true,
    "/tmp/test-relay",
  ).text.split("\n");
  expect(withoutTls).toContain("no-tls");
  expect(withoutTls).not.toContain("no-tlsv1_2");
});

const binary = process.env.P2PARTY_TEST_COTURN_BINARY;
test.skipIf(!binary)(
  "only the supervised child owning this listener can issue grants",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "p2party-relay-role-"));
    const env = {
      ...settings,
      P2PARTY_COTURN_BINARY: binary,
      P2PARTY_STATE_DIR: dir,
    };
    const first = await superviseCoturn(env, relayConfig(env), true);
    let other: Awaited<ReturnType<typeof superviseCoturn>> | undefined;
    async function ready(role: typeof first) {
      for (let i = 0; i < 60 && !role.ready(); i++) await Bun.sleep(125);
      expect(role.ready()).toBe(true);
    }
    try {
      await ready(first);
      other = await superviseCoturn(env, relayConfig(env), true);
      await Bun.sleep(1250);
      expect(other.ready()).toBe(false);
      await first.close();
      expect(first.ready()).toBe(false);
      await ready(other);
    } finally {
      await other?.close();
      await first.close();
      expect(
        (await readdir(dir)).filter((n) => n.startsWith("coturn-")),
      ).toEqual([]);
      await rm(dir, { recursive: true, force: true });
    }
  },
  20_000,
);
