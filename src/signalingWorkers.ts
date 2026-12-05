import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Subprocess } from "bun";

import { SERVER_ID } from "./serverId";
import { describeError } from "./utils/logError";

/**
 * Several signaling processes on one host, from one service.
 *
 * With SIGNALING_WORKERS=N (N > 1) the process systemd starts is the first
 * worker. Once it serves, it starts N - 1 more copies of the same program,
 * each on its own core with its own event loop. They form one service: each
 * claims its peers in PostgreSQL under its own SERVER_ID, as separate workers
 * always have, and they hand frames to each other over local Unix sockets in
 * SIGNALING_SIBLING_DIR (siblings.ts, pubsub.ts). Session and room fencing
 * between them are PostgreSQL's row and advisory locks, as between any two
 * workers (membershipTransaction.ts).
 *
 * Where the workers listen (SIGNALING_PORT_PER_WORKER):
 *
 * - `true`: worker i on PORT + i. A proxy in front sends every connection
 *   from one aggregate (IPv4 /24, IPv6 /48) to one worker (the hosted Caddy
 *   hashes it, deploy/ansible/templates/Caddyfile.j2), so the address-key
 *   and aggregate limits hold exactly as with one worker. One coarse prefix
 *   (IPv4 /16, IPv6 /32) spreads over the workers, so its limits are divided
 *   among them (admission.ts, coarsePrefixLimitDivisor) and hold in total
 *   only approximately. Every other request goes to the first worker, which
 *   alone runs the introduction role and the ledger and publishes the
 *   operator directory.
 * - `false` (the default): all on PORT with SO_REUSEPORT (Bun.serve's
 *   reusePort), for a deployment without such a proxy. The kernel spreads one
 *   source's connections over the workers at random, so each per-source limit
 *   is divided among them (admission.ts, sourceLimitDivisor): the total a
 *   source gets is the configured limit only approximately.
 *
 * The first worker restarts a worker that exits, after a delay that doubles
 * with each exit within a minute (up to 30 s), and on SIGTERM stops them
 * all. A worker whose first worker has gone stops itself.
 */

/** The workers one service runs, from SIGNALING_WORKERS (1–64, default 1). */
export const signalingWorkerCount = (
  env: NodeJS.ProcessEnv = process.env,
): number => {
  const raw = env.SIGNALING_WORKERS;
  if (raw === undefined) return 1;
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > 64)
    throw new Error("SIGNALING_WORKERS must be an integer from 1 to 64");
  return Number(raw);
};

/** This worker's index: 0 for the first, the one systemd started. */
export const signalingWorkerIndex = (
  env: NodeJS.ProcessEnv = process.env,
): number => {
  const raw = env.P2PARTY_WORKER_INDEX;
  return raw && /^[1-9][0-9]*$/.test(raw) ? Number(raw) : 0;
};

/** Whether each worker listens on its own port (SIGNALING_PORT_PER_WORKER). */
export const portPerWorker = (
  env: NodeJS.ProcessEnv = process.env,
): boolean => {
  const raw = env.SIGNALING_PORT_PER_WORKER;
  if (raw === undefined) return false;
  if (raw !== "true" && raw !== "false")
    throw new Error("SIGNALING_PORT_PER_WORKER must be true or false");
  return raw === "true";
};

/** Whether this process binds its port with SO_REUSEPORT. */
export const reusesPort = (env: NodeJS.ProcessEnv = process.env): boolean =>
  signalingWorkerCount(env) > 1 && !portPerWorker(env);

/**
 * The divisor of the address-key and aggregate limits in this worker: the
 * number of workers sharing one port, over which the kernel spreads a
 * source's connections; 1 when each aggregate reaches one worker.
 */
export const sourceLimitDivisor = (
  env: NodeJS.ProcessEnv = process.env,
): number => (reusesPort(env) ? signalingWorkerCount(env) : 1);

/**
 * The divisor of the coarse-prefix limits in this worker: the number of
 * workers, in either mode. The proxy places each aggregate, not each coarse
 * prefix, so that a carrier's NAT pool spreads over the workers; one coarse
 * prefix then reaches several.
 */
export const coarsePrefixLimitDivisor = (
  env: NodeJS.ProcessEnv = process.env,
): number => signalingWorkerCount(env);

/** The port this worker listens on: PORT, or PORT + its index. */
export const workerListenPort = (
  base: number,
  env: NodeJS.ProcessEnv = process.env,
): number => {
  if (signalingWorkerCount(env) === 1 || !portPerWorker(env)) return base;
  if (base + signalingWorkerCount(env) - 1 > 65535)
    throw new Error("PORT + SIGNALING_WORKERS - 1 must be at most 65535");
  return base + signalingWorkerIndex(env);
};

/**
 * Whether this worker serves only signaling WebSockets: a worker other than
 * the first, with a port of its own. The proxy sends it nothing else.
 */
export const isSocketOnlyWorker = (
  env: NodeJS.ProcessEnv = process.env,
): boolean =>
  signalingWorkerCount(env) > 1 &&
  portPerWorker(env) &&
  signalingWorkerIndex(env) > 0;

