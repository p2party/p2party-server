import { expect, test } from "bun:test";
import { join } from "node:path";

const valid = {
  DATABASE_URL: "postgresql://u:config-secret@127.0.0.1:1/app?sslmode=disable",
  SIGNALING_HOST: "relay.example:8443",
  PORT: "3001",
  DOOR_TAG_SECRET: "a door tag secret of more than 32 bytes",
};

const check = (env: Record<string, string>, args = ["--check-config"]) =>
  Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "../src/index.ts"),
      ...args,
    ],
    {
      env,
      timeout: 5_000,
      stdout: "pipe",
      stderr: "pipe",
    },
  );

test("checks the worker environment without a reachable database", () => {
  const result = check(valid);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString().trim()).toBe("p2party: configuration valid");
});

test("rejects invalid staged settings without disclosing credentials", () => {
  for (const [name, value] of [
    ["SIGNALING_HOST", "bad/path"],
    ["DATABASE_URL", "bad config-secret"],
    ["DATABASE_URL", "https://u:config-secret@relay.example/db"],
    [
      "DATABASE_URL",
      "postgresql://u:config-secret@127.0.0.1:1/app?sslrootcert=/missing/p2party-test-ca",
    ],
    ["PORT", "3001oops"],
    ["MAX_CONNECTIONS", "unknown"],
    ["SIGNALING_WORKERS", "0"],
    ["SIGNALING_WORKERS", "65"],
    ["SIGNALING_PORT_PER_WORKER", "yes"],
    ["SIGNALING_TRUSTED_ORIGINS", "p2party.com"],
    ["SIGNALING_ALLOWED_ORIGINS", "https://p2party.com/app"],
    [
      "DATABASE_URL",
      "postgresql://u:config-secret@127.0.0.1:1/app?sslmode=disable&connection_limit=0",
    ],
  ] as const) {
    const result = check({ ...valid, [name]: value });
    expect(result.exitCode, name).toBe(1);
    expect(result.stderr.toString(), name).not.toContain("config-secret");
  }
});

test("the signaling role refuses to start without DOOR_TAG_SECRET, or with a short one", () => {
  const { DOOR_TAG_SECRET: _, ...unset } = valid;
  const missing = check(unset);
  expect(missing.exitCode).toBe(1);
  expect(missing.stderr.toString()).toContain("DOOR_TAG_SECRET must be set");
  expect(missing.stderr.toString()).not.toContain("config-secret");
  const runtime = check(unset, []);
  expect(runtime.exitCode).toBe(1);
  expect(runtime.stderr.toString()).toContain("DOOR_TAG_SECRET must be set");
  const noLedger = check(unset, ["--check-ledger-state"]);
  expect(noLedger.exitCode).toBe(1);
  expect(noLedger.stderr.toString()).toContain("Native ledger is disabled");
  const short = check({ ...valid, DOOR_TAG_SECRET: "too short" });
  expect(short.exitCode).toBe(1);
  expect(short.stderr.toString()).not.toContain("too short");
});

test("a port per worker needs every worker's port and takes the introduction role on the first", () => {
  const ported = {
    ...valid,
    SIGNALING_WORKERS: "3",
    SIGNALING_PORT_PER_WORKER: "true",
  };
  expect(check({ ...ported, PORT: "65534" }).exitCode).toBe(1);
  expect(check({ ...ported, PORT: "65533" }).exitCode).toBe(0);
  // On a shared port the introduction role would reach any worker.
  const introduce = { P2PARTY_ROLES: "signal,introduce" };
  expect(
    check({ ...valid, SIGNALING_WORKERS: "3", ...introduce }).stderr.toString(),
  ).toContain("introduce");
});

test("DOOR_TAG_SECRET shorter than 32 bytes is refused at start", () => {
  const result = check({ ...valid, DOOR_TAG_SECRET: "too short" });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).not.toContain("too short");
});
