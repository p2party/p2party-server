/**
 * Door relay grants as the hosted operator runs them: the signal role in
 * three workers, a port each, and the relay role in its own process on
 * another port, as on the TURN host (P2PARTY_RELAY_ISSUER). The worker that
 * holds a door socket decides whether it may draw a grant, and asks the
 * relay host's issuer over the HTTPS account path, with the client's
 * address in X-Real-IP, which the relay host trusts only from the signaling
 * host (TRUSTED_PROXY_ADDRESSES). The relay process runs without its coturn
 * child (a test hook), so every grant here is real.
 */
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { descriptorPath } from "../../src/directoryPeer";
import { RELAY_LIMITS } from "../../src/relay/grants";
import {
  startSignalingWorker,
  type SignalingWorker,
} from "../db/signalingWorker";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "../db/throwawayPostgres";
import {
  arrive,
  doorLogin,
  forKnock,
  newDoorKey,
  newLocator,
  openDoor,
  relayGrant,
  relayRequest,
  sendAccept,
  sendKnock,
  serveDoor,
  type DoorSession,
} from "./doorClient";

const WORKERS = 3;
const ORIGIN = "https://signal.test";
let database: ThrowawayDatabase | undefined;
let relayHost: SignalingWorker | undefined;
let service: SignalingWorker | undefined;
const sessions: DoorSession[] = [];
const states = [1, 2].map(() =>
  mkdtempSync(join(tmpdir(), "p2party-door-issuer-")),
);
let nextAddress = 1;
/** A fresh source address in its own /24, so the limits never mix tests. */
const ip = () => {
  const n = nextAddress++;
  return `10.30.${String(n)}.1`;
};

/** A socket on worker `i`'s own port, signing for the service's host. */
const on = async (i: number, address = ip()) => {
  const session = await doorLogin(
    {
      host: `127.0.0.1:${String(service!.port + i)}`,
      signHost: service!.host,
    },
    { ip: address },
  );
  sessions.push(session);
  return session;
};

/** A door on worker 1, and an arrival on worker 2 it admitted. */
const admittedArrival = async (address = ip(), worker = 2) => {
  const holder = await on(1);
  const locator = newLocator();
  expect((await openDoor(holder, locator, newDoorKey())).type).toBe(
    "doorOpened",
  );
  const door = serveDoor(holder, "2468");
  const arrival = await on(worker, address);
  expect((await arrive(arrival, locator, "2468")).kind).toBe("admitted");
  door.stop();
  return arrival;
};

/** A puzzle from the relay host's HTTPS path, as a stranger at `address`. */
const httpsChallenge = async (address: string) => {
  const { publicKey } = crypto.generateKeyPairSync("ed25519");
  const account = Buffer.from(
    publicKey.export({ format: "jwk" }).x!,
    "base64url",
  ).toString("hex");
  const response = await fetch(
    `http://${relayHost!.host}/service/relay-grant`,
    {
      method: "POST",
      headers: {
        host: new URL(ORIGIN).host,
        "x-real-ip": address,
        "content-type": "application/json",
      },
      body: JSON.stringify({ account }),
    },
  );
  return (await response.json()) as { code?: string; challenge?: string };
};

const returned = async (): Promise<number> =>
  Number(
    (
      await database!.client.query<{ n: string }>(
        `SELECT count(*) AS n FROM p2party_relay.grants
         WHERE returned_at IS NOT NULL AND ends_at > now()`,
      )
    ).rows[0]!.n,
  );

