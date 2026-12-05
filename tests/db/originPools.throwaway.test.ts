/**
 * SEC-SRV-8: a web page cannot spend its visitors' budgets for the real
 * client, and an operator can restrict origins. A real worker on a throwaway
 * database; clients stand in for sources through X-Real-IP.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";

import { admissionLimits } from "../../src/utils/admission";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";
import {
  openDoor,
  login,
  roomLocator,
  startSignalingWorker,
  upgradeStatus,
  type SignalingWorker,
} from "./signalingWorker";

const TRUSTED = "https://app.p2party.example";
const THIRD_PARTY = "https://friends.example";

let database: ThrowawayDatabase | undefined;
let worker: SignalingWorker | undefined;
beforeAll(async () => {
  database = await freshDatabase();
  worker = await startSignalingWorker(database.url, {
    SIGNALING_TRUSTED_ORIGINS: TRUSTED,
    SIGNALING_ALLOWED_ORIGINS: `${TRUSTED},${THIRD_PARTY}`,
  });
});
afterAll(async () => {
  await worker?.stop();
  await database?.drop();
});

/** An upgraded socket that never authenticates, from `ip` with `origin`. */
const held = (ip: string, origin: string) =>
  new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`ws://${worker!.host}/ws`, {
      headers: { "x-real-ip": ip, origin },
    } as unknown as string[]);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error("refused"));
  });

describeWithThrowawayPostgres("origins", () => {
  test("an origin outside SIGNALING_ALLOWED_ORIGINS is refused with 403; no Origin and listed ones are served", async () => {
    expect(
      await upgradeStatus(worker!, "192.0.2.1", "https://evil.example"),
    ).toBe(403);
    expect(await upgradeStatus(worker!, "192.0.2.1", "null")).toBe(403);
    expect(await upgradeStatus(worker!, "192.0.2.1")).toBe(101);
    expect(await upgradeStatus(worker!, "192.0.2.1", THIRD_PARTY)).toBe(101);
    expect(await upgradeStatus(worker!, "192.0.2.1", TRUSTED)).toBe(101);
    // A native client, without Origin, logs in.
    const native = await login(worker!, { ip: "192.0.2.2" });
    native.close();
  });

  test("a third-party page holding an address's untrusted budget leaves the trusted client of that address its own", async () => {
    const page: WebSocket[] = [];
    try {
      for (let i = 0; i < admissionLimits.connectionsPerIp; i++)
        page.push(await held("198.51.100.7", THIRD_PARTY));
      expect(await upgradeStatus(worker!, "198.51.100.7", THIRD_PARTY)).toBe(
        429,
      );
      // So is a client without Origin: it shares the untrusted pool.
      expect(await upgradeStatus(worker!, "198.51.100.7")).toBe(429);
      const client = await login(worker!, {
        ip: "198.51.100.7",
        origin: TRUSTED,
      });
      expect((await openDoor(worker!.host, client)).type).toBe("doorOpened");
      client.close();
    } finally {
      for (const ws of page) ws.close();
    }
  });
});
