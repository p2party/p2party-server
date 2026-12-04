import { directoryConfig, serverRoles } from "../src/roles";
import { hostedGatewayConfig } from "../src/rendezvous/gateway";
import { turnSettings } from "../src/relay/role";
import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalDirectoryJSON,
  operatorKey,
  signingDescriptor,
  startDirectory,
  verifyDescriptor,
  descriptorPath,
  type DirectoryConfig,
} from "../src/directory";
import { fetchPeerDescriptor, publicPeerAddress } from "../src/directoryPeer";
import fixture from "./fixtures/server-descriptor-v1.json";
import {
  freshDatabase,
  migrationNames,
  throwawayServerUrl,
} from "./db/throwawayPostgres";
import { startSignalingWorker } from "./db/signalingWorker";

const alpha = "https://alpha.example",
  beta = "https://beta.example",
  gamma = "https://gamma.example";
const config = (origin: string, seeds: string[] = []): DirectoryConfig => ({
  origin,
  name: origin,
  contact: "operator@example.org",
  roles: { signal: { url: "wss://" + new URL(origin).host } },
  seeds,
});
test("verify the signed descriptor, issuer origin, clock and protocol", () => {
  expect(verifyDescriptor(fixture, alpha, fixture.issuedAt)).toBe(true);
  for (const [field, value] of Object.entries({
    v: 2,
    origin: beta,
    operator: { ...fixture.operator, name: "changed" },
    software: { ...fixture.software, protocol: 5 },
    roles: {},
    peers: [],
    issuedAt: fixture.issuedAt + 1,
    signature: "",
  })) {
    expect(
      verifyDescriptor({ ...fixture, [field]: value }, alpha, fixture.issuedAt),
    ).toBe(false);
  }
  expect(verifyDescriptor(fixture, beta, fixture.issuedAt)).toBe(false);
  expect(verifyDescriptor(fixture, alpha, fixture.issuedAt + 7200001)).toBe(
    false,
  );
  expect(verifyDescriptor(fixture, alpha, fixture.issuedAt - 300001)).toBe(
    false,
  );
});
test("published installs default to four roles and explicit roles override legacy ledger settings", () => {
  expect([...serverRoles({ P2PARTY_ORIGIN: alpha })]).toEqual([
    "signal",
    "introduce",
    "lookup",
    "relay",
  ]);
  expect([...serverRoles({ LEDGER_ENABLED: "true" })]).toEqual([
    "signal",
    "ledger",
  ]);
  expect([
    ...serverRoles({ P2PARTY_ROLES: "introduce", LEDGER_ENABLED: "true" }),
  ]).toEqual(["introduce"]);
  expect([
    ...serverRoles({ P2PARTY_ROLES: "ledger", LEDGER_ENABLED: "false" }),
  ]).toEqual(["ledger"]);
  expect([...serverRoles({ P2PARTY_ROLES: "" })]).toEqual([]);
  expect(() => serverRoles({ P2PARTY_ROLES: "unknown" })).toThrow();
});
test("relay advertisements distinguish account authentication from this operator's introduction seats", () => {
  const keys = generateKeyPairSync("ed25519");
  const env = {
    P2PARTY_ORIGIN: alpha,
    DATABASE_URL:
      "postgresql://test:fixture@127.0.0.1:57587/example?sslmode=disable",
    P2PARTY_STATE_DIR: "/tmp/example-state",
    RENDEZVOUS_ORIGINS: alpha + "," + beta,
    COTURN_URLS: "turn:alpha.example:53478",
    COTURN_SECRET: "example-secret".repeat(4),
  };
  for (const withIntro of [false, true]) {
    const enabled = new Set(withIntro ? ["introduce", "relay"] : ["relay"]);
    const settings = directoryConfig(
      env,
      enabled,
      withIntro ? hostedGatewayConfig(env) : undefined,
      turnSettings(env, enabled),
    )!;
    const signed = signingDescriptor(settings, keys.privateKey, []);
    expect(verifyDescriptor(signed, alpha)).toBe(true);
    expect(signed.roles.relay?.url).toBe(alpha + "/service/relay-grant");
    expect(signed.roles.relay?.grants).toEqual(
      withIntro ? ["account", "local-seat"] : ["account"],
    );
  }
});
test("the independent operator key persists across concurrent starts", async () => {
  const state = await mkdtemp(join(tmpdir(), "p2party-operator-"));
  try {
    const env = { P2PARTY_STATE_DIR: state };
    const keys = await Promise.all([
      operatorKey(env),
      operatorKey(env),
      operatorKey(env),
    ]);
    const operators = keys.map(
      (key) => signingDescriptor(config(alpha), key, []).operator.key,
    );
    expect(new Set(operators).size).toBe(1);
    expect((await stat(join(state, "operator-ed25519.pem"))).mode & 0o777).toBe(
      0o600,
    );
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});
test("gossip verifies the retrieved origin and follows valid peer lists only", async () => {
  const own = generateKeyPairSync("ed25519").privateKey;
  const peer = generateKeyPairSync("ed25519").privateKey;
  const olderOrigin = "https://older.example";
  const valid = signingDescriptor(config(beta), peer, [gamma, olderOrigin]);
  const { signature: originalSignature, ...olderBody } = signingDescriptor(
    config(olderOrigin),
    peer,
    [],
  );
  olderBody.software.protocol = 4;
  const older = {
    ...olderBody,
    signature: sign(
      null,
      Buffer.from(canonicalDirectoryJSON(olderBody)),
      peer,
    ).toString("base64url"),
  };
  expect(older.signature).not.toBe(originalSignature);
  const invalid = signingDescriptor(config(gamma), peer, [
    "https://unverified.example",
  ]);
  const seen: string[] = [];
  let reachable = true;
  const dir = startDirectory(
    config(alpha, [beta]),
    own,
    async (origin, seed) => {
      seen.push(origin);
      expect(seed).toBe(origin === beta);
      if (!reachable) throw Error("offline");
      if (origin === beta) return valid;
      if (origin === olderOrigin) return older;
      return { ...invalid, signature: valid.signature };
    },
  );
  const read = () => dir.fetch(new Request(alpha + descriptorPath)).json();
  try {
    await dir.refresh();
    const d = await read();
    expect(verifyDescriptor(d, alpha)).toBe(true);
    expect(d.peers).toEqual([beta]);
    expect(seen).toEqual([beta, gamma, olderOrigin]);
    reachable = false;
    await dir.refresh();
    expect((await read()).peers).toEqual([]);
  } finally {
    dir.close();
  }
});
test("learned peers can use only public addresses", async () => {
  for (const address of [
    "127.0.0.1",
    "10.0.0.1",
    "100.64.1.1",
    "169.254.169.254",
    "192.0.2.1",
    "224.0.0.1",
    "::",
    "::1",
    "fc00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "2002:a00:1::",
    "2001:db8::1",
  ])
    expect(publicPeerAddress(address)).toBe(false);
  for (const address of ["1.1.1.1", "2606:4700:4700::1111"])
    expect(publicPeerAddress(address)).toBe(true);
  await expect(
    fetchPeerDescriptor(
      "https://127.0.0.1:59999",
      false,
      new AbortController().signal,
    ),
  ).rejects.toThrow("No suitable");
  await expect(
    fetchPeerDescriptor(
      "https://localhost:59999",
      false,
      new AbortController().signal,
    ),
  ).rejects.toThrow("No suitable");
});

test.skipIf(!throwawayServerUrl)(
  "two signal-only operators with distinct databases and keys discover a signed descriptor over loopback TLS",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "p2party-two-directory-"));
    const firstDb = await freshDatabase(migrationNames),
      secondDb = await freshDatabase(migrationNames);
    let first: Awaited<ReturnType<typeof startSignalingWorker>> | undefined,
      second: typeof first;
    let proxy: ReturnType<typeof Bun.serve> | undefined;
    try {
      const cert = join(root, "certificate.pem"),
        key = join(root, "key.pem");
      expect(
        Bun.spawnSync(
          [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=localhost",
            "-addext",
            "subjectAltName=IP:127.0.0.1,DNS:localhost",
            "-keyout",
            key,
            "-out",
            cert,
          ],
          { stdout: "ignore", stderr: "ignore" },
        ).exitCode,
      ).toBe(0);
      proxy = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: { key: Bun.file(key), cert: Bun.file(cert) },
        fetch(req) {
          if (!second || new URL(req.url).pathname !== descriptorPath)
            return new Response(null, { status: 404 });
          return fetch("http://" + second.host + descriptorPath);
        },
      });
      expect(proxy.port!).toBeGreaterThan(5000);
      const secondOrigin = "https://127.0.0.1:" + proxy.port;
      second = await startSignalingWorker(secondDb.url, {
        P2PARTY_ROLES: "signal",
        P2PARTY_ORIGIN: secondOrigin,
        P2PARTY_STATE_DIR: join(root, "second"),
      });
      first = await startSignalingWorker(firstDb.url, {
        P2PARTY_ROLES: "signal",
        P2PARTY_ORIGIN: alpha,
        P2PARTY_PEERS: secondOrigin,
        P2PARTY_STATE_DIR: join(root, "first"),
        NODE_EXTRA_CA_CERTS: cert,
      });
      const read = (host: string) =>
        fetch("http://" + host + descriptorPath).then((r) => r.json());
      const b = await read(second.host);
      let a = await read(first.host);
      for (let i = 0; i < 50 && !a.peers.length; i++) {
        await Bun.sleep(100);
        a = await read(first.host);
      }
      expect(a.peers).toEqual([secondOrigin]);
      expect(verifyDescriptor(a, alpha)).toBe(true);
      expect(verifyDescriptor(b, secondOrigin)).toBe(true);
      expect(a.operator.key).not.toBe(b.operator.key);
      expect(Object.keys(a.roles)).toEqual(["signal"]);
      for (const path of [
        "/service/reserve",
        "/service/relay-grant",
        "/rpc/health",
      ])
        expect((await fetch("http://" + first.host + path)).status).toBe(404);
    } finally {
      await Promise.all([first?.stop(), second?.stop(), proxy?.stop(true)]);
      await Promise.all([firstDb.drop(), secondDb.drop()]);
      await rm(root, { recursive: true, force: true });
    }
  },
  20000,
);

