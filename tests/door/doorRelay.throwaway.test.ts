/**
 * Relay grants for a door's sockets, against a real worker whose relay role
 * runs without its coturn child (a test hook), so every grant here is real.
 *
 * - An accepted knock that ended with `done` lets the arrival's socket draw
 *   on the operator's relay for as long as that socket stays open, whatever
 *   becomes of the door: a one-use link's door closes as soon as it
 *   admitted its guest, and the guest's link may still run over the relay.
 *   A socket no door admitted gets nothing, and neither does another socket
 *   of the same key once the admitted one closed.
 * - The security review of 6 December, H1: grants are counted per source
 *   (four an hour) and per /24 or /48 (eight), so a new login from the same
 *   address gets no new budget; a socket that holds a door nobody is
 *   entering gets nothing, however many doors and sockets it opens; and a
 *   socket's grants are revoked when it closes.
 */
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";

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
  closeDoor,
  doorLogin,
  forKnock,
  newDoorKey,
  newLocator,
  openDoor,
  relayGrant,
  sendAccept,
  sendEnd,
  sendKnock,
  serveDoor,
  type DoorLoginOptions,
  type DoorSession,
} from "./doorClient";

let database: ThrowawayDatabase | undefined;
let worker: SignalingWorker | undefined;
const sessions: DoorSession[] = [];
const state = mkdtempSync(join(tmpdir(), "p2party-door-relay-"));
let nextAddress = 1;
/** A fresh source address in its own /24, so the limits never mix tests. */
const ip = () => {
  const n = nextAddress++;
  return `10.${String(n >> 8)}.${String(n & 255)}.1`;
};
/** Grants not yet returned or revoked, in the logged grant table. */
const live = async (): Promise<number> =>
  Number(
    (
      await database!.client.query(
        `SELECT count(*) AS n FROM p2party_relay.grants WHERE returned_at IS NULL`,
      )
    ).rows[0].n,
  );
const login = async (options: Partial<DoorLoginOptions> = {}) => {
  const session = await doorLogin(worker!, { ip: ip(), ...options });
  sessions.push(session);
  return session;
};
/** Sockets the worker remembers as admitted (the test hook). */
const admitted = async (): Promise<number> =>
  (
    (await (await fetch(`http://${worker!.host}/test/doors`)).json()) as {
      admitted: number;
    }
  ).admitted;

/** A door at a fresh locator, and an arrival it admitted with the PIN. */
const admittedArrival = async (address = ip()) => {
  const holder = await login();
  const locator = newLocator();
  expect((await openDoor(holder, locator, newDoorKey())).type).toBe(
    "doorOpened",
  );
  const door = serveDoor(holder, "2468");
  const arrival = await login({ ip: address });
  expect((await arrive(arrival, locator, "2468")).kind).toBe("admitted");
  door.stop();
  return { holder, locator, arrival };
};

