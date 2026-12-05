/**
 * A service with a port per worker behind the hosted Caddy configuration
 * (deploy/ansible/templates/Caddyfile.j2, rendered here by Ansible): every
 * WebSocket from one aggregate (IPv4 /24, IPv6 /48) reaches one worker, so
 * the address and aggregate limits hold exactly as with one worker, while
 * one coarse prefix spreads over the workers; placement is the same every
 * time; and an upgrade anywhere but /ws is refused, by Caddy and by every
 * worker. Runs only where `caddy` and `ansible` are installed, beside a
 * throwaway PostgreSQL. Caddy trusts X-Forwarded-For from loopback here (as
 * it would trust an outer proxy), so the test can speak for many clients;
 * production Caddy reads the TCP peer.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { freePort, login, newIdentity, type Session } from "./signalingWorker";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  repositoryRoot,
  type ThrowawayDatabase,
} from "./throwawayPostgres";
import { provisionalPeerId } from "../../src/utils/peerIdentity";

import type { Subprocess } from "bun";
import { TEST_DOOR_TAG_SECRET } from "./signalingWorker";

const tools = Bun.which("caddy") && Bun.which("ansible");
const describeWithProxy = tools ? describeWithThrowawayPostgres : describe.skip;

/** Sockets one address may hold: MAX_CONNECTIONS_PER_IP, lowered for the test. */
const PER_ADDRESS = 5;
/** Upgrades one /24 may make a minute: CONNECTION_ATTEMPTS_PER_AGGREGATE_PER_MINUTE. */
const PER_AGGREGATE = 12;
const WORKERS = 3;

let database: ThrowawayDatabase | undefined;
let service: Subprocess | undefined;
let caddy: Subprocess | undefined;
let dir = "";
let proxyHost = "";
let base = 0;
const sessions: Session[] = [];

/** A free run of `count` consecutive ports. */
const freeRun = (count: number): number => {
  for (;;) {
    const start = freePort();
    if (start + count > 65535) continue;
    try {
      const probes = Array.from({ length: count }, (_, i) =>
        Bun.serve({ port: start + i, fetch: () => new Response() }),
      );
      for (const probe of probes) probe.stop(true);
      return start;
    } catch {
      // Taken; try another.
    }
  }
};

const waitFor = async (url: string) => {
  for (let i = 0; i < 400; i++) {
    if (
      await fetch(url).then(
        (r) => r.ok,
        () => false,
      )
    )
      return;
    await Bun.sleep(50);
  }
  throw new Error(`${url} never answered`);
};

beforeAll(async () => {
  if (!tools || !process.env.P2PARTY_TEST_POSTGRES_URL) return;
  database = await freshDatabase();
  dir = mkdtempSync(join(tmpdir(), "p2party-proxy-affinity-"));
  // The workers' ports and, after them, the proxy's: one free run, so that
  // no port is handed out twice.
  base = freeRun(WORKERS + 1);
  const proxyPort = base + WORKERS;
  proxyHost = `127.0.0.1:${String(proxyPort)}`;

  // The production template, rendered for this service, with the deployment's
  // own TLS setting.
  const { tls_require_post_quantum_key_exchange } = Bun.YAML.parse(
    readFileSync(
      join(repositoryRoot, "deploy/ansible/group_vars/all/vars.yml"),
      "utf8",
    ),
  ) as { tls_require_post_quantum_key_exchange: boolean };
  writeFileSync(
    join(dir, "vars.json"),
    JSON.stringify({
      tls_require_post_quantum_key_exchange,
      domains: { signaling: "signaling.test", main: "p2party.test" },
      logging: { log_max_size: "10mb", log_retention_days: 1 },
      signaling_instance_ports: [base],
      signaling_upstream_ports: Array.from(
        { length: WORKERS },
        (_, i) => base + i,
      ),
      hosted_relay_enabled: false,
    }),
  );
  const render = Bun.spawnSync(
    [
      "ansible",
      "localhost",
      "-c",
      "local",
      "-m",
      "ansible.builtin.template",
      "-a",
      `src=${join(repositoryRoot, "deploy/ansible/templates/Caddyfile.j2")} dest=${join(dir, "Caddyfile")}`,
      "-e",
      `@${join(dir, "vars.json")}`,
    ],
    {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        ANSIBLE_LOCALHOST_WARNING: "False",
        ANSIBLE_INVENTORY_UNPARSED_WARNING: "False",
      },
    },
  );
  if (render.exitCode !== 0)
    throw new Error(`ansible template: ${render.stdout.toString()}`);
  // Local only: plain HTTP on a loopback port, so without the public sites'
  // TLS policy, no admin endpoint, a log directory of its own, and
  // X-Forwarded-For trusted from loopback.
  const rendered = readFileSync(join(dir, "Caddyfile"), "utf8")
    .replace(
      /^\{\n/m,
      "{\n\tadmin off\n\tauto_https off\n\tservers {\n\t\ttrusted_proxies static 127.0.0.1/32 ::1/128\n\t\tclient_ip_headers X-Forwarded-For\n\t}\n",
    )
    .replace(
      "signaling.test {\n\timport p2party_tls\n",
      `http://${proxyHost} {\n`,
    )
    .replaceAll("/var/log/caddy/", `${dir}/`)
    .replace(/^import .*$/m, "");
  writeFileSync(join(dir, "Caddyfile"), rendered);
  caddy = Bun.spawn(
    [
      "caddy",
      "run",
      "--config",
      join(dir, "Caddyfile"),
      "--adapter",
      "caddyfile",
    ],
    {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        XDG_DATA_HOME: dir,
        XDG_CONFIG_HOME: dir,
      },
      stdout: "ignore",
      stderr: "ignore",
    },
  );

  service = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "run",
      join(repositoryRoot, "src", "index.ts"),
    ],
    {
      cwd: repositoryRoot,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        DATABASE_URL: database.url,
        DOOR_TAG_SECRET: TEST_DOOR_TAG_SECRET,
        PORT: String(base),
        SIGNALING_HOST: proxyHost,
        SIGNALING_BIND_HOST: "127.0.0.1",
        TRUST_LOCAL_PROXY: "true",
        SIGNALING_WORKERS: String(WORKERS),
        SIGNALING_PORT_PER_WORKER: "true",
        MAX_CONNECTIONS_PER_IP: String(PER_ADDRESS),
        CONNECTION_ATTEMPTS_PER_AGGREGATE_PER_MINUTE: String(PER_AGGREGATE),
      },
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  for (let i = 0; i < WORKERS; i++)
    await waitFor(`http://127.0.0.1:${String(base + i)}/health`);
  await waitFor(`http://${proxyHost}/health`);
}, 60_000);

