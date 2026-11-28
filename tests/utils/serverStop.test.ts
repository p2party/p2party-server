import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "bun:test";

/**
 * Server stop (SOCKET_LINGER_MS in admission.ts lists it among the paths that
 * give up a seat). The check runs in a fresh process (serverStopProbe.ts),
 * which holds sockets in every state, stops the server and then returns, so
 * that a timer the stop leaves behind shows as a process that does not exit.
 */
const probe = join(
  dirname(fileURLToPath(import.meta.url)),
  "serverStopProbe.ts",
);

test("server stop: no byte holder, lingering timer or second release is left after it", async () => {
  const child = Bun.spawn([process.execPath, "--no-env-file", "run", probe], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      DATABASE_URL:
        "postgresql://unset:unset@127.0.0.1:1/unset?sslmode=disable",
      TRUST_LOCAL_PROXY: "true",
      MAX_CONNECTIONS: "4",
      MAX_SHARE_PERCENT_PER_AGGREGATE: "100",
      MAX_SHARE_PERCENT_PER_COARSE_PREFIX: "100",
      MAX_UNAUTHENTICATED_SHARE_PERCENT: "100",
      MAX_LINGERING_SHARE_PERCENT: "25",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  let printedAt = 0;
  const stdout = (async () => {
    let text = "";
    for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
      text += new TextDecoder().decode(chunk);
      if (!printedAt && text.includes("\n")) printedAt = performance.now();
    }
    return text;
  })();
  const exited = await Promise.race([
    child.exited.then(() => performance.now()),
    Bun.sleep(20_000).then(() => undefined),
  ]);
  if (exited === undefined) child.kill();
  const [text, stderr] = await Promise.all([
    stdout,
    new Response(child.stderr).text(),
  ]);
  const observed = JSON.parse(text.trim().split("\n").at(-1)!) as {
    states: Record<string, boolean>;
    before: Record<string, number>;
    after: Record<string, number>;
    releasedTwice: number;
    neverReleased: number;
    connectionsEnded: boolean[];
  };
  // Every state was held: 4 seats (one of them closed and lingering) and one
  // evicted socket in the lingering share.
  expect(observed.states, stderr).toEqual({
    evictedLingering: true,
    openIdle: true,
    openWithBytes: true,
    closedLingering: true,
    newcomerOpen: true,
  });
  expect(observed.before).toEqual({
    byteHolders: 5,
    connections: 4,
    unauthenticated: 4,
    lingering: 1,
  });
  // The stop ends every connection, so nothing can still hold bytes.
  expect(observed.connectionsEnded).toEqual([true, true, true, true, true]);
  expect(observed.after).toEqual({
    byteHolders: 0,
    connections: 0,
    unauthenticated: 0,
    lingering: 0,
  });
  expect(observed.releasedTwice).toBe(0);
  expect(observed.neverReleased).toBe(0);
  // No lingering timer is left: the process exits on its own, well before
  // SOCKET_LINGER_MS (30 s) would have passed.
  expect(exited).toBeDefined();
  expect(exited! - printedAt).toBeLessThan(2000);
}, 30_000);
