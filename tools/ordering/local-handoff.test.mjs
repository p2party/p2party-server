import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = resolve("tools/ordering/local-payments.sh");
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const call = async (...args) =>
  JSON.parse((await run(cli, args, { timeout: 60000 })).stdout);

test(
  "old stake authorizes rotated peers that certify a second wallet payment and the original history",
  { timeout: 95000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "p2party-succession-")),
      dir = join(root, "network");
    let running;
    async function stop() {
      if (!running) return;
      const current = running;
      running = undefined;
      current.child.kill("SIGTERM");
      const [code] = await current.exited;
      assert.equal(code, 0);
    }
    t.after(async () => {
      try {
        await stop();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
    async function start(directory, pins) {
      const child = spawn(cli, ["start", directory], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      let errors = "";
      child.stderr.on("data", (data) => {
        errors = (errors + data).slice(-2000);
      });
      running = { child, exited: once(child, "exit") };
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) throw Error(errors);
        try {
          const status = await (
            await fetch("http://127.0.0.1:" + pins.ports[0] + "/status", {
              signal: AbortSignal.timeout(700),
            })
          ).json();
          if (
            status.ready &&
            status.registryId === (pins.activeRegistryId ?? pins.registryId)
          )
            return;
        } catch {}
        await sleep(60);
      }
      throw Error("Validators failed to start: " + errors);
    }
    const old = await call("init", dir, "300");
    await start(dir, old);
    const first = await call("sign", dir, "1");
    assert.equal((await call("submit", dir, "1")).status, "queued");
    const receipt = await call("receipt", dir, "1");
    assert.equal(receipt.verified.id, first.moveId);
    const close = await call("prepare", dir);
    assert.equal(close.checkpoint.height, "0x5");
    await stop();
    const operators = ["0", "1", "2", "3"];
    await Promise.all(operators.map((i) => call("bond", dir, i)));
    await Promise.all(["0", "1"].map((i) => call("endorse", dir, i)));
    await assert.rejects(call("handoff", dir), (e) => /quorum/i.test(e.stderr));
    const vote = await call("endorse", dir, "2");
    assert.deepEqual(await call("endorse", dir, "2"), vote);
    const next = await call("handoff", dir);
    assert.equal(next.epoch, 2);
    const fresh = json(join(next.directory, "pins.json"));
    assert.equal(fresh.registryId, old.registryId);
    assert.equal(fresh.genesisHash, old.genesisHash);
    assert.notEqual(fresh.activeRegistryId, old.registryId);
    const proof = json(join(next.directory, "handoff.json"));
    const keys = new Set(
      proof.bootstrapManifest.bonds.map((b) => b.validatorPublicKey),
    );
    assert.ok(
      proof.steps[0].manifest.bonds.every(
        (b) => !keys.has(b.validatorPublicKey),
      ),
    );
    await start(next.directory, fresh);
    const second = await call("sign", next.directory, "2");
    assert.equal((await call("submit", next.directory, "2")).status, "queued");
    const paid = await call("receipt", next.directory, "2");
    assert.equal(paid.verified.id, second.moveId);
    assert.equal(paid.verified.index, "0x9");
    assert.equal(paid.verified.checkpoint.height, "0xa");
    const carried = await call("receipt", next.directory, "1");
    assert.equal(carried.verified.id, receipt.verified.id);
    assert.equal(carried.verified.index, receipt.verified.index);
    assert.notEqual(
      carried.verified.checkpoint.committeeId,
      receipt.verified.checkpoint.committeeId,
    );
    await stop();
    assert.deepEqual(await call("verify", next.directory, "2"), paid.verified);
    assert.deepEqual(
      await call("verify", next.directory, "1"),
      carried.verified,
    );
    copyFileSync(
      join(dir, "receipt-1.json"),
      join(next.directory, "receipt-1.json"),
    );
    await assert.rejects(call("verify", next.directory, "1"), (err) =>
      /Execution context differs from committee/.test(err.stderr),
    );
  },
);
