/**
 * A small client for signaling protocol 8, door mode; not a test file.
 *
 * It speaks exactly the frames of research/plans/2026-12-02/08-one-room-spec.md
 * section 2.2 as src/door/ implements them, so the acceptance tests of
 * section 12 that need no SDK can run against a real worker: log in on
 * `/ws?protocol=8`, open a door with a door key's proof, knock, relay frames
 * and end. `pinSession` stands in for the PIN handshake the SDK runs over
 * those frames: it reveals nothing about the PIN to the server and ends in
 * `doorEnd {refused}` for a wrong one, as the real one does.
 */
import crypto from "node:crypto";

import { loginProof } from "../../src/utils/loginProof";
import { doorOpenProof } from "../../src/door/protocol";
import { relayProof } from "../../src/relay/signaling";
import { solve } from "../utils/sponsoredAdmission";
import { newIdentity, type Identity } from "../db/signalingWorker";

export type Frame = Record<string, unknown> & { type: string };

export interface DoorKey {
  /** The Ed25519 public key, unpadded base64url. */
  publicKey: string;
  privateKey: crypto.KeyObject;
}

export const newDoorKey = (): DoorKey => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ format: "jwk" }).x!,
    privateKey,
  };
};

/** A random locator, as the SDK derives one from the words and the PIN. */
export const newLocator = (): string => crypto.randomBytes(64).toString("hex");
export const newKnockId = (): string =>
  crypto.randomBytes(16).toString("base64url");

export interface DoorSession {
  ws: WebSocket;
  id: Identity;
  challengeId: string;
  /** The service's public authority, which login and door proofs bind. */
  host: string;
  /** Every frame received after login, in order. */
  received: Frame[];
  closed?: { code: number; reason: string };
  closedAt: Promise<{ code: number; reason: string }>;
  send(frame: object): void;
  /** The first frame not yet taken that matches. */
  next(match: (frame: Frame) => boolean, ms?: number): Promise<Frame>;
  close(): void;
}

export interface DoorLoginOptions {
  /** Sent as X-Real-IP, which the worker trusts from loopback. */
  ip: string;
  id?: Identity;
  timeoutMs?: number;
  /** Connect without `?protocol=8` (protocol 7 until the cutover). */
  path?: string;
}

/**
 * Open a protocol-8 socket on `worker.host`, prove a key and keep answering
 * pings. Proofs bind `worker.signHost` when given: the service's public
 * authority (SIGNALING_HOST), for a socket opened on one worker's own port.
 */
export const doorLogin = (
  worker: { host: string; signHost?: string },
  options: DoorLoginOptions,
): Promise<DoorSession> =>
  new Promise((resolve, reject) => {
    const id = options.id ?? newIdentity();
    const signHost = worker.signHost ?? worker.host;
    const ws = new WebSocket(
      `ws://${worker.host}${options.path ?? "/ws?protocol=8"}`,
      {
        headers: { "x-real-ip": options.ip, "x-forwarded-for": options.ip },
      } as unknown as string[],
    );
    const pending: Frame[] = [];
    const waiters: {
      match: (frame: Frame) => boolean;
      resolve: (frame: Frame) => void;
    }[] = [];
    let markClosed!: (close: { code: number; reason: string }) => void;
    const session: DoorSession = {
      ws,
      id,
      challengeId: "",
      host: signHost,
      received: [],
      closedAt: new Promise((done) => {
        markClosed = done;
      }),
      send: (frame) => {
        ws.send(JSON.stringify(frame));
      },
      next: (match, ms = 10_000) =>
        new Promise((resolveNext, rejectNext) => {
          const found = pending.findIndex(match);
          if (found >= 0) {
            resolveNext(pending.splice(found, 1)[0]!);
            return;
          }
          const waiter = { match, resolve: resolveNext };
          waiters.push(waiter);
          setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index < 0) return;
            waiters.splice(index, 1);
            rejectNext(new Error("timed out waiting for a door frame"));
          }, ms);
        }),
      close: () => {
        ws.close();
      },
    };
    const timer = setTimeout(() => {
      reject(new Error("door login timed out"));
      ws.close();
    }, options.timeoutMs ?? 20_000);
    ws.onmessage = (event) => {
      const frame = JSON.parse(String(event.data)) as Frame;
      if (frame.type === "authChallenge") {
        session.send({
          type: "challenge",
          publicKey: id.publicKey,
          challenge: frame.challenge,
          signature: crypto
            .sign(
              null,
              loginProof(signHost, frame.challenge as string),
              id.privateKey,
            )
            .toString("hex"),
          protocolVersion: frame.protocolVersion,
        });
        return;
      }
      if (frame.type === "ping") {
        session.send({ type: "pong", fromPeerId: id.peerId });
        return;
      }
      if (frame.type === "challenge") {
        session.challengeId = String(frame.challengeId);
        clearTimeout(timer);
        resolve(session);
        return;
      }
      session.received.push(frame);
      const waiter = waiters.findIndex((w) => w.match(frame));
      if (waiter >= 0) waiters.splice(waiter, 1)[0]!.resolve(frame);
      else pending.push(frame);
    };
    ws.onclose = (event) => {
      session.closed = { code: event.code, reason: event.reason };
      markClosed(session.closed);
      clearTimeout(timer);
      reject(new Error(`closed ${String(event.code)} ${event.reason}`));
    };
    ws.onerror = () => {};
  });

