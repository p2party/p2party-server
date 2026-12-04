import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { archiveCheckpoints } from "./epoch";
import { openCore, storeGeneration, storeProfile } from "./identity";
import { StoreSession } from "./session";

export function storeDirectories(env: NodeJS.ProcessEnv): string[] {
  const dirs =
    env.RENDEZVOUS_STORE_STATE_DIRS?.split(",") ??
    [1, 2].map((n) =>
      join(
        env.P2PARTY_STATE_DIR ||
          join(
            env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
            "p2party",
          ),
        "store-" + n,
      ),
    );
  if (
    dirs.length !== 2 ||
    dirs.some((dir) => !dir.startsWith("/")) ||
    dirs[0] === dirs[1]
  )
    throw Error(
      "Expected two distinct absolute hosted store state directories",
    );
  return dirs;
}
export function storeKeyPath(root: string, generation: string) {
  return join(root, "chain-" + generation, "store.key");
}
async function startStore(
  url: string,
  origin: string,
  internal: string,
  root: string,
) {
  let session: StoreSession | null = null;
  let binding: Bun.Server<undefined> | undefined;
  let generation = "",
    closed = false;
  let timers: Timer[] = [];
  let inFlight: Promise<void> | undefined;
  const deactivate = () => {
    for (const timer of timers) clearInterval(timer);
    timers = [];
    const previous = binding;
    binding = undefined;
    void previous?.stop(true);
  };
  const stopOwner = async () => {
    deactivate();
    const prior = session;
    session = null;
    await prior?.close();
  };
  const elect = async () => {
    const next = storeGeneration(new Date());
    if ((session?.live && next === generation) || closed) return;
    await stopOwner();
    if (closed) return;
    session = await StoreSession.acquire(url, origin, deactivate);
    if (!session) return; // A sibling worker serves this origin on its shared host loopback port.
    try {
      const chainDir = join(root, "chain-" + next),
        seedPath = storeKeyPath(root, next);
      const known = await session.run(
        async (c) =>
          (
            await c.query(
              "SELECT source_digest FROM p2party_store.chain WHERE origin=$1 AND generation=$2",
              [origin, next],
            )
          ).rows[0],
      );
      if (existsSync(join(chainDir, "store.sqlite")) && !known?.source_digest)
        throw Error(
          "Import this stopped prototype store before starting its PostgreSQL signer",
        );
      if (!existsSync(seedPath)) {
        if (known)
          throw Error("Existing hosted store is missing its signing seed");
        mkdirSync(chainDir, { recursive: true, mode: 0o700 });
        writeFileSync(seedPath, randomBytes(32), {
          mode: 0o600,
          flag: "wx",
          flush: true,
        });
      }
      const active = session,
        profile = await storeProfile();
      const core = await openCore(active, profile, {
        origin,
        generation: next,
        seed: readFileSync(seedPath),
      });
      if (!active.live || closed)
        throw Error("Hosted store startup interrupted");
      const ready = () =>
        active.live && !closed && next === storeGeneration(new Date());
      const unavailable = () =>
        new Response(null, { status: 503, headers: { "retry-after": "1" } });
      binding = Bun.serve({
        hostname: "127.0.0.1",
        port: Number(new URL(internal).port),
        maxRequestBodySize: 1052672,
        async fetch(req) {
          if (!ready()) return unavailable();
          const response = await core.fetch(req);
          return ready() ? response : unavailable();
        },
      });
      generation = next;
      const tick = (fn: () => Promise<unknown>, ms: number) => {
        let pending = false;
        timers.push(
          setInterval(() => {
            if (!ready() || pending) return;
            pending = true;
            void fn()
              .catch(() => {
                if (ready())
                  console.error(
                    "p2party: hosted store background operation failed",
                  );
              })
              .finally(() => {
                pending = false;
              });
          }, ms),
        );
      };
      tick(core.finalize, core.finalizeMs);
      tick(core.sweep, core.sweepMs);
      // Earlier generations use unrelated signing keys and the previous prototype
      // discarded their windows on the 1st and 15th. Keep the offline source copy.
      await active.transaction(async (c) => {
        await archiveCheckpoints(c, origin, next, true);
        await c.query(
          "DELETE FROM p2party_store.chain WHERE origin=$1 AND generation<$2",
          [origin, next],
        );
      });
    } catch (error) {
      await stopOwner();
      throw error;
    }
  };
  const runElection = () =>
    (inFlight ??= elect().finally(() => {
      inFlight = undefined;
    }));
  await runElection();
  const retry = setInterval(
    () =>
      void runElection().catch(() =>
        console.error("p2party: hosted store ownership recovery failed"),
      ),
    1000,
  );
  return async () => {
    closed = true;
    clearInterval(retry);
    deactivate();
    await inFlight?.catch(() => {});
    await stopOwner();
  };
}
export async function openHostedStores(
  env: NodeJS.ProcessEnv,
  origins: string[],
  upstreams: string[],
) {
  const dirs = storeDirectories(env),
    stops: (() => Promise<void>)[] = [];
  const close = () => Promise.all(stops.map((stop) => stop())).then(() => {});
  try {
    for (let i = 0; i < origins.length; i++)
      stops.push(
        await startStore(
          env.RENDEZVOUS_DATABASE_URL ?? env.DATABASE_URL ?? "",
          origins[i],
          upstreams[i],
          dirs[i],
        ),
      );
  } catch (error) {
    await close();
    throw error;
  }
  return { close };
}
