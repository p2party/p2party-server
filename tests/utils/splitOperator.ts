import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { descriptorPath, verifyDescriptor } from "../../src/directory";
import { freePort } from "../db/freePort";
import { freshDatabase, repositoryRoot } from "../db/throwawayPostgres";

export async function splitOperator(name: string, entry = "src/index.ts") {
  const db = await freshDatabase([]);
  let directory: string | undefined;
  let processToStop: Bun.Subprocess | undefined;
  const stop = async () => {
    try {
      if (processToStop?.exitCode === null) processToStop.kill();
      await processToStop?.exited;
    } finally {
      try {
        await db.drop();
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true });
      }
    }
  };
  try {
    const dir = await mkdtemp(join(tmpdir(), "p2party-split-introduce-"));
    directory = dir;
    const port = freePort();
    const origin = `https://${name}.test`;
    const origins = [
      `https://store.${name}.test`,
      `https://backup.${name}.test`,
    ];
    await db.client.query("CREATE SCHEMA p2party_rendezvous");
    const child = Bun.spawn([process.execPath, "--no-env-file", entry], {
      cwd: repositoryRoot,
      stdout: "ignore",
      stderr: "inherit",
      env: {
        PATH: process.env.PATH,
        P2PARTY_ROLES: "introduce",
        P2PARTY_ORIGIN: origin,
        P2PARTY_OPERATOR_NAME: name,
        P2PARTY_STATE_DIR: dir,
        RENDEZVOUS_ORIGINS: origins.join(","),
        RENDEZVOUS_STORE_PORTS: [freePort(), freePort()].join(","),
        RENDEZVOUS_WORK_BITS: "4",
        RENDEZVOUS_UPLINK_BPS: "9100000",
        DATABASE_URL: db.url,
        PORT: String(port),
        SIGNALING_BIND_HOST: "127.0.0.1",
      },
    });
    processToStop = child;
    const call = (path: string, pass?: string, body?: object, store = 0) =>
      fetch("http://127.0.0.1:" + port + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          host: new URL(origins[store]).host,
          ...(pass && { authorization: "Bearer " + pass }),
          ...(body && { "content-type": "application/json" }),
        },
        body: body && JSON.stringify(body),
      });
    for (let i = 0; ; i++) {
      if (child.exitCode !== null || i >= 100)
        throw Error("Isolated introduction operator failed to start");
      if (
        await call(descriptorPath).then(
          (r) => r.ok,
          () => false,
        )
      )
        break;
      await Bun.sleep(50);
    }
    const identity = await (await call(descriptorPath)).json();
    assert.ok(verifyDescriptor(identity, origin));
    assert.equal(identity.operator.name, name);
    assert.equal(identity.roles.introduce?.url, origins[0]);
    const terms = await (await call("/service/terms")).json();
    assert.equal(terms.operator, name);
    assert.deepEqual(terms.stores, origins);
    assert.equal(terms.splitStoreVersion, 1);
    assert.equal(terms.paidEnabled, false);
    return { name, origin, origins, port, db, identity, call, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}
