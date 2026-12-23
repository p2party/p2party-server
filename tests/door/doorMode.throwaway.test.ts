/**
 * Door mode (signaling protocol 8) against a real worker: registration, a
 * knock and its relayed session, the rules for a held door, the frame and
 * knock limits, and the close-code contract. research/plans/2026-12-02/
 * 08-one-room-spec.md, sections 2 and 3, and acceptance tests R4.1 and R4.4.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";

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
  doorOpenFrame,
  forKnock,
  newDoorKey,
  newKnockId,
  newLocator,
  openDoor,
  relayRequest,
  sendAccept,
  sendEnd,
  sendFrame,
  sendKnock,
  serveDoor,
  type DoorSession,
} from "./doorClient";
import { nonCanonicalS, SMALL_ORDER } from "../utils/ed25519Vectors";

let database: ThrowawayDatabase | undefined;
let worker: SignalingWorker | undefined;
const sessions: DoorSession[] = [];
let nextAddress = 1;
/** A fresh source address in its own /24, so the knock limits never mix tests. */
const ip = () => {
  const n = nextAddress++;
  return `10.${String(n >> 8)}.${String(n & 255)}.1`;
};
const login = async (address = ip()) => {
  const session = await doorLogin(worker!, { ip: address });
  sessions.push(session);
  return session;
};

