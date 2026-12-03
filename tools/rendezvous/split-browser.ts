import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { splitOperator } from "../../tests/utils/splitOperator";
import { loopbackStun } from "./loopbackStun";

export async function splitBrowserFixture(build: string) {
  const entry = resolve(build, "p2party-server.mjs");
  const dir = await mkdtemp(join(tmpdir(), "p2party-split-browser-"));
  const operators: Awaited<ReturnType<typeof splitOperator>>[] = [];
  const frontends: Bun.Server<undefined>[] = [];
  let stun: Awaited<ReturnType<typeof loopbackStun>> | undefined;
  const close = async () => {
    await Promise.all(frontends.map((s) => s.stop(true)));
    await stun?.close();
    await Promise.all(operators.map((o) => o.stop()));
    await rm(dir, { recursive: true, force: true });
  };
  try {
    const key = join(dir, "key.pem"),
      cert = join(dir, "cert.pem");
    const openssl = Bun.spawn(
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
    if ((await openssl.exited) !== 0)
      throw Error("Could not create fixture TLS certificate");
    stun = await loopbackStun();
    const config = [];
    for (const name of ["primary", "secondary"]) {
      const op = await splitOperator(name, entry);
      operators.push(op);
      const hosts = new Set(
        [op.origin, ...op.origins].map((s) => new URL(s).host),
      );
      const proxy = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: { key: Bun.file(key), cert: Bun.file(cert) },
        fetch(req) {
          const url = new URL(req.url);
          if (!hosts.has(req.headers.get("host") ?? ""))
            return new Response(null, { status: 404 });
          return fetch(
            "http://127.0.0.1:" + op.port + url.pathname + url.search,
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
      frontends.push(proxy);
      config.push({
        name,
        origin: op.origin,
        store: op.origins[0],
        backupStore: op.origins[1],
        port: proxy.port!,
      });
    }
    return {
      env: {
        SPLIT_OPERATOR_CONFIG: JSON.stringify(config),
        BLIND_HOSTED_LOOPBACK_STUN_PORT: String(stun.port),
      },
      close,
    };
  } catch (e) {
    await close();
    throw e;
  }
}
if (import.meta.main) {
  const build = process.env.P2PARTY_RENDEZVOUS_BUILD;
  if (!build || process.argv[2] !== "--serve")
    throw Error("Set P2PARTY_RENDEZVOUS_BUILD and run with --serve");
  const fixture = await splitBrowserFixture(build);
  try {
    console.log(JSON.stringify(fixture.env));
    await new Promise<void>((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
  } finally {
    await fixture.close();
  }
}