/** The `doorOpen` frame for `locator`, signed with `key`. */
export const doorOpenFrame = (
  session: Pick<DoorSession, "host" | "challengeId">,
  locator: string,
  key: DoorKey,
  options: { replace?: boolean; requestId?: string } = {},
) => {
  const requestId = options.requestId ?? crypto.randomUUID();
  return {
    type: "doorOpen",
    protocolVersion: 8,
    requestId,
    locator,
    doorKey: key.publicKey,
    proof: crypto
      .sign(
        null,
        doorOpenProof(session.host, session.challengeId, locator, requestId),
        key.privateKey,
      )
      .toString("base64url"),
    ...(options.replace ? { replace: true } : {}),
  };
};

/** Open a door; resolves to `doorOpened`, `doorHeld` or `doorRefused`. */
export const openDoor = async (
  session: DoorSession,
  locator: string,
  key: DoorKey,
  options: { replace?: boolean } = {},
): Promise<Frame> => {
  const frame = doorOpenFrame(session, locator, key, options);
  session.send(frame);
  return session.next(
    (f) =>
      ["doorOpened", "doorHeld", "doorRefused"].includes(f.type) &&
      f.requestId === frame.requestId,
  );
};

export const closeDoor = async (
  session: DoorSession,
  locator: string,
): Promise<Frame> => {
  const requestId = crypto.randomUUID();
  session.send({ type: "doorClose", protocolVersion: 8, requestId, locator });
  return session.next(
    (f) => f.type === "doorClosed" && f.requestId === requestId,
  );
};

export const sendKnock = (
  session: DoorSession,
  locator: string,
  knockId = newKnockId(),
): string => {
  session.send({ type: "doorKnock", protocolVersion: 8, knockId, locator });
  return knockId;
};

export const sendFrame = (
  session: DoorSession,
  knockId: string,
  seq: number,
  data: Uint8Array | string,
): void => {
  session.send({
    type: "doorFrame",
    protocolVersion: 8,
    knockId,
    seq,
    data:
      typeof data === "string" ? data : Buffer.from(data).toString("base64url"),
  });
};

export const sendEnd = (
  session: DoorSession,
  knockId: string,
  reason: "done" | "refused" | "busy" | "gone",
): void => {
  session.send({ type: "doorEnd", protocolVersion: 8, knockId, reason });
};

/**
 * The holder accepts a knock once the PIN handshake's key confirmation
 * succeeded: from then on the arrival may draw on the door's relay grants,
 * and the knock is not counted as a refused guess when it ends with `done`.
 */
export const sendAccept = (session: DoorSession, knockId: string): void => {
  session.send({ type: "doorAccept", protocolVersion: 8, knockId });
};

/** A relay request on `session`; resolves to its `result`. */
export const relayRequest = async (
  session: DoorSession,
): Promise<{ code?: string }> => {
  const requestId = crypto.randomUUID();
  session.send({
    type: "relay-challenge",
    protocolVersion: 8,
    fromPeerId: session.id.peerId,
    requestId,
  });
  const answer = await session.next(
    (f) => f.type === "relay-challenge" && f.requestId === requestId,
  );
  return answer.result as { code?: string };
};

/**
 * A whole relay grant on `session`: the challenge, its work and the request
 * signed with the socket's login key. Resolves to the grant's `result`: TURN
 * credentials, or a refusal's `code`.
 */