test("the primary introduction key signs its configured remote lookup and rejects unrelated roles", () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const env = {
    P2PARTY_ORIGIN: alpha,
    RENDEZVOUS_ORIGINS: alpha + "," + beta,
    P2PARTY_OPERATOR_NAME: "Operator A",
  };
  const hosted = hostedGatewayConfig(env);
  const roles = new Set(["introduce"]);
  const original = signingDescriptor(
    directoryConfig(env, roles, hosted, undefined)!,
    privateKey,
    [],
  );
  expect(original.roles.lookup).toBeUndefined();
  const configured = {
    ...env,
    P2PARTY_LOOKUP_URLS: "stun:lookup.example:53478",
  };
  const signed = signingDescriptor(
    directoryConfig(configured, roles, hosted, undefined)!,
    privateKey,
    [],
  );
  expect(verifyDescriptor(signed, alpha)).toBe(true);
  expect(verifyDescriptor(signed, beta)).toBe(false);
  expect(signed.operator).toEqual(original.operator);
  expect(signed.roles.lookup?.urls).toEqual([configured.P2PARTY_LOOKUP_URLS]);
  expect(
    verifyDescriptor(
      {
        ...signed,
        roles: { ...signed.roles, lookup: { urls: ["stun:other.example"] } },
      },
      alpha,
    ),
  ).toBe(false);
  for (const invalid of [
    { ...configured, P2PARTY_ORIGIN: beta },
    { ...configured, P2PARTY_LOOKUP_URLS: "turn:lookup.example:53478" },
    { ...configured, P2PARTY_LOOKUP_URLS: "" },
  ])
    expect(() => directoryConfig(invalid, roles, hosted, undefined)).toThrow();
});

