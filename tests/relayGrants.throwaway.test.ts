import { expect, test } from "bun:test";
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { Pool } from "pg";
import {
  freshDatabase,
  migrationNames,
  throwawayServerUrl,
} from "./db/throwawayPostgres";
import {
  login,
  joinRoom,
  roomLocator,
  startSignalingWorker,
} from "./db/signalingWorker";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RelayGrants, relayConfig } from "../src/relay/grants";
import { workInput, meetsDifficulty } from "../src/admission/work";
import { Bookings } from "../src/rendezvous/bookings";
import { gateway } from "../src/rendezvous/gateway";
import { relayProof, signalingRelayGrant } from "../src/relay/signaling";

const secret = randomBytes(32).toString("hex");
const config = relayConfig({
  COTURN_SECRET: secret,
  COTURN_URLS:
    "turn:relay.test:58678?transport=udp,turns:relay.test:58679?transport=tcp",
})!;
const account = { kind: "account" as const, id: "test-account" };
const local = test.skipIf(!throwawayServerUrl);

function solve(puzzle: { challenge: string; difficulty: number }) {
  const work = workInput(puzzle.challenge);
  for (let nonce = 0; ; nonce++) {
    work.writeBigUInt64BE(BigInt(nonce), work.length - 8);
    if (
      meetsDifficulty(
        createHash("sha256").update(work).digest(),
        puzzle.difficulty,
      )
    )
      return {
        challenge: puzzle.challenge,
        nonce: work.subarray(-8).toString("hex"),
      };
  }
}

test("the relay requires an operator secret and a usable endpoint", () => {
  expect(relayConfig({})).toBeUndefined();
  expect(
    relayConfig({ COTURN_SECRET: secret, COTURN_URLS: "stun:lookup.test" }),
  ).toBeUndefined();
  expect(() =>
    relayConfig({ COTURN_SECRET: "short", COTURN_URLS: "turn:relay.test" }),
  ).toThrow();
  for (const url of [
    "turn:relay.test:0",
    "turn:relay.test:65536",
    "turns:relay.test?transport=udp",
    "turn:[abc:def]",
  ])
    expect(
      relayConfig({ COTURN_SECRET: secret, COTURN_URLS: url }),
    ).toBeUndefined();
  expect(
    relayConfig({
      COTURN_SECRET: secret,
      COTURN_URLS: [...config.urls].reverse().join(","),
    })?.scope,
  ).toBe(config.scope);
});