describeWithThrowawayPostgres("door mode on one worker", () => {
  beforeAll(async () => {
    database = await freshDatabase();
    worker = await startSignalingWorker(database.url, {
      P2PARTY_TEST_HOOKS: "1",
    });
  }, 60_000);
  afterAll(async () => {
    for (const session of sessions.splice(0)) session.close();
    await worker?.stop();
    await database?.drop();
  });

  test("a protocol-8 socket logs in and is answered in protocol 8", async () => {
    const session = await login();
    expect(session.challengeId).toMatch(/^[0-9a-f-]{36}$/);
    // A protocol-7 frame on it is a build mismatch.
    session.send({
      type: "room",
      fromPeerId: session.id.peerId,
      roomLocator: newLocator(),
      roomRequestId: crypto.randomUUID(),
      protocolVersion: 7,
    });
    const closed = await session.closedAt;
    expect(closed.code).toBe(1003);
    expect(closed.reason).toContain("version 8");
  });

  test("an unknown or malformed protocol-8 frame closes with 1003", async () => {
    for (const frame of [
      { type: "room", protocolVersion: 8 },
      {
        type: "doorKnock",
        protocolVersion: 8,
        knockId: "short",
        locator: newLocator(),
      },
      {
        type: "doorKnock",
        protocolVersion: 8,
        knockId: newKnockId(),
        locator: "ab",
      },
      {
        type: "doorFrame",
        protocolVersion: 8,
        knockId: newKnockId(),
        seq: 64,
        data: "AAAA",
      },
      {
        type: "doorEnd",
        protocolVersion: 8,
        knockId: newKnockId(),
        reason: "later",
      },
    ]) {
      const session = await login();
      session.send(frame);
      expect((await session.closedAt).code).toBe(1003);
    }
  });

  test("an arrival with the PIN is admitted through the holder", async () => {
    const holder = await login();
    const locator = newLocator();
    const key = newDoorKey();
    expect((await openDoor(holder, locator, key)).type).toBe("doorOpened");
    const door = serveDoor(holder, "1234");
    const arrival = await login();
    const outcome = await arrive(arrival, locator, "1234");
    expect(outcome.kind).toBe("admitted");
    door.stop();
  });

  test("a wrong PIN ends the knock with refused, and a refused source backs off", async () => {
    const holder = await login();
    const locator = newLocator();
    expect((await openDoor(holder, locator, newDoorKey())).type).toBe(
      "doorOpened",
    );
    const door = serveDoor(holder, "1234");
    const arrival = await login();
    for (let i = 0; i < 3; i++)
      expect((await arrive(arrival, locator, "9999")).kind).toBe("refused");
    // R4.4: after three refusals the source's next knock waits at least 500 ms.
    const next = await arrive(arrival, locator, "1234");
    expect(next.kind).toBe("busy");
    expect(
      (next as { retryAfterSeconds: number }).retryAfterSeconds,
    ).toBeGreaterThanOrEqual(1);
    await Bun.sleep(600);
    expect((await arrive(arrival, locator, "1234")).kind).toBe("admitted");
    door.stop();
  });

  test("a holder's busy reaches the arrival", async () => {
    const holder = await login();
    const locator = newLocator();
    await openDoor(holder, locator, newDoorKey());
    const arrival = await login();
    const knockId = sendKnock(arrival, locator);
    await holder.next(forKnock(knockId, "doorKnocked"));
    sendEnd(holder, knockId, "busy");
    const end = await arrival.next(forKnock(knockId, "doorEnd"));
    expect(end.reason).toBe("busy");
  });

  test("no door: doorAbsent", async () => {
    const arrival = await login();
    const knockId = sendKnock(arrival, newLocator());
    const absent = await arrival.next(forKnock(knockId, "doorAbsent"));
    expect(absent.retryAfterSeconds).toBe(30);
  });

  test("R4.1: a different key gets doorHeld; the same key swaps only with replace", async () => {
    const holder = await login();
    const locator = newLocator();
    const key = newDoorKey();
    expect((await openDoor(holder, locator, key)).type).toBe("doorOpened");
    const squatter = await login();
    const held = await openDoor(squatter, locator, newDoorKey());
    expect(held.type).toBe("doorHeld");
    expect(held.doorKey).toBe(key.publicKey);
    // Same key, no replace: held.
    const successor = await login();
    const plain = await openDoor(successor, locator, key);
    expect(plain.type).toBe("doorHeld");
    expect(plain.doorKey).toBe(key.publicKey);
    // Same key with replace: swapped, and the old holder is told.
    const swapped = await openDoor(successor, locator, key, { replace: true });
    expect(swapped.type).toBe("doorOpened");
    const replaced = await holder.next((f) => f.type === "doorReplaced");
    expect(replaced.locator).toBe(locator);
    expect(replaced.doorKey).toBe(key.publicKey);
    // Knocks now reach the successor.
    const arrival = await login();
    const knockId = sendKnock(arrival, locator);
    await successor.next(forKnock(knockId, "doorKnocked"));
  });

  test("R4.1: during the grace only the same key opens the door", async () => {
    const holder = await login();
    const locator = newLocator();
    const key = newDoorKey();
    await openDoor(holder, locator, key);
    holder.close();
    await holder.closedAt;
    // In the grace: knocks find no door, another key is held off.
    const arrival = await login();
    const knockId = sendKnock(arrival, locator);
    await arrival.next(forKnock(knockId, "doorAbsent"));
    const squatter = await login();
    const held = await openDoor(squatter, locator, newDoorKey());
    expect(held.type).toBe("doorHeld");
    expect(held.doorKey).toBe(key.publicKey);
    // The same key, from another member's socket, takes it back.
    const successor = await login();
    expect((await openDoor(successor, locator, key)).type).toBe("doorOpened");
  });

  test("R4.1: doorClose forgets the door at once", async () => {
    const holder = await login();
    const locator = newLocator();
    await openDoor(holder, locator, newDoorKey());
    await closeDoor(holder, locator);
    // Any key may open it at once: no grace after a close.
    const other = await login();
    expect((await openDoor(other, locator, newDoorKey())).type).toBe(
      "doorOpened",
    );
  });

  test("a proof for another socket or locator is refused", async () => {
    const holder = await login();
    const other = await login();
    const locator = newLocator();
    const key = newDoorKey();
    // Signed for `other`'s challenge id, sent on `holder`.
    const frame = doorOpenFrame(other, locator, key);
    holder.send(frame);
    const refused = await holder.next(
      (f) => f.type === "doorRefused" && f.requestId === frame.requestId,
    );
    expect(refused.reason).toBe("proof");
    // Signed for another locator.
    const wrong = doorOpenFrame(holder, newLocator(), key);
    holder.send({ ...wrong, locator });
    expect(
      (
        await holder.next(
          (f) => f.type === "doorRefused" && f.requestId === wrong.requestId,
        )
      ).reason,
    ).toBe("proof");
  });

  test("the doorOpen proof refuses small-order keys, small-order or non-canonical R and a non-canonical S", async () => {
    const holder = await login();
    const locator = newLocator();
    const refused = async (frame: Record<string, unknown>) => {
      holder.send(frame);
      return (
        (
          await holder.next(
            (f) =>
              ["doorOpened", "doorRefused"].includes(f.type) &&
              f.requestId === frame.requestId,
          )
        ).type === "doorRefused"
      );
    };
    const honest = newDoorKey();
    const frame = doorOpenFrame(holder, locator, honest);
    const proof = Buffer.from(frame.proof, "base64url");
    const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
    for (const point of SMALL_ORDER) {
      const pointBytes = Uint8Array.fromHex(point);
      // R = the point, S = 0, under the point as the door key: a check
      // without libsodium's key and point rejection accepts it for any
      // message.
      const forged = new Uint8Array(64);
      forged.set(pointBytes);
      const keyed = doorOpenFrame(holder, locator, honest);
      expect(
        await refused({
          ...keyed,
          doorKey: b64(pointBytes),
          proof: b64(forged),
        }),
      ).toBe(true);
      // The point as R of the honest key's signature.
      const swapped = doorOpenFrame(holder, locator, honest);
      const signature = Buffer.from(swapped.proof, "base64url");
      signature.set(pointBytes);
      expect(await refused({ ...swapped, proof: b64(signature) })).toBe(true);
    }
    // S + L: the same scalar, not canonically encoded.
    const late = doorOpenFrame(holder, locator, honest);
    expect(
      await refused({
        ...late,
        proof: b64(nonCanonicalS(Buffer.from(late.proof, "base64url"))),
      }),
    ).toBe(true);
    // The honest proof itself opens the door.
    expect(await refused({ ...frame, proof: b64(proof) })).toBe(false);
  });

  test("a socket holds at most 16 doors", async () => {
    const holder = await login();
    const key = newDoorKey();
    for (let i = 0; i < 16; i++)
      expect((await openDoor(holder, newLocator(), key)).type).toBe(
        "doorOpened",
      );
    const refused = await openDoor(holder, newLocator(), key);
    expect(refused.type).toBe("doorRefused");
    expect(refused.reason).toBe("limit");
  });

  test("R4.1: frame limits of 16 KiB, 64 frames and 256 KiB each way", async () => {
    const holder = await login();
    const locator = newLocator();
    await openDoor(holder, locator, newDoorKey());

    // 64 frames pass; the 65th cannot be numbered (seq is 0 to 63), and a
    // repeated or skipped seq ends the knock.
    const arrival = await login();
    const knockId = sendKnock(arrival, locator);
    await holder.next(forKnock(knockId, "doorKnocked"));
    for (let seq = 0; seq < 64; seq++)
      sendFrame(arrival, knockId, seq, Buffer.alloc(16));
    for (let seq = 0; seq < 64; seq++)
      expect((await holder.next(forKnock(knockId, "doorFrame"))).seq).toBe(seq);
    sendFrame(holder, knockId, 1, Buffer.alloc(16));
    expect((await holder.next(forKnock(knockId, "doorEnd"))).reason).toBe(
      "gone",
    );
    expect((await arrival.next(forKnock(knockId, "doorEnd"))).reason).toBe(
      "gone",
    );

    // 16 KiB frames: sixteen fit in 256 KiB, the seventeenth ends the knock.
    const second = sendKnock(arrival, locator);
    await holder.next(forKnock(second, "doorKnocked"));
    for (let seq = 0; seq < 17; seq++)
      sendFrame(arrival, second, seq, crypto.randomBytes(16 * 1024));
    for (let seq = 0; seq < 16; seq++)
      expect((await holder.next(forKnock(second, "doorFrame"))).seq).toBe(seq);
    expect((await holder.next(forKnock(second, "doorEnd"))).reason).toBe(
      "gone",
    );

    // A frame over 16 KiB is malformed.
    const third = sendKnock(arrival, locator);
    await holder.next(forKnock(third, "doorKnocked"));
    sendFrame(arrival, third, 0, crypto.randomBytes(16 * 1024 + 1));
    expect((await arrival.closedAt).code).toBe(1003);
    expect((await holder.next(forKnock(third, "doorEnd"))).reason).toBe("gone");
  });

  test("per door: four knocks at once, then doorBusy", async () => {
    const holder = await login();
    const locator = newLocator();
    await openDoor(holder, locator, newDoorKey());
    const arrivals = await Promise.all(
      Array.from({ length: 5 }, () => login()),
    );
    // Independent sockets can reach the worker in any order. Keep the four
    // knocks outstanding before checking that a fifth gets backpressure.
    const ids = arrivals
      .slice(0, 4)
      .map((arrival) => sendKnock(arrival, locator));
    for (const id of ids) await holder.next(forKnock(id, "doorKnocked"));
    const fifth = sendKnock(arrivals[4]!, locator);
    const busy = await arrivals[4]!.next(forKnock(fifth, "doorBusy"));
    expect(busy.retryAfterSeconds).toBeGreaterThan(0);
    for (const id of ids) sendEnd(holder, id, "gone");
  });

  // Security review of 5 December, findings 2 and 13. `doorBusy` says
  // "wait", never "the door is not here": an arrival that gets it waits
  // retryAfterSeconds and knocks at the same instance again, and does not
  // fall through to the next-ranked instance, where only a squatter could
  // answer. No change to the server was needed; these pin what the SDK
  // relies on.
  test("doorBusy is no evidence of a door: a source past its limit gets it for a locator nobody holds", async () => {
    const arrival = await login();
    const nobody = newLocator();
    for (let i = 0; i < 10; i++) {
      const id = sendKnock(arrival, nobody);
      await arrival.next(forKnock(id, "doorAbsent"));
    }
    const id = sendKnock(arrival, nobody);
    expect((await arrival.next(forKnock(id, "doorBusy"))).type).toBe(
      "doorBusy",
    );
  });

  test("a door that was busy is reached again at the same instance, and its holder's busy answers cost the arrival nothing", async () => {
    const holder = await login();
    const locator = newLocator();
    await openDoor(holder, locator, newDoorKey());
    const arrival = await login();
    // The holder answers busy five times (its own window is full): with
    // three charged refusals the fourth knock would wait 500 ms, the fifth
    // a second (doorBusy). Uncharged, each reaches the holder at once.
    for (let i = 0; i < 5; i++) {
      const id = sendKnock(arrival, locator);
      sendFrame(arrival, id, 0, crypto.randomBytes(32));
      await holder.next(forKnock(id, "doorKnocked"));
      await holder.next(forKnock(id, "doorFrame"));
      sendEnd(holder, id, "busy");
      expect((await arrival.next(forKnock(id, "doorEnd"))).reason).toBe("busy");
    }
    // Then the holder admits it, at the same instance.
    const door = serveDoor(holder, "2468");
    expect((await arrive(arrival, locator, "2468")).kind).toBe("admitted");
    door.stop();
  });

  test("per source: ten knocks a minute", async () => {
    const arrival = await login();
    const locator = newLocator();
    for (let i = 0; i < 10; i++) {
      const id = sendKnock(arrival, locator);
      await arrival.next(forKnock(id, "doorAbsent"));
    }
    const id = sendKnock(arrival, locator);
    const busy = await arrival.next(forKnock(id, "doorBusy"));
    expect(busy.retryAfterSeconds).toBeGreaterThan(0);
  });

  test("the holder's socket closing ends its knocks with gone", async () => {
    const holder = await login();
    const locator = newLocator();
    await openDoor(holder, locator, newDoorKey());
    const arrival = await login();
    const knockId = sendKnock(arrival, locator);
    await holder.next(forKnock(knockId, "doorKnocked"));
    holder.close();
    expect((await arrival.next(forKnock(knockId, "doorEnd"))).reason).toBe(
      "gone",
    );
  });
  // Relay eligibility (security review, 5 December). No relay role runs
  // here: an eligible socket is refused for capacity (`relay_busy`) when it
  // reaches the grants, an ineligible one before, with `invalid_account`,
  // and nothing is counted against the door's grants for it.
  test("only an arrival the holder accepted or a door admitted, and a holder while it lets one in, may ask for the door's relay grants", async () => {
    const holder = await login();
    const locator = newLocator();
    await openDoor(holder, locator, newDoorKey());
    // A holder nobody is entering gets nothing (security review of 6
    // December, H1).
    expect((await relayRequest(holder)).code).toBe("invalid_account");

    // Pending: knocked, the holder has not accepted.
    const pending = await login();
    const knockId = sendKnock(pending, locator);
    await holder.next(forKnock(knockId, "doorKnocked"));
    sendFrame(pending, knockId, 0, Buffer.alloc(64));
    await holder.next(forKnock(knockId, "doorFrame"));
    expect((await relayRequest(pending)).code).toBe("invalid_account");
    // Accepted: eligible while the knock lasts and after it ends with done;
    // its holder only while the knock lasts.
    sendAccept(holder, knockId);
    await Bun.sleep(50);
    expect((await relayRequest(pending)).code).toBe("relay_busy");
    expect((await relayRequest(holder)).code).toBe("relay_busy");
    sendEnd(pending, knockId, "done");
    await holder.next(forKnock(knockId, "doorEnd"));
    expect((await relayRequest(pending)).code).toBe("relay_busy");
    expect((await relayRequest(holder)).code).toBe("invalid_account");

    // Refused.
    const refused = await login();
    const second = sendKnock(refused, locator);
    await holder.next(forKnock(second, "doorKnocked"));
    sendEnd(holder, second, "refused");
    await refused.next(forKnock(second, "doorEnd"));
    expect((await relayRequest(refused)).code).toBe("invalid_account");

    // Abandoned by the arrival, and ended with `done` by an arrival the
    // holder never accepted.
    for (const reason of ["gone", "done"] as const) {
      const walker = await login();
      const third = sendKnock(walker, locator);
      await holder.next(forKnock(third, "doorKnocked"));
      sendEnd(walker, third, reason);
      await holder.next(forKnock(third, "doorEnd"));
      expect((await relayRequest(walker)).code).toBe("invalid_account");
    }

    // The door closes (a one-use link's door does so once it admitted its
    // guest): the holder stays ineligible, the admitted arrival stays
    // eligible while its socket is open.
    await closeDoor(holder, locator);
    expect((await relayRequest(holder)).code).toBe("invalid_account");
    expect((await relayRequest(pending)).code).toBe("relay_busy");

    // The door opens again at the same locator under a new key (new words
    // were not chosen, or a squatter took it): the earlier admission is the
    // arrival's socket's, untouched, and an arrival the new door accepts is
    // eligible too.
    const rotated = await login();
    expect((await openDoor(rotated, locator, newDoorKey())).type).toBe(
      "doorOpened",
    );
    expect((await relayRequest(pending)).code).toBe("relay_busy");
    const newcomer = await login();
    const fourth = sendKnock(newcomer, locator);
    await rotated.next(forKnock(fourth, "doorKnocked"));
    sendAccept(rotated, fourth);
    await Bun.sleep(50);
    sendEnd(newcomer, fourth, "done");
    await rotated.next(forKnock(fourth, "doorEnd"));
    expect((await relayRequest(newcomer)).code).toBe("relay_busy");
  });

  // Online guesses (security review, 5 December): every knock that reaches a
  // holder and ends without the holder's acceptance counts against the
  // arrival's source, however it ends.
  test("knocking and leaving before the answer counts like a refused PIN", async () => {
    const holder = await login();
    const locator = newLocator();
    await openDoor(holder, locator, newDoorKey());

    // One source waits for three refusals.
    const patient = ip();
    const waiting = await login(patient);
    for (let i = 0; i < 3; i++) {
      const id = sendKnock(waiting, locator);
      await holder.next(forKnock(id, "doorKnocked"));
      sendEnd(holder, id, "refused");
      await waiting.next(forKnock(id, "doorEnd"));
    }
    const afterRefusals = sendKnock(waiting, locator);
    const patientBusy = await waiting.next(forKnock(afterRefusals, "doorBusy"));

    // Another knocks with a guess and closes its socket before any answer,
    // three times, from three sockets of one source.
    const impatient = ip();
    for (let i = 0; i < 3; i++) {
      const runner = await login(impatient);
      const id = sendKnock(runner, locator);
      sendFrame(runner, id, 0, Buffer.alloc(64));
      await holder.next(forKnock(id, "doorKnocked"));
      runner.close();
      await runner.closedAt;
      expect((await holder.next(forKnock(id, "doorEnd"))).reason).toBe("gone");
    }
    const again = await login(impatient);
    const next = sendKnock(again, locator);
    const impatientBusy = await again.next(forKnock(next, "doorBusy"));
    expect(impatientBusy.retryAfterSeconds).toBe(patientBusy.retryAfterSeconds);

    // A third abandons with doorEnd on one socket: the same.
    const quitter = await login();
    for (let i = 0; i < 3; i++) {
      const id = sendKnock(quitter, locator);
      await holder.next(forKnock(id, "doorKnocked"));
      sendEnd(quitter, id, "gone");
      await holder.next(forKnock(id, "doorEnd"));
    }
    const last = sendKnock(quitter, locator);
    expect(
      (await quitter.next(forKnock(last, "doorBusy"))).retryAfterSeconds,
    ).toBe(patientBusy.retryAfterSeconds);

    // An accepted knock that ends with done counts nothing.
    const welcome = await login();
    for (let i = 0; i < 4; i++) {
      const id = sendKnock(welcome, locator);
      await holder.next(forKnock(id, "doorKnocked"));
      sendAccept(holder, id);
      await Bun.sleep(20);
      sendEnd(welcome, id, "done");
      await holder.next(forKnock(id, "doorEnd"));
    }
    const fifth = sendKnock(welcome, locator);
    await holder.next(forKnock(fifth, "doorKnocked"));
  });
});