test("an operator publishes origin-bound grants for its proxied relay without sharing the TURN secret", () => {
  const key = generateKeyPairSync("ed25519");
  const urls =
    "turn:ice.example:53478?transport=udp,turns:ice.example:55443?transport=tcp";
  for (const origin of [alpha, gamma]) {
    const env = {
      P2PARTY_ORIGIN: origin,
      SIGNALING_HOST: new URL(gamma).host,
      RENDEZVOUS_ORIGINS: alpha + "," + beta,
      P2PARTY_PROXY_RELAY_URLS: urls,
    };
    const config = directoryConfig(
      env,
      new Set(["signal", "introduce"]),
      hostedGatewayConfig(env),
      undefined,
    )!;
    const signed = signingDescriptor(config, key.privateKey, []);
    expect(verifyDescriptor(signed, origin)).toBe(true);
    expect(signed.roles.relay).toMatchObject({
      url: origin + "/service/relay-grant",
      urls: urls.split(","),
      grants: origin === alpha ? ["account", "local-seat"] : ["account"],
    });
    expect(() =>
      directoryConfig(
        { ...env, P2PARTY_PROXY_RELAY_URLS: "https://other.example/grant" },
        new Set(),
        undefined,
        undefined,
      ),
    ).toThrow();
  }
  expect(() =>
    turnSettings({ P2PARTY_RELAY_LOCAL_SEAT_ORIGIN: alpha }, new Set()),
  ).toThrow();
});