for (const withBinary of [false, true]) {
  const binary = process.env.P2PARTY_TEST_COTURN_BINARY;
  test.skipIf(!throwawayServerUrl || (withBinary && !binary))(
    withBinary
      ? "one server supplies a signed named-room grant and a sponsored-seat grant with the live relay child"
      : "one server serves named rooms and sponsored introductions while a missing relay secret refuses grants",
    async () => {
      const db = await freshDatabase(migrationNames);
      const dir = await mkdtemp(join(tmpdir(), "p2party-grant-e2e-"));
      let worker: Awaited<ReturnType<typeof startSignalingWorker>> | undefined;
      let member: Awaited<ReturnType<typeof login>> | undefined;
      try {
        await db.client.query("CREATE SCHEMA p2party_rendezvous");
        worker = await startSignalingWorker(db.url, {
          P2PARTY_ROLES: "signal,introduce,relay",
          RENDEZVOUS_ORIGINS: "https://first.test,https://second.test",
          ...(withBinary
            ? {
                P2PARTY_COTURN_BINARY: binary!,
                P2PARTY_STATE_DIR: dir,
                COTURN_SECRET: secret,
                COTURN_URLS: "turn:relay.test:58683?transport=udp",
                P2PARTY_TURN_LISTEN_IP: "127.0.0.1",
                P2PARTY_TURN_PORT: "58683",
                P2PARTY_TURN_MIN_PORT: "58851",
                P2PARTY_TURN_MAX_PORT: "58899",
              }
            : {}),
        });
        const origin = "http://" + worker.host;
        const post = (part: string, key: string, body: object = {}) =>
          fetch(origin + "/service/" + part, {
            method: "POST",
            headers: {
              host: "first.test",
              authorization: "Bearer " + key,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          });
        member = await login(worker, { ip: "127.0.0.1" });
        expect((await joinRoom(member, roomLocator())).type).toBe("roomId");
        expect(member.received.some((f) => "turnCredentials" in f)).toBe(false);
        const checkout = await post(
          "reserve",
          randomBytes(32).toString("base64url"),
          { price: 0, maxCharge: 0 },
        );
        expect(checkout.status).toBe(200);
        const seat = (await checkout.json()).participants.host;
        expect((await post("activate", seat)).status).toBe(200);
        const frame = {
          fromPeerId: member.id.peerId,
          protocolVersion: 5,
          requestId: randomUUID(),
        };
        if (withBinary) {
          let invitation: Response | undefined;
          for (let attempt = 0; attempt < 50; attempt++) {
            invitation = await post("relay-grant", seat);
            if (invitation.status !== 503) break;
            await Bun.sleep(100);
          }
          expect(invitation?.status).toBe(200);
          const anonymous = await (
            await post("relay-grant", seat, solve(await invitation!.json()))
          ).json();
          expect(anonymous.credential).toBeString();
          member.send({ ...frame, type: "relay-challenge" });
          const challenge = (await member.next("relay-challenge")).result as {
            challenge: string;
            difficulty: number;
          };
          const request = {
            ...frame,
            type: "relay-grant" as const,
            ...solve(challenge),
            signature: "",
          };
          request.signature = sign(
            null,
            relayProof(worker.host, member.challengeId!, request),
            member.id.privateKey,
          ).toString("hex");
          member.send(request);
          const result = (await member.next("relay-grant")).result as {
            username: string;
            credential: string;
          };
          expect(result.credential).toBeString();
          expect(result.username).not.toBe(anonymous.username);
          expect(
            (
              await db.client.query(
                "SELECT count(*)::int AS n FROM p2party_relay.grants",
              )
            ).rows[0].n,
          ).toBe(2);
        } else {
          member.send({ ...frame, type: "relay-challenge" });
          expect((await member.next("relay-challenge")).result).toMatchObject({
            code: "relay_busy",
          });
          const busy = await post("relay-grant", seat);
          expect(busy.status).toBe(503);
          expect(busy.headers.get("retry-after")).toBe("30");
        }
      } finally {
        member?.close();
        await worker?.stop();
        await db.drop();
        await rm(dir, { recursive: true, force: true });
      }
    },
    40_000,
  );
}

local(
  "a named-room grant needs a signature for this server, socket generation and solved puzzle",
  async () => {
    const db = await freshDatabase([]);
    const pool = new Pool({ connectionString: db.url });
    const grants = new RelayGrants(pool, config, () => true, { baseBits: 4 });
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const key = publicKey
      .export({ format: "der", type: "spki" })
      .subarray(-32)
      .toString("hex");
    const host = "signal.test:54321",
      generation = randomUUID();
    const frame = {
      fromPeerId: randomUUID(),
      protocolVersion: 5,
      requestId: randomUUID(),
    };
    try {
      await grants.initialize();
      const puzzle = await signalingRelayGrant(
        grants,
        { ...frame, type: "relay-challenge" },
        host,
        generation,
        key,
        () => true,
      );
      if (!("challenge" in puzzle)) throw Error("missing challenge");
      const request = {
        ...frame,
        type: "relay-grant" as const,
        ...solve(puzzle),
        signature: "",
      };
      request.signature = sign(
        null,
        relayProof(host, generation, request),
        privateKey,
      ).toString("hex");
      for (const [authority, session] of [
        ["different.test", generation],
        [host, randomUUID()],
      ]) {
        expect(
          await signalingRelayGrant(
            grants,
            request,
            authority,
            session,
            key,
            () => true,
          ),
        ).toMatchObject({ code: "invalid_work" });
      }
      expect(
        await signalingRelayGrant(
          grants,
          request,
          host,
          generation,
          key,
          () => false,
        ),
      ).toMatchObject({ code: "invalid_work" });
      expect(
        await signalingRelayGrant(
          grants,
          request,
          host,
          generation,
          key,
          () => true,
        ),
      ).toHaveProperty("credential");
      expect(
        await signalingRelayGrant(
          grants,
          request,
          host,
          generation,
          key,
          () => true,
        ),
      ).toMatchObject({ code: "invalid_work" });
      expect(
        await signalingRelayGrant(
          undefined,
          request,
          host,
          generation,
          key,
          () => true,
        ),
      ).toMatchObject({ code: "relay_busy" });
    } finally {
      await pool.end();
      await db.drop();
    }
  },
);

local(
  "the hosted endpoint issues only to a currently active seat, with Hazel absent",
  async () => {
    const db = await freshDatabase([]);
    const bookings = new Bookings(db.url);
    let healthy = true;
    const grants = new RelayGrants(bookings.pool, config, () => healthy, {
      baseBits: 4,
    });
    const origins = ["https://first.test", "https://second.test"];
    const handler = gateway(bookings, origins, origins, grants);
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await Promise.all([bookings.initialize(), grants.initialize()]);
      const key = randomBytes(32).toString("base64url");
      const reservation = await bookings.reserve(key, 0, 0);
      const hostSeat = reservation.participants?.host;
      if (!hostSeat) throw Error("missing sponsored seat");
      const call = (seat: string, body: unknown) =>
        handler(
          new Request(origins[0] + "/service/relay-grant", {
            method: "POST",
            headers: { authorization: "Bearer " + seat },
            body: JSON.stringify(body),
          }),
        );
      expect((await call(key, {})).status).toBe(401);
      expect((await call(hostSeat, {})).status).toBe(401);
      await bookings.activate(hostSeat);
      const invitation = await call(hostSeat, {});
      expect(invitation.status).toBe(200);
      const solution = solve(await invitation.json());
      healthy = false;
      const busy = await call(hostSeat, solution);
      expect(busy.status).toBe(503);
      expect(busy.headers.get("retry-after")).toBe("30");
      healthy = true;
      expect((await call(hostSeat, solution)).status).toBe(200);
      expect((await call(hostSeat, solution)).status).toBe(401);
      const waiting = solve(await (await call(hostSeat, {})).json());
      await db.client.query(
        "UPDATE p2party_rendezvous.seats SET ends_at=now()-interval '1 second'",
      );
      expect((await call(hostSeat, waiting)).status).toBe(401);
    } finally {
      await bookings.close();
      await db.drop();
    }
  },
);