describeWithThrowawayPostgres("relay grants for an admitted arrival", () => {
  beforeAll(async () => {
    database = await freshDatabase();
    worker = await startSignalingWorker(database.url, {
      P2PARTY_TEST_HOOKS: "1",
      P2PARTY_ROLES: "signal,relay",
      P2PARTY_TEST_RELAY_WITHOUT_COTURN: "1",
      P2PARTY_STATE_DIR: state,
      COTURN_SECRET: crypto.randomBytes(32).toString("hex"),
      COTURN_URLS: "turn:relay.test:58683?transport=udp",
    });
  }, 60_000);
  afterAll(async () => {
    for (const session of sessions.splice(0)) session.close();
    await worker?.stop();
    await database?.drop();
    rmSync(state, { recursive: true, force: true });
  });

  test("the admission outlives its door while the socket is open; the fifth grant in an hour is refused", async () => {
    const { holder, locator, arrival } = await admittedArrival();
    expect((await relayGrant(arrival)).username).toBeString();
    // The door closes, as a one-use link's door does once it admitted its
    // guest.
    await closeDoor(holder, locator);
    expect((await relayGrant(arrival)).username).toBeString();
    // Another key opens the same locator, then leaves: its door is in its
    // grace, and the first holder is gone too.
    const other = await login();
    expect((await openDoor(other, locator, newDoorKey())).type).toBe(
      "doorOpened",
    );
    expect((await relayGrant(arrival)).username).toBeString();
    for (const gone of [other, holder]) {
      gone.close();
      await gone.closedAt;
    }
    expect((await relayGrant(arrival)).username).toBeString();
    // Four an hour, its source's budget.
    expect(RELAY_LIMITS.sourceGrantsPerHour).toBe(4);
    const fifth = await relayGrant(arrival);
    expect(fifth.code).toBe("relay_busy");
    expect(fifth.retryAfterSeconds).toBeGreaterThan(3_000);
  }, 60_000);

  test("the admission ends with the arrival's socket; another socket of its key gets nothing", async () => {
    const { arrival } = await admittedArrival();
    expect((await relayGrant(arrival)).username).toBeString();
    const before = await admitted();
    expect(before).toBeGreaterThanOrEqual(1);
    arrival.close();
    await arrival.closedAt;
    for (let attempt = 0; (await admitted()) !== before - 1; attempt++) {
      if (attempt > 100) throw new Error("the admission outlived its socket");
      await Bun.sleep(20);
    }
    const again = await login({ id: arrival.id });
    expect((await relayGrant(again)).code).toBe("invalid_account");
  }, 60_000);

  test("a socket no door admitted gets nothing", async () => {
    const holder = await login();
    const locator = newLocator();
    await openDoor(holder, locator, newDoorKey());
    // Logged in, never knocked.
    const idle = await login();
    expect((await relayGrant(idle)).code).toBe("invalid_account");
    // Accepted, then abandoned: eligible while the knock lasted, not after.
    const walker = await login();
    const walked = sendKnock(walker, locator);
    await holder.next(forKnock(walked, "doorKnocked"));
    sendAccept(holder, walked);
    await Bun.sleep(50);
    sendEnd(walker, walked, "gone");
    await holder.next(forKnock(walked, "doorEnd"));
    expect((await relayGrant(walker)).code).toBe("invalid_account");
    // Ended with done by an arrival the holder never accepted.
    const bluffer = await login();
    const bluffed = sendKnock(bluffer, locator);
    await holder.next(forKnock(bluffed, "doorKnocked"));
    sendEnd(bluffer, bluffed, "done");
    await holder.next(forKnock(bluffed, "doorEnd"));
    expect((await relayGrant(bluffer)).code).toBe("invalid_account");
    // A wrong PIN.
    const door = serveDoor(holder, "2468");
    const wrong = await login();
    expect((await arrive(wrong, locator, "1357")).kind).toBe("refused");
    door.stop();
    expect((await relayGrant(wrong)).code).toBe("invalid_account");
  }, 60_000);

  test("H1: a new login from the same address gets no new budget, and a /24 has eight", async () => {
    const address = ip();
    const { arrival } = await admittedArrival(address);
    for (let i = 0; i < 4; i++)
      expect((await relayGrant(arrival)).username).toBeString();
    // It leaves and comes back through another door, under a new key and a
    // new socket: same address, same budget, already spent.
    arrival.close();
    await arrival.closedAt;
    const { arrival: again } = await admittedArrival(address);
    const refused = await relayGrant(again);
    expect(refused.code).toBe("relay_busy");
    expect(refused.retryAfterSeconds).toBeGreaterThan(3_000);
    // Its neighbours in the /24 share eight.
    const [a, b, c] = address.split(".");
    const network = (host: number) => `${a!}.${b!}.${c!}.${String(host)}`;
    const { arrival: neighbour } = await admittedArrival(network(2));
    for (let i = 0; i < 4; i++)
      expect((await relayGrant(neighbour)).username).toBeString();
    const { arrival: third } = await admittedArrival(network(3));
    expect((await relayGrant(third)).code).toBe("relay_busy");
    // Another network is not held back.
    const { arrival: elsewhere } = await admittedArrival();
    expect((await relayGrant(elsewhere)).username).toBeString();
  }, 60_000);

  test("H1: sockets that hold doors nobody is entering get nothing, however many", async () => {
    const before = await live();
    for (let i = 0; i < 13; i++) {
      const holder = await login({ ip: "10.250.0.1" });
      expect((await openDoor(holder, newLocator(), newDoorKey())).type).toBe(
        "doorOpened",
      );
      expect((await relayGrant(holder)).code).toBe("invalid_account");
    }
    expect(await live()).toBe(before);
  }, 60_000);

  test("H1: a socket's grants are revoked when it closes", async () => {
    const { arrival } = await admittedArrival();
    const grants = [await relayGrant(arrival), await relayGrant(arrival)];
    for (const grant of grants) expect(grant.username).toBeString();
    const usernames = grants.map((grant) => grant.username!);
    const returned = async () =>
      (
        await database!.client.query<{ n: string }>(
          `SELECT count(*) AS n FROM p2party_relay.grants
           WHERE returned_at IS NOT NULL AND ends_at > now()`,
        )
      ).rows[0]!.n;
    const before = Number(await returned());
    arrival.close();
    await arrival.closedAt;
    for (let i = 0; Number(await returned()) !== before + 2; i++) {
      if (i > 100) throw new Error("the grants outlived their socket");
      await Bun.sleep(20);
    }
    expect(usernames).toHaveLength(2);
  }, 60_000);
});
