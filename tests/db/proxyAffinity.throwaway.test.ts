/**
 * A service with a port per worker behind the hosted Caddy configuration
 * (deploy/ansible/templates/Caddyfile.j2, rendered here by Ansible): every
 * WebSocket from one source reaches one worker, so the per-source limits hold
 * exactly as with one worker, and two sources reach their workers the same
 * way every time. Runs only where `caddy` and `ansible` are installed, beside
 * a throwaway PostgreSQL. Caddy trusts X-Forwarded-For from loopback here
 * (as it would trust an outer proxy), so the test can speak for many clients;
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

const tools = Bun.which("caddy") && Bun.which("ansible");
const describeWithProxy = tools ? describeWithThrowawayPostgres : describe.skip;

/** Sockets one address may hold: MAX_CONNECTIONS_PER_IP, lowered for the test. */
const PER_ADDRESS = 5;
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

  // The production template, rendered for this service.
  writeFileSync(
    join(dir, "vars.json"),
    JSON.stringify({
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
  // Local only: plain HTTP on a loopback port, no admin endpoint, a log
  // directory of its own, and X-Forwarded-For trusted from loopback.
  const rendered = readFileSync(join(dir, "Caddyfile"), "utf8")
    .replace(
      /^\{\n/m,
      "{\n\tadmin off\n\tauto_https off\n\tservers {\n\t\ttrusted_proxies static 127.0.0.1/32 ::1/128\n\t\tclient_ip_headers X-Forwarded-For\n\t}\n",
    )
    .replace("signaling.test {", `http://${proxyHost} {`)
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
        PORT: String(base),
        SIGNALING_HOST: proxyHost,
        SIGNALING_BIND_HOST: "127.0.0.1",
        TRUST_LOCAL_PROXY: "true",
        SIGNALING_WORKERS: String(WORKERS),
        SIGNALING_PORT_PER_WORKER: "true",
        MAX_CONNECTIONS_PER_IP: String(PER_ADDRESS),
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

/** The worker (SERVER_ID) holding each identity's claim. */
const claims = async (ids: string[]) =>
  (
    await database!.client.query<{ serverId: string }>(
      `SELECT "serverId" FROM "Peer" WHERE id = ANY($1::uuid[])`,
      [ids],
    )
  ).rows.map(({ serverId }) => serverId);

describeWithProxy("a port per worker behind the hosted proxy", () => {
  test("one source opening many sockets meets the one-worker limit, not the workers' sum", async () => {
    const first = await openSockets("198.51.100.7", 3 * PER_ADDRESS);
    expect(first.opened).toBe(PER_ADDRESS);
    first.close();
    // Another address of the same /16 shares no address budget: it has its own.
    const neighbour = await openSockets("198.51.200.9", 3 * PER_ADDRESS);
    expect(neighbour.opened).toBe(PER_ADDRESS);
    neighbour.close();
  }, 60_000);

  test("two sources land on their workers, the same ones every time", async () => {
    // Ten coarse prefixes, and in each a second address of the same /16 or
    // /32. Caddy's hash also covers the workers' addresses, which the test
    // picks at random, so which worker a prefix gets differs between runs;
    // ten prefixes all on one of three workers would happen once in 20,000.
    const prefixes = [
      ["203.0.113.9", "203.0.7.1"],
      ["192.0.2.77", "192.0.250.3"],
      ["198.18.0.5", "198.18.99.6"],
      ["100.64.1.1", "100.64.200.2"],
      ["44.10.0.7", "44.10.3.8"],
      ["81.2.69.142", "81.2.1.1"],
      ["2001:db8::42", "2001:db8:ffff::1"],
      ["2a01:4f8::7", "2a01:4f8:c0c::9"],
      ["2600:1f18::1", "2600:1f18:abcd::2"],
      ["2c0f:fb50::3", "2c0f:fb50:1::4"],
    ];
    const holderOf = async (ip: string) => {
      const ids = Array.from({ length: 2 }, newIdentity);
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
    const placed = new Map<string, string>();
    for (const [ip, neighbour] of prefixes) {
      const holder = await holderOf(ip!);
      placed.set(ip!, holder);
      // The same worker again, and for another address of the prefix.
      expect({ ip, again: await holderOf(ip!) }).toEqual({ ip, again: holder });
      expect({ neighbour, holder: await holderOf(neighbour!) }).toEqual({
        neighbour,
        holder,
      });
    }
    // The sources do not all land on one worker.
    expect(new Set(placed.values()).size).toBeGreaterThan(1);
  }, 60_000);
});