afterAll(async () => {
  for (const session of sessions.splice(0)) session.close();
  caddy?.kill();
  await caddy?.exited;
  service?.kill("SIGTERM");
  await service?.exited;
  await database?.drop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** Open sockets from `ip` through the proxy; resolves to how many opened. */
const openSockets = async (ip: string, count: number) => {
  const sockets: WebSocket[] = [];
  const outcomes = await Promise.all(
    Array.from(
      { length: count },
      () =>
        new Promise<boolean>((resolve) => {
          const ws = new WebSocket(`ws://${proxyHost}/ws`, {
            headers: { "x-forwarded-for": ip },
          } as unknown as string[]);
          sockets.push(ws);
          ws.onopen = () => resolve(true);
          ws.onerror = () => resolve(false);
          ws.onclose = () => resolve(false);
        }),
    ),
  );
  return {
    opened: outcomes.filter(Boolean).length,
    close: () => {
      for (const ws of sockets) ws.close();
    },
  };
};

/**
 * A WebSocket upgrade written by hand, so that its path and its Upgrade
 * header are exactly as given; resolves to the status line's code, with the
 * connection left open until close().
 */
const rawUpgrade = (
  host: string,
  path: string,
  upgrade: string,
  ip?: string,
): Promise<{ status: number; close(): void }> =>
  new Promise((resolve, reject) => {
    const [hostname, port] = host.split(":");
    let text = "";
    let done = false;
    const finish = (status: number, close: () => void) => {
      if (done) return;
      done = true;
      resolve({ status, close });
    };
    Bun.connect({
      hostname: hostname!,
      port: Number(port),
      socket: {
        open(socket) {
          socket.write(
            `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\n` +
              `Upgrade: ${upgrade}\r\nSec-WebSocket-Version: 13\r\n` +
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
              (ip ? `X-Forwarded-For: ${ip}\r\nX-Real-IP: ${ip}\r\n` : "") +
              "\r\n",
          );
        },
        data(socket, data) {
          text += data.toString();
          const status = /^HTTP\/1\.1 (\d{3})/.exec(text);
          if (status)
            finish(Number(status[1]), () => {
              socket.end();
            });
        },
        close() {
          finish(0, () => undefined);
        },
        error(_socket, error) {
          reject(error);
        },
      },
    }).catch(reject);
  });

/** The worker (SERVER_ID) holding each identity's claim. */
const claims = async (ids: string[]) =>
  (
    await database!.client.query<{ serverId: string }>(
      `SELECT "serverId" FROM "Peer" WHERE id = ANY($1::uuid[])`,
      [ids],
    )
  ).rows.map(({ serverId }) => serverId);

/** The one worker holding the identities `count` fresh logins from `ip` claim. */
const holderOf = async (ip: string, count = 2) => {
  const ids = Array.from({ length: count }, newIdentity);
  const opened = await Promise.all(
    ids.map((id) => login({ host: proxyHost }, { ip, id })),
  );
  sessions.push(...opened);
  const holders = new Set(
    await claims(ids.map(({ publicKey }) => provisionalPeerId(publicKey))),
  );
  for (const session of opened) session.close();
  // Every socket of one source on one worker.
  expect({ ip, workers: holders.size }).toEqual({ ip, workers: 1 });
  return [...holders][0]!;
};

describeWithProxy("a port per worker behind the hosted proxy", () => {
  test("one address meets the one-worker socket limit, not the workers' sum", async () => {
    const first = await openSockets("198.51.100.7", 3 * PER_ADDRESS);
    expect(first.opened).toBe(PER_ADDRESS);
    first.close();
    // Another address of the same /24 has its own.
    const neighbour = await openSockets("198.51.100.9", 3 * PER_ADDRESS);
    expect(neighbour.opened).toBe(PER_ADDRESS);
    neighbour.close();
  }, 60_000);

  test("one /24 meets the one-worker aggregate limit, whichever of its addresses ask", async () => {
    const addresses = ["192.0.2.10", "192.0.2.11", "192.0.2.12", "192.0.2.13"];
    // 20 upgrades, five from each address (each within its own limit).
    const opened = await Promise.all(
      addresses.map((ip) => openSockets(ip, PER_ADDRESS)),
    );
    expect(opened.reduce((sum, { opened }) => sum + opened, 0)).toBe(
      PER_AGGREGATE,
    );
    for (const sockets of opened) sockets.close();
  }, 60_000);

  test("the /24s of one /16 spread over the workers", async () => {
    // Ten /24s of 100.77.0.0/16: on one worker of three once in 20,000 runs.
    const holders = new Set<string>();
    for (let i = 0; i < 10; i++)
      holders.add(await holderOf(`100.77.${String(i)}.1`, 1));
    expect(holders.size).toBeGreaterThan(1);
  }, 60_000);

  test("each /24 and /48 lands on its worker, the same one every time", async () => {
    // Ten aggregates, and in each a second address. Caddy's hash also covers
    // the workers' addresses, which the test picks at random, so which worker
    // an aggregate gets differs between runs.
    const aggregates = [
      ["203.0.113.9", "203.0.113.201"],
      ["198.18.0.5", "198.18.0.6"],
      ["100.64.1.1", "100.64.1.2"],
      ["44.10.0.7", "44.10.0.8"],
      ["81.2.69.142", "81.2.69.1"],
      ["2001:db8::42", "2001:db8:0:ffff::1"],
      ["2a01:4f8::7", "2a01:4f8:0:1::9"],
      ["2600:1f18:abcd::1", "2600:1f18:abcd:1::2"],
      ["2c0f::5", "2c0f:0:0:1::6"],
      ["2a02:c7f:1234:5678::1", "2a02:c7f:1234::2"],
    ];
    const placed = new Map<string, string>();
    for (const [ip, neighbour] of aggregates) {
      const holder = await holderOf(ip!);
      placed.set(ip!, holder);
      // The same worker again, and for another address of the aggregate.
      expect({ ip, again: await holderOf(ip!) }).toEqual({ ip, again: holder });
      expect({ neighbour, holder: await holderOf(neighbour!) }).toEqual({
        neighbour,
        holder,
      });
    }
    expect(new Set(placed.values()).size).toBeGreaterThan(1);
  }, 60_000);

  test("an upgrade anywhere but /ws is refused, by Caddy and by every worker", async () => {
    for (const path of ["/", "/other", "/ws/", "/health"]) {
      const proxied = await rawUpgrade(
        proxyHost,
        path,
        "websocket",
        "192.0.2.99",
      );
      proxied.close();
      expect({ path, status: proxied.status }).toEqual({ path, status: 426 });
      for (let i = 0; i < WORKERS; i++) {
        const direct = await rawUpgrade(
          `127.0.0.1:${String(base + i)}`,
          path,
          "websocket",
        );
        direct.close();
        expect({ path, worker: i, status: direct.status }).toEqual({
          path,
          worker: i,
          status: 400,
        });
      }
    }
  }, 60_000);

  test("an upgrade on /ws in any letter case takes the hashed route", async () => {
    // A /24 whose worker is not the first, which takes every other request.
    const first = (
      (await (
        await fetch(`http://127.0.0.1:${String(base)}/health`)
      ).json()) as { serverId: string }
    ).serverId;
    let ip: string | undefined;
    for (let i = 0; i < 12 && !ip; i++)
      if ((await holderOf(`198.19.${String(i)}.2`, 1)) !== first)
        ip = `198.19.${String(i)}.1`;
    expect(ip).toBeDefined();
    // The address's sockets but one, then one asking for "WebSocket".
    const ordinary = await openSockets(ip!, PER_ADDRESS - 1);
    expect(ordinary.opened).toBe(PER_ADDRESS - 1);
    const mixed = await rawUpgrade(proxyHost, "/ws", "WebSocket", ip);
    expect(mixed.status).toBe(101);
    // Counted by the same worker: the address is now at its limit there.
    const more = await openSockets(ip!, 1);
    expect(more.opened).toBe(0);
    for (const sockets of [ordinary, more]) sockets.close();
    mixed.close();
    // A worker reached directly reads the token without regard to case too.
    const direct = await rawUpgrade(
      `127.0.0.1:${String(base + 1)}`,
      "/ws",
      "WebSocket",
      "100.99.1.150", // a /24 no other test uses
    );
    expect(direct.status).toBe(101);
    direct.close();
  }, 60_000);
});