/**
 * The roles this worker runs. A socket-only worker leaves the introduction
 * role and the ledger to the first worker, which alone receives their
 * requests: the gateways' funded reservations on PORT, the ledger RPC through
 * the proxy and the Hazel replica on PORT.
 */
export const rolesOfWorker = (
  roles: ReadonlySet<string>,
  env: NodeJS.ProcessEnv = process.env,
): Set<string> => {
  const own = new Set(roles);
  if (isSocketOnlyWorker(env)) {
    own.delete("introduce");
    own.delete("ledger");
  }
  return own;
};

/**
 * The id /health reports: the first worker's SERVER_ID for every worker of
 * one service, so a health read through the load balancer names the service
 * a direct read on its port named, whichever worker answers.
 */
export const healthServerId = (env: NodeJS.ProcessEnv = process.env): string =>
  env.P2PARTY_WORKER_GROUP ?? SERVER_ID;

/**
 * The number of workers this service runs, after refusing roles that must
 * run once per host and cannot be: the relay (it supervises coturn) always,
 * and the introduction role on a shared port, where its requests would reach
 * any worker. With a port per worker the first worker runs it alone. 1 for a
 * service without the signaling role.
 */
export const signalingWorkersFor = (
  env: NodeJS.ProcessEnv,
  roles: ReadonlySet<string>,
): number => {
  const count = signalingWorkerCount(env);
  portPerWorker(env); // refuses a malformed setting, whatever the count
  if (count === 1 || !roles.has("signal")) return 1;
  const single = ["relay", ...(portPerWorker(env) ? [] : ["introduce"])].filter(
    (role) => roles.has(role),
  );
  if (single.length > 0)
    throw new Error(
      `SIGNALING_WORKERS > 1 needs P2PARTY_ROLES without ${single.join(" and ")}${portPerWorker(env) ? "" : " (or SIGNALING_PORT_PER_WORKER=true for introduce)"}; run those in their own service`,
    );
  return count;
};

/**
 * In the first worker of several, before it starts: the siblings' directory
 * (SIGNALING_SIBLING_DIR, or a new private one) and the group id the others
 * inherit through the environment.
 */
export const prepareFirstWorker = (
  env: NodeJS.ProcessEnv,
): { removeDirectory(): void } => {
  const created = env.SIGNALING_SIBLING_DIR
    ? undefined
    : mkdtempSync(join(tmpdir(), "p2party-signaling-"));
  if (created) env.SIGNALING_SIBLING_DIR = created;
  env.P2PARTY_WORKER_GROUP = SERVER_ID;
  return {
    /** Remove the directory this worker created, once every worker stopped. */
    removeDirectory: () => {
      if (created) rmSync(created, { recursive: true, force: true });
    },
  };
};

/** The command that starts another copy of this program. */
const workerCommand = (): string[] =>
  // A compiled binary is its own entry point; under `bun run`, run the entry
  // module again, reading no .env (the environment is passed whole).
  Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:/~BUN/")
    ? [process.execPath]
    : [process.execPath, "--no-env-file", "run", Bun.main];

const RESTART_MIN_MS = 1_000;
const RESTART_MAX_MS = 30_000;

/**
 * Start workers 1 to count - 1 and keep them running; stop() ends them with
 * SIGTERM and resolves once all have exited.
 */
export const startSiblingWorkers = (
  count: number,
  env: NodeJS.ProcessEnv = process.env,
): { stop(): Promise<void> } => {
  const children = new Map<number, Subprocess>();
  const exits: number[] = [];
  let stopping = false;
  const spawn = (index: number): void => {
    if (stopping) return;
    let child: Subprocess;
    try {
      child = Bun.spawn({
        cmd: workerCommand(),
        env: { ...env, P2PARTY_WORKER_INDEX: String(index) },
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
        onExit: (_process, code, signal) => {
          if (children.get(index) === child) children.delete(index);
          if (stopping) return;
          const now = performance.now();
          exits.push(now);
          while (exits.length && now - exits[0]! > 60_000) exits.shift();
          const delay = Math.min(
            RESTART_MAX_MS,
            RESTART_MIN_MS * 2 ** (exits.length - 1),
          );
          console.error(
            `p2party: signaling worker ${String(index)} exited (${String(code ?? signal)}); starting it again in ${String(delay)} ms`,
          );
          setTimeout(() => {
            spawn(index);
          }, delay).unref();
        },
      });
    } catch (error) {
      console.error(
        `p2party: could not start signaling worker ${String(index)}`,
        describeError(error),
      );
      setTimeout(() => {
        spawn(index);
      }, RESTART_MAX_MS).unref();
      return;
    }
    children.set(index, child);
  };
  for (let index = 1; index < count; index++) spawn(index);
  return {
    stop: async () => {
      stopping = true;
      const running = [...children.values()];
      for (const child of running) child.kill("SIGTERM");
      await Promise.all(running.map((child) => child.exited));
    },
  };
};

/**
 * In a worker the first worker started: stop when that worker is gone
 * (this process was handed to another parent), as systemd's control group
 * would stop it, so that no worker outlives its service.
 */
export const followFirstWorker = (stop: () => void): void => {
  const parent = process.ppid;
  const watch = setInterval(() => {
    if (process.ppid !== parent) {
      clearInterval(watch);
      stop();
    }
  }, 1_000);
  watch.unref();
};
