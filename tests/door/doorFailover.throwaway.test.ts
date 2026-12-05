/**
 * Room-to-instance selection and failover (08-one-room-spec.md, section 5;
 * acceptance test R4.9): two instances of two operators, each with its own
 * operator key, database and signed directory entry. Holder and arrivals rank
 * them with pickForRoom over the verified entries. When the door's instance
 * dies, the holder reopens the door at the next rank with the same door key,
 * which the new instance accepts at once (it has no grace for the door), and
 * a new arrival that finds no answer at rank 0 is admitted at rank 1 within
 * 20 s.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "bun:test";

import { descriptorPath, verifyDescriptor } from "../../src/directory";
import { SIGNALING_PATH } from "../../src/utils/signalingProtocol";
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
  newDoorKey,
  newLocator,
  openDoor,
  serveDoor,
  type ArrivalOutcome,
  type DoorSession,
} from "./doorClient";
import { pickForRoom } from "./pickForRoom";

const databases: ThrowawayDatabase[] = [];
const instances: SignalingWorker[] = [];
const sessions: DoorSession[] = [];
const dirs: string[] = [];
afterAll(async () => {
  for (const session of sessions.splice(0)) session.close();
  for (const instance of instances.splice(0)) await instance.stop();
  for (const db of databases.splice(0)) await db.drop();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

interface Entry {
  origin: string;
  operator: { key: string };
  roles: { signal?: { url: string } };
  software: { protocol: number };
}

const startInstance = async (origin: string) => {
  const db = await freshDatabase();
  databases.push(db);
  const state = mkdtempSync(join(tmpdir(), "p2party-door-operator-"));
  dirs.push(state);
  const instance = await startSignalingWorker(db.url, {
    P2PARTY_ORIGIN: origin,
    P2PARTY_ROLES: "signal",
    P2PARTY_STATE_DIR: state,
  });
  instances.push(instance);
  const entry = (await (
    await fetch(`http://${instance.host}${descriptorPath}`)
  ).json()) as unknown;
  expect(verifyDescriptor(entry, origin)).toBe(true);
  return { instance, entry: entry as Entry };
};

/** Where a ranked entry's signal URL points, as this loopback test reaches it. */
const hostOf = (entry: Entry): string => new URL(entry.roles.signal!.url).host;

describeWithThrowawayPostgres("a door moves when its instance dies", () => {
  test("R4.9: the holder reopens at the next rank and a new arrival is admitted within 20 s", async () => {
    const a = await startInstance("https://door-a.example.org");
    const b = await startInstance("https://door-b.example.org");
    // What clients need from the directory entry: the origin, the operator
    // key and the signal URL on /ws, and the protocol they speak.
    for (const { entry, instance } of [a, b]) {
      expect(entry.roles.signal!.url).toBe(
        `wss://${instance.host}${SIGNALING_PATH}`,
      );
      expect(entry.operator.key).toStartWith("ed25519.");
    }
    expect(a.entry.operator.key).not.toBe(b.entry.operator.key);
    const directory = [a.entry, b.entry];
    const byHost = new Map([a, b].map((x) => [x.instance.host, x.instance]));

    const locator = newLocator();
    const key = newDoorKey();
    const pin = "8080";
    const ranked = pickForRoom(
      directory,
      "signal",
      Buffer.from(locator, "hex"),
    );
    expect(ranked).toHaveLength(2);
    const [first, second] = ranked as [Entry, Entry];

    // The holder opens at rank 0.
    const holder = await doorLogin(
      { host: hostOf(first) },
      { ip: "198.19.0.1" },
    );
    sessions.push(holder);
    expect((await openDoor(holder, locator, key)).type).toBe("doorOpened");
    let door = serveDoor(holder, pin);

    /** An arrival knocks at ranks 0 and 1 (and 2, if there were one). */
    const arrival = async (ip: string): Promise<ArrivalOutcome | undefined> => {
      for (const entry of pickForRoom(
        directory,
        "signal",
        Buffer.from(locator, "hex"),
      ).slice(0, 3)) {
        let session: DoorSession;
        try {
          session = await doorLogin(
            { host: hostOf(entry) },
            { ip, timeoutMs: 3_000 },
          );
        } catch {
          continue; // no answer at this rank
        }
        sessions.push(session);
        const outcome = await arrive(session, locator, pin);
        if (outcome.kind !== "absent") return outcome;
      }
      return undefined;
    };
    expect((await arrival("198.19.1.1"))?.kind).toBe("admitted");

    // The door's instance dies.
    const killedAt = performance.now();
    byHost.get(hostOf(first))!.process.kill("SIGKILL");
    await holder.closedAt;
    door.stop();

    // The holder marks it down and reopens at the next rank, same key.
    const down = new Set([first.origin]);
    const next = pickForRoom(
      directory,
      "signal",
      Buffer.from(locator, "hex"),
      down,
    )[0]!;
    expect(next.origin).toBe(second.origin);
    const moved = await doorLogin({ host: hostOf(next) }, { ip: "198.19.0.1" });
    sessions.push(moved);
    expect((await openDoor(moved, locator, key)).type).toBe("doorOpened");
    door = serveDoor(moved, pin);

    // A new arrival, who knows nothing of the failure, ranks the same way.
    const outcome = await arrival("198.19.2.1");
    expect(outcome?.kind).toBe("admitted");
    const elapsed = performance.now() - killedAt;
    expect(elapsed).toBeLessThan(20_000);
    door.stop();
    console.info(
      `R4.9: door moved and a new arrival admitted ${String(Math.round(elapsed))} ms after the kill`,
    );
  }, 90_000);
});
