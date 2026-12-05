import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  isSocketOnlyWorker,
  portPerWorker,
  reusesPort,
  rolesOfWorker,
  signalingWorkersFor,
  sourceLimitDivisor,
  workerListenPort,
} from "../src/signalingWorkers";

const roles = (...names: string[]) => new Set(names);

describe("where the workers of one service listen", () => {
  test("a port per worker: worker i on PORT + i, each source's limits whole", () => {
    const env = { SIGNALING_WORKERS: "3", SIGNALING_PORT_PER_WORKER: "true" };
    expect(portPerWorker(env)).toBe(true);
    expect(reusesPort(env)).toBe(false);
    expect(sourceLimitDivisor(env)).toBe(1);
    expect(workerListenPort(3001, env)).toBe(3001);
    expect(workerListenPort(3001, { ...env, P2PARTY_WORKER_INDEX: "2" })).toBe(
      3003,
    );
    expect(() => workerListenPort(65534, env)).toThrow("65535");
  });

  test("a shared port: SO_REUSEPORT, each per-source limit divided among the workers", () => {
    const env = { SIGNALING_WORKERS: "3" };
    expect(reusesPort(env)).toBe(true);
    expect(sourceLimitDivisor(env)).toBe(3);
    expect(workerListenPort(3001, { ...env, P2PARTY_WORKER_INDEX: "2" })).toBe(
      3001,
    );
    expect(sourceLimitDivisor({})).toBe(1);
    expect(() => portPerWorker({ SIGNALING_PORT_PER_WORKER: "yes" })).toThrow();
  });

  test("with a port each, the first worker alone runs the introduction role and the ledger", () => {
    const env = { SIGNALING_WORKERS: "3", SIGNALING_PORT_PER_WORKER: "true" };
    const configured = roles("signal", "ledger", "introduce", "lookup");
    expect(signalingWorkersFor(env, configured)).toBe(3);
    expect([...rolesOfWorker(configured, env)].sort()).toEqual(
      ["introduce", "ledger", "lookup", "signal"].sort(),
    );
    const second = { ...env, P2PARTY_WORKER_INDEX: "1" };
    expect(isSocketOnlyWorker(second)).toBe(true);
    expect([...rolesOfWorker(configured, second)].sort()).toEqual([
      "lookup",
      "signal",
    ]);
    // On a shared port the role's requests could reach any worker.
    expect(() =>
      signalingWorkersFor({ SIGNALING_WORKERS: "3" }, configured),
    ).toThrow("introduce");
    // The relay supervises coturn: never more than one.
    expect(() => signalingWorkersFor(env, roles("signal", "relay"))).toThrow(
      "relay",
    );
  });
});

/** admissionLimits as a fresh process with `env` computes them. */
const limitsUnder = (env: Record<string, string>) => {
  const out = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `const a = await import(${JSON.stringify(join(import.meta.dir, "../src/utils/admission.ts"))});
       console.log(JSON.stringify({ ...a.admissionLimits, departures: a.MAX_DEPARTURE_FRAMES_PER_SOURCE_PER_MINUTE }));`,
    ],
    { env: { PATH: process.env.PATH ?? "", ...env } },
  );
  return JSON.parse(out.stdout.toString()) as Record<string, number>;
};

describe("per-source limits of workers sharing a port", () => {
  test("are divided by the workers, rounded up; with a port each they are whole", () => {
    const one = limitsUnder({});
    const shared = limitsUnder({ SIGNALING_WORKERS: "3" });
    const ported = limitsUnder({
      SIGNALING_WORKERS: "3",
      SIGNALING_PORT_PER_WORKER: "true",
    });
    for (const name of [
      "connectionsPerIp",
      "attemptsPerIpPerMinute",
      "attemptsPerAggregatePerMinute",
      "attemptsPerCoarsePrefixPerMinute",
      "newIdentitiesPerSourcePerMinute",
      "newIdentitiesPerAggregatePerMinute",
      "newIdentitiesPerCoarsePrefixPerMinute",
      "newMembershipsPerSourcePerMinute",
      "newMembershipsPerAggregatePerMinute",
      "newMembershipsPerCoarsePrefixPerMinute",
      "departures",
    ]) {
      expect({ name, value: shared[name] }).toEqual({
        name,
        value: Math.ceil(one[name]! / 3),
      });
      expect({ name, value: ported[name] }).toEqual({ name, value: one[name] });
    }
    // 32 sockets an address: 11 a worker, 33 across three.
    expect(shared.connectionsPerIp).toBe(11);
    // Shares of the worker's own table and per-identity limits are unchanged.
    for (const name of [
      "connections",
      "aggregateSharePercent",
      "coarseSharePercent",
      "connectionsPerIdentity",
      "messagesPerIdentityPerMinute",
      "newIdentitiesPerMinute",
    ])
      expect({ name, value: shared[name] }).toEqual({ name, value: one[name] });
  });
});
