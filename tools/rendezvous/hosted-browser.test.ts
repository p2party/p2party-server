import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { createServer } from "node:net";
import {
  freshDatabase,
  throwawayServerUrl,
} from "../../tests/db/throwawayPostgres";
import pilot from "../../deploy/rendezvous/pilot.json";

// APP_URL points to a built website preview. The public store names are mapped
// to this test's local TLS proxy in Chromium. Each child runs the release build.
const bundle = process.env.P2PARTY_RENDEZVOUS_BUILD;
const site = process.env.P2PARTY_RENDEZVOUS_SITE;
async function availablePort() {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw Error("No loopback port");
  await new Promise<void>((done) => listener.close(() => done()));
  return address.port;
}

const scenarios = [
  [
    "four hosted introductions share two workers without Hazel and five direct conversations continue",
    "e2e/hosted-blind-chat.mjs",
  ],
  [
    "a member-kept invitation reports a refused booking, both browsers’ connection stages and verified delivery",
    "e2e/private-group-invitation.mjs",
  ],
] as const;
test.skipIf(!throwawayServerUrl || !bundle || !site).each(scenarios)(
  "%s",
  async (_description, script) => {
    const app = new URL(process.env.APP_URL ?? "http://127.0.0.1:5379");
    if (app.hostname !== "127.0.0.1")
      throw Error("Use a loopback website preview");
    const dir = await mkdtemp(join(tmpdir(), "p2party-hosted-"));
    const db = await freshDatabase([]);
    const children: Bun.Subprocess[] = [];
    let proxy: ReturnType<typeof Bun.serve> | undefined;
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      const makeProcess = (file: string, env: Record<string, string>) => {
        const proc = Bun.spawn([process.execPath, resolve(bundle!, file)], {
          cwd: resolve(bundle!),
          env: { ...process.env, ...env },
          stdout: "ignore",
          stderr: "inherit",
        });
        children.push(proc);
        return proc;
      };
      const ports: number[] = [];
      for (const [i, origin] of pilot.stores.entries()) {
        const port = await availablePort();
        makeProcess("store.mjs", {
          P2PARTY_STORE_PROTOTYPE: "1",
          P2PARTY_STORE_OPEN_ALLOCATION: "1",
          P2PARTY_STORE_PORT: String(port),
          P2PARTY_STORE_PUBLIC_ORIGIN: origin,
          P2PARTY_STORE_WINDOW_MS: String(pilot.windowMs),
          P2PARTY_STORE_DELIVERY_PROFILE: "experimental-compact-v1",
          P2PARTY_STORE_DB: join(dir, i + ".sqlite"),
          P2PARTY_STORE_KEY_FILE: join(dir, i + ".key"),
        });
        ports.push(port);
      }
      const workers: number[] = [];
      for (let i = 0; i < 2; i++) {
        const port = await availablePort();
        makeProcess("gateway.mjs", {
          DATABASE_URL: db.url,
          RENDEZVOUS_PORT: String(port),
          RENDEZVOUS_STORE_PORTS: ports.join(","),
          RENDEZVOUS_RECEIVERS: "",
        });
        workers.push(port);
      }
      const cert = join(dir, "cert.pem"),
        key = join(dir, "key.pem");
      const certificate = Bun.spawn(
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
          "-keyout",
          key,
          "-out",
          cert,
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
      expect(await certificate.exited).toBe(0);
      for (const port of workers) {
        for (let attempt = 0; ; attempt++) {
          if (children.some((p) => p.exitCode !== null))
            throw Error("A fixture service exited");
          const ready = await fetch(
            "http://127.0.0.1:" + port + "/service/terms",
            {
              headers: { host: new URL(pilot.stores[0]).host },
            },
          ).then(
            (r) => r.ok,
            () => false,
          );
          if (ready) break;
          if (attempt === 99) throw Error("The gateway did not become ready");
          await Bun.sleep(100);
        }
      }
      const requests = workers.map(() => 0);
      let next = 0;
      proxy = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: { key: Bun.file(key), cert: Bun.file(cert) },
        fetch(req) {
          const i = next++ % workers.length;
          requests[i]++;
          return fetch(
            "http://127.0.0.1:" + workers[i] + new URL(req.url).pathname,
            {
              method: req.method,
              headers: req.headers,
              body: req.body,
              redirect: "error",
              signal: req.signal,
            },
          );
        },
      });
      const browser = Bun.spawn(["node", script], {
        cwd: resolve(site!),
        env: {
          ...process.env,
          APP_URL: app.origin,
          BROWSER: "chromium",
          BLIND_GUEST_BROWSER: "chromium",
          BLIND_HOSTED_LOOPBACK_PORT: String(proxy.port),
          BLIND_CAPACITY_ROOMS: "4",
        },
        stdout: "inherit",
        stderr: "inherit",
      });
      children.push(browser);
      expect(await browser.exited).toBe(0);
      expect(requests.every((count) => count > 0)).toBe(true);
      console.log("Requests handled per local gateway", requests);
    } finally {
      await proxy?.stop(true);
      for (const child of children) if (child.exitCode === null) child.kill();
      await Promise.all(children.map((child) => child.exited));
      await db.drop();
      await rm(dir, { recursive: true, force: true });
    }
  },
  180000,
);
