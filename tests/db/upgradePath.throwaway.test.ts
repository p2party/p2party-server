/**
 * A worker accepts a WebSocket upgrade on /ws alone, whatever the letter case
 * of its Upgrade token, and refuses one anywhere else: no path around a
 * proxy's per-source placement (deploy/ansible/templates/Caddyfile.j2) can
 * open a socket. tests/db/proxyAffinity checks the same through Caddy and
 * for every worker of a service with a port each.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";

import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";
import {
  startSignalingWorker,
  upgradeStatus,
  type SignalingWorker,
} from "./signalingWorker";

let database: ThrowawayDatabase | undefined;
let worker: SignalingWorker | undefined;
beforeAll(async () => {
  if (!process.env.P2PARTY_TEST_POSTGRES_URL) return;
  database = await freshDatabase();
  worker = await startSignalingWorker(database.url);
});
afterAll(async () => {
  await worker?.stop();
  await database?.drop();
});

describeWithThrowawayPostgres("the upgrade path", () => {
  test("an upgrade anywhere but /ws is refused with 400", async () => {
    for (const path of ["/", "/other", "/ws/", "/health", "/WS"])
      expect({
        path,
        status: await upgradeStatus(worker!, "198.51.100.40", undefined, {
          path,
        }),
      }).toEqual({ path, status: 400 });
  });

  test("an upgrade on /ws opens in any letter case", async () => {
    for (const upgrade of ["websocket", "WebSocket", "WEBSOCKET"])
      expect({
        upgrade,
        status: await upgradeStatus(worker!, "198.51.100.41", undefined, {
          upgrade,
        }),
      }).toEqual({ upgrade, status: 101 });
  });

  test("a plain request answers as before: health on /health, 426 elsewhere", async () => {
    expect((await fetch(`http://${worker!.host}/health`)).status).toBe(200);
    for (const path of ["/", "/ws", "/other"]) {
      const response = await fetch(`http://${worker!.host}${path}`);
      await response.body?.cancel();
      expect({ path, status: response.status }).toEqual({ path, status: 426 });
    }
  });
});