describeWithThrowawayPostgres(
  "door relay grants from a separate relay host",
  () => {
    beforeAll(async () => {
      database = await freshDatabase();
      const secret = crypto.randomBytes(32).toString("hex");
      relayHost = await startSignalingWorker(
        database.url,
        {
          P2PARTY_ROLES: "relay",
          P2PARTY_ORIGIN: ORIGIN,
          P2PARTY_STATE_DIR: states[0]!,
          P2PARTY_TEST_HOOKS: "1",
          P2PARTY_TEST_RELAY_WITHOUT_COTURN: "1",
          COTURN_SECRET: secret,
          COTURN_URLS: "turn:relay.test:58683?transport=udp",
          P2PARTY_RELAY_ADDRESSES: "127.0.0.1",
          // As on the TURN host: no loopback trust, only the signaling
          // host's address.
          TRUST_LOCAL_PROXY: "false",
          TRUSTED_PROXY_ADDRESSES: "127.0.0.1",
        },
        false,
        descriptorPath,
      );
      service = await startSignalingWorker(database.url, {
        SIGNALING_WORKERS: String(WORKERS),
        SIGNALING_PORT_PER_WORKER: "true",
        P2PARTY_ROLES: "signal",
        P2PARTY_ORIGIN: ORIGIN,
        P2PARTY_STATE_DIR: states[1]!,
        P2PARTY_RELAY_ISSUER: `http://${relayHost.host}`,
        P2PARTY_TEST_HOOKS: "1",
      });
      for (let i = 1; i < WORKERS; i++)
        for (let attempt = 0; ; attempt++) {
          const ok = await fetch(
            `http://127.0.0.1:${String(service.port + i)}/health`,
          ).then(
            (response) => response.ok,
            () => false,
          );
          if (ok) break;
          if (attempt > 400)
            throw new Error(`worker ${String(i)} never served`);
          await Bun.sleep(50);
        }
      await Bun.sleep(500);
    }, 90_000);

    afterAll(async () => {
      for (const session of sessions.splice(0)) session.close();
      await service?.stop();
      await relayHost?.stop();
      await database?.drop();
      for (const state of states)
        rmSync(state, { recursive: true, force: true });
    });

    test("a worker obtains an admitted arrival's grants from the relay host, counted under the arrival's address on every path", async () => {
      const address = ip();
      const arrival = await admittedArrival(address);
      expect(RELAY_LIMITS.sourceGrantsPerHour).toBe(4);
      for (let i = 0; i < 4; i++)
        expect((await relayGrant(arrival)).username).toBeString();
      // The same address through another door on another worker, under a
      // new key: the relay host counted the address, not the worker's.
      const again = await admittedArrival(address, 0);
      const refused = await relayGrant(again);
      expect(refused.code).toBe("relay_busy");
      expect(refused.retryAfterSeconds).toBeGreaterThan(3_000);
      // One budget for both paths: the HTTPS path refuses that address too.
      expect((await httpsChallenge(address)).code).toBe("relay_busy");
      // Another address, through the same workers, is not held back.
      const elsewhere = await admittedArrival(ip(), 0);
      expect((await relayGrant(elsewhere)).username).toBeString();
      expect((await httpsChallenge(ip())).challenge).toBeString();
    }, 60_000);

    test("an arrival that asks before its holder's acceptance is recorded is answered once it is", async () => {
      const holder = await on(1);
      const locator = newLocator();
      await openDoor(holder, locator, newDoorKey());
      const arrival = await on(2);
      const knock = sendKnock(arrival, locator);
      await holder.next(forKnock(knock, "doorKnocked"));
      const asked = relayRequest(arrival);
      await Bun.sleep(300);
      sendAccept(holder, knock);
      expect(((await asked) as { challenge?: string }).challenge).toBeString();
      // Without a knock open there is nothing to wait for.
      const idle = await on(0);
      const started = Date.now();
      expect((await relayRequest(idle)).code).toBe("invalid_account");
      expect(Date.now() - started).toBeLessThan(1_000);
    }, 60_000);

    test("a socket's grants are returned to the relay host when it closes", async () => {
      const arrival = await admittedArrival();
      for (let i = 0; i < 2; i++)
        expect((await relayGrant(arrival)).username).toBeString();
      const before = await returned();
      arrival.close();
      await arrival.closedAt;
      for (let i = 0; (await returned()) !== before + 2; i++) {
        if (i > 200) throw new Error("the grants outlived their socket");
        await Bun.sleep(20);
      }
    }, 60_000);

    test("a holder nobody is entering gets nothing from the relay host", async () => {
      const holder = await on(1);
      await openDoor(holder, newLocator(), newDoorKey());
      expect((await relayGrant(holder)).code).toBe("invalid_account");
    }, 60_000);
  },
);

test("P2PARTY_RELAY_ISSUER names an issuer origin and needs P2PARTY_ORIGIN", async () => {
  const { doorIssuerConfig } = await import("../../src/door/relayIssuer");
  const issuer = "http://10.0.0.3:5942";
  expect(doorIssuerConfig({}, false)).toBeUndefined();
  expect(
    doorIssuerConfig(
      { P2PARTY_RELAY_ISSUER: issuer, P2PARTY_ORIGIN: ORIGIN },
      false,
    ),
  ).toEqual({ issuer, origin: ORIGIN });
  for (const bad of [
    issuer + "/",
    "10.0.0.3:5942",
    "ftp://10.0.0.3",
    issuer + "/x",
  ])
    expect(() =>
      doorIssuerConfig(
        { P2PARTY_RELAY_ISSUER: bad, P2PARTY_ORIGIN: ORIGIN },
        false,
      ),
    ).toThrow("P2PARTY_RELAY_ISSUER must be");
  expect(() =>
    doorIssuerConfig({ P2PARTY_RELAY_ISSUER: issuer }, false),
  ).toThrow("needs P2PARTY_ORIGIN");
  expect(() =>
    doorIssuerConfig(
      { P2PARTY_RELAY_ISSUER: issuer, P2PARTY_ORIGIN: ORIGIN },
      true,
    ),
  ).toThrow("runs the relay role");
});

test("the address a worker sends stands for its client's source at the relay host", async () => {
  const { sourceAddress } = await import("../../src/relay/sourceGrants");
  const { admissionSources } = await import("../../src/utils/admission");
  for (const address of [
    "203.0.113.7",
    "2001:db8:1:2:3:4:5:6",
    "2001:db8::1",
    "::ffff:198.51.100.9",
  ]) {
    const source = admissionSources(address);
    const relayed = admissionSources(sourceAddress(source));
    expect(relayed.key).toBe(source.key);
    expect(relayed.aggregate).toBe(source.aggregate);
  }
});