export const relayGrant = async (
  session: DoorSession,
): Promise<{
  code?: string;
  username?: string;
  retryAfterSeconds?: number;
}> => {
  const frame = {
    protocolVersion: 8,
    fromPeerId: session.id.peerId,
    requestId: crypto.randomUUID(),
  };
  session.send({ ...frame, type: "relay-challenge" });
  const challenge = (
    await session.next(
      (f) => f.type === "relay-challenge" && f.requestId === frame.requestId,
    )
  ).result as { code?: string; challenge?: string; difficulty?: number };
  if (challenge.code !== undefined || !challenge.challenge) return challenge;
  const request = {
    ...frame,
    requestId: crypto.randomUUID(),
    type: "relay-grant" as const,
    ...solve({
      challenge: challenge.challenge,
      difficulty: challenge.difficulty!,
    }),
    signature: "",
  };
  request.signature = crypto
    .sign(
      null,
      relayProof(session.host, session.challengeId, request),
      session.id.privateKey,
    )
    .toString("hex");
  session.send(request);
  return (
    await session.next(
      (f) => f.type === "relay-grant" && f.requestId === request.requestId,
      30_000,
    )
  ).result as { code?: string; username?: string };
};

/** A frame for `knockId` of one of `types`. */
export const forKnock =
  (knockId: string, ...types: string[]) =>
  (frame: Frame): boolean =>
    frame.knockId === knockId && types.includes(frame.type);

/**
 * What the PIN handshake looks like to the server: the arrival sends a
 * commitment to its PIN guess bound to the knock, the holder checks it and
 * answers with an "invitation", or ends the knock as `refused`. The real
 * session (CPace + 3DH + ML-KEM-1024) has more rounds and larger frames;
 * the server cannot tell them apart and does not try.
 */
export const pinCommitment = (pin: string, knockId: string): Buffer =>
  crypto
    .createHmac("sha512", `p2party-test-pin\0${pin}`)
    .update(knockId)
    .digest();

/** The holder's side: answer every knock on `session` for `pin`. */
export const serveDoor = (
  session: DoorSession,
  pin: string,
  options: { invitationBytes?: number } = {},
): { stop(): void; admitted: string[]; refused: string[] } => {
  const admitted: string[] = [];
  const refused: string[] = [];
  let stopped = false;
  void (async () => {
    while (!stopped) {
      let knocked: Frame;
      try {
        knocked = await session.next((f) => f.type === "doorKnocked", 1_000);
      } catch {
        if (session.closed) return;
        continue;
      }
      const knockId = String(knocked.knockId);
      void (async () => {
        try {
          const hello = await session.next(
            forKnock(knockId, "doorFrame", "doorEnd"),
            30_000,
          );
          if (hello.type !== "doorFrame") return;
          const guess = Buffer.from(String(hello.data), "base64url");
          if (!crypto.timingSafeEqual(guess, pinCommitment(pin, knockId))) {
            sendEnd(session, knockId, "refused");
            refused.push(knockId);
            return;
          }
          sendAccept(session, knockId);
          sendFrame(
            session,
            knockId,
            0,
            crypto.randomBytes(options.invitationBytes ?? 2048),
          );
          const done = await session.next(
            forKnock(knockId, "doorFrame", "doorEnd"),
            30_000,
          );
          if (done.type === "doorFrame") {
            // The sealed answer: relayed, never read.
            sendFrame(session, knockId, 1, crypto.randomBytes(64));
            await session.next(forKnock(knockId, "doorEnd"), 30_000);
          }
          admitted.push(knockId);
        } catch {
          // A knock that timed out on the test's side.
        }
      })();
    }
  })();
  return {
    stop: () => {
      stopped = true;
    },
    admitted,
    refused,
  };
};

export type ArrivalOutcome =
  | { kind: "admitted"; knockId: string; ms: number }
  | { kind: "refused"; knockId: string }
  | { kind: "absent" | "busy"; knockId: string; retryAfterSeconds: number }
  | { kind: "gone"; knockId: string };

/** The arrival's side: knock at `locator` with a PIN guess. */
export const arrive = async (
  session: DoorSession,
  locator: string,
  pin: string,
): Promise<ArrivalOutcome> => {
  const started = performance.now();
  const knockId = sendKnock(session, locator);
  sendFrame(session, knockId, 0, pinCommitment(pin, knockId));
  const first = await session.next(
    forKnock(knockId, "doorFrame", "doorEnd", "doorAbsent", "doorBusy"),
  );
  if (first.type === "doorAbsent" || first.type === "doorBusy")
    return {
      kind: first.type === "doorAbsent" ? "absent" : "busy",
      knockId,
      retryAfterSeconds: Number(first.retryAfterSeconds),
    };
  if (first.type === "doorEnd")
    return first.reason === "refused"
      ? { kind: "refused", knockId }
      : { kind: "gone", knockId };
  // The invitation came: send the sealed answer, read the reply, end.
  sendFrame(session, knockId, 1, crypto.randomBytes(1024));
  const reply = await session.next(forKnock(knockId, "doorFrame", "doorEnd"));
  if (reply.type === "doorEnd") return { kind: "gone", knockId };
  sendEnd(session, knockId, "done");
  return { kind: "admitted", knockId, ms: performance.now() - started };
};