local(
  "workers spend each puzzle once, reserve capacity and enforce the rolling account quota",
  async () => {
    const db = await freshDatabase([]);
    const pools = [
      new Pool({ connectionString: db.url }),
      new Pool({ connectionString: db.url }),
    ];
    const [first, second] = pools.map(
      (pool) =>
        new RelayGrants(pool, config, () => true, { baseBits: 4, capacity: 4 }),
    );
    try {
      await Promise.all([first.initialize(), second.initialize()]);
      const challenge = await first.challenge(account);
      const work = solve(challenge);
      await expect(
        second.redeem({ ...account, id: "other-account" }, work),
      ).rejects.toMatchObject({ status: 401 });
      const replies = await Promise.allSettled([
        first.redeem(account, work),
        second.redeem(account, work),
      ]);
      expect(replies.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const success = replies.find((r) => r.status === "fulfilled")!;
      if (success.status !== "fulfilled") throw Error("missing grant");
      const grant = success.value;
      expect(grant.urls).toEqual(config.urls);
      expect(grant.username).toMatch(
        new RegExp("^" + grant.expiresAtUnixSeconds + ":[A-Za-z0-9_-]{22}$"),
      );
      expect(grant.credential).toBe(
        createHmac("sha1", secret).update(grant.username).digest("base64"),
      );
      expect(
        grant.expiresAtUnixSeconds - Math.floor(Date.now() / 1000),
      ).toBeWithin(899, 901);
      const other = { ...account, id: "another-account" };
      const waiting = solve(await first.challenge(other));
      for (let i = 1; i < 4; i++) {
        const puzzle = await second.challenge(account);
        if (i === 3)
          expect(puzzle.difficulty).toBeGreaterThan(challenge.difficulty);
        await first.redeem(account, solve(puzzle));
      }
      await expect(second.redeem(other, waiting)).rejects.toMatchObject({
        code: "relay_busy",
        status: 429,
      });
      await db.client.query(
        "UPDATE p2party_relay.grants SET ends_at=now()-interval '1 second'",
      );
      await expect(first.challenge(account)).rejects.toMatchObject({
        code: "relay_busy",
        status: 429,
      });
      expect((await second.redeem(other, waiting)).username).not.toBe(
        grant.username,
      );
      await db.client.query(
        "UPDATE p2party_relay.grants SET issued_at=now()-interval '61 minutes',ends_at=now()-interval '46 minutes'",
      );
      await first.redeem(account, solve(await second.challenge(account)));
      const stopped = new RelayGrants(pools[0], config, () => false);
      await expect(stopped.challenge(account)).rejects.toMatchObject({
        code: "relay_busy",
        status: 503,
      });
    } finally {
      await Promise.all(pools.map((p) => p.end()));
      await db.drop();
    }
  },
);
