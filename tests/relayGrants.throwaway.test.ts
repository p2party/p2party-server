import { accountRelayProof, publicRelay } from "../src/relay/http";
import { freshSource } from "./utils/grantSources";
import {
  admissionAddress,
  admissionSources,
  trustedProxyAddresses,
} from "../src/utils/admission";
import { ed25519Only } from "../src/utils/signalingIdentity";
import { solve, reserveSponsored } from "./utils/sponsoredAdmission";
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
import { startSignalingWorker, freePort } from "./db/signalingWorker";
import {
  arrive,
  doorLogin,
  newDoorKey,
  newLocator,
  openDoor,
  serveDoor,
  type DoorSession,
} from "./door/doorClient";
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
// The tests that start the server exercise its real on-disk grant permits.
const permits = {
  issue: async (_name: string) => {},
  retire: async (_name: string) => {},
};

local(
  "the relay periodically erases expired seat and hourly account records without another redemption",
  async () => {
    const db = await freshDatabase([]);
    const pool = new Pool({ connectionString: db.url, max: 1 });
    const grants = new RelayGrants(pool, config, () => true, permits);
    let stop: (() => Promise<void>) | undefined;
    try {
      await grants.initialize();
      stop = grants.startCleanup(100);
      await pool.query("SELECT 1");
      // The operator may have replaced its former TURN endpoints (and scope).
      await pool.query(`INSERT INTO p2party_relay.grants(scope,puzzle,account,issued_at,ends_at,returned_at)
      SELECT scope, decode(repeat(id,64),'hex'), CASE WHEN named THEN decode(repeat('ab',64),'hex') ELSE NULL END,
             now()-issued_ago, now()-ended_ago, CASE WHEN returned THEN now() END
      FROM (VALUES
        ('old','01',false,interval '16 minutes',interval '1 minute',false),
        ('current','02',false,interval '5 minutes',interval '-10 minutes',true),
        ('old','03',true,interval '61 minutes',interval '46 minutes',true),
        ('current','04',true,interval '45 minutes',interval '30 minutes',true)
      ) AS sample(scope,id,named,issued_ago,ended_ago,returned)`);
      const remaining = () =>
        pool.query(
          "SELECT encode(substring(puzzle from 1 for 1),'hex') AS id FROM p2party_relay.grants ORDER BY id",
        );
      const deadline = Date.now() + 2000;
      while ((await remaining()).rowCount !== 2 && Date.now() < deadline)
        await Bun.sleep(20);
      expect((await remaining()).rows).toEqual([{ id: "02" }, { id: "04" }]);
    } finally {
      await stop?.();
      await pool.end();
      await db.drop();
    }
  },
);

test("admission v2 agrees with a native Web Crypto SHA-512 work vector", async () => {
  const input = workInput("p2party admission SHA-512 vector 1");
  input.writeBigUInt64BE(276n, input.length - 8);
  const digest = Buffer.from(await crypto.subtle.digest("SHA-512", input));
  expect(digest.toString("hex")).toBe(
    "000b52e148248a1b9e44b1a0c8d63e9aa634a8aac330f15a597f032261e788605fea809e74555bacceee0396f207dca25f320152ce552935574b6b4891f9b62c",
  );
  expect(meetsDifficulty(digest, 12)).toBe(true);
  expect(meetsDifficulty(digest, 13)).toBe(false);
});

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
      let holder: DoorSession | undefined;
      let member: DoorSession | undefined;
      try {
        await db.client.query("CREATE SCHEMA p2party_rendezvous");
        worker = await startSignalingWorker(db.url, {
          P2PARTY_ROLES: "signal,introduce,relay",
          RENDEZVOUS_WORK_BITS: "4",
          RENDEZVOUS_STORE_PORTS: [freePort(), freePort()].join(","),
          P2PARTY_STATE_DIR: dir,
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
        // Door grants go to a socket a door admitted, or to a holder while
        // somebody it accepted is entering (security review of 6 December,
        // H1): the member is an arrival its holder admitted with the PIN.
        holder = await doorLogin(worker, { ip: "127.0.0.1" });
        const locator = newLocator();
        expect((await openDoor(holder, locator, newDoorKey())).type).toBe(
          "doorOpened",
        );
        const door = serveDoor(holder, "2468");
        member = await doorLogin(worker, { ip: "127.0.0.2" });
        expect((await arrive(member, locator, "2468")).kind).toBe("admitted");
        door.stop();
        expect(member.received.some((f) => "turnCredentials" in f)).toBe(false);
        const key = randomBytes(32).toString("base64url");
        const terms = { price: 0, maxCharge: 0 };
        const challenge = await post("reserve", key, terms);
        expect(challenge.status).toBe(428);
        const checkout = await post("reserve", key, {
          ...terms,
          work: solve(await challenge.json()),
        });
        expect(checkout.status).toBe(200);
        const seat = (await checkout.json()).participants.host;
        expect((await post("activate", seat)).status).toBe(200);
        const frame = {
          fromPeerId: member.id.peerId,
          protocolVersion: 8,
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
          const challenge = (
            await member.next((f) => f.type === "relay-challenge")
          ).result as {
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
          const result = (await member.next((f) => f.type === "relay-grant"))
            .result as {
            username: string;
            credential: string;
          };
          expect(result.credential).toBeString();
          expect(result.username).not.toBe(anonymous.username);
          await db.client.query(
            "UPDATE p2party_rendezvous.seats SET ends_at=now()-interval '1 second'",
          );
          expect(
            (
              await post("relay-grant", anonymous.credential, {
                returnUsername: anonymous.username,
              })
            ).status,
          ).toBe(200);
          member.send({
            ...frame,
            type: "relay-return",
            username: result.username,
            credential: result.credential,
          });
          expect(
            (await member.next((f) => f.type === "relay-return")).result,
          ).toEqual({
            returned: true,
          });
          expect(
            (
              await db.client.query(
                "SELECT count(*)::int AS n FROM p2party_relay.grants WHERE returned_at IS NOT NULL",
              )
            ).rows[0].n,
          ).toBe(2);
        } else {
          member.send({ ...frame, type: "relay-challenge" });
          expect(
            (await member.next((f) => f.type === "relay-challenge")).result,
          ).toMatchObject({
            code: "relay_busy",
          });
          const busy = await post("relay-grant", seat);
          expect(busy.status).toBe(503);
          expect(busy.headers.get("retry-after")).toBe("30");
        }
      } finally {
        member?.close();
        holder?.close();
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
    const grants = new RelayGrants(pool, config, () => true, permits, {
      baseBits: 4,
    });
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const key = publicKey
      .export({ format: "der", type: "spki" })
      .subarray(-32)
      .toString("hex");
    const host = "signal.test:54321",
      generation = randomUUID();
    const frame = {
      fromPeerId: randomUUID(),
      protocolVersion: 8,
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
        freshSource(),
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
            freshSource(),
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
          freshSource(),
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
          freshSource(),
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
          freshSource(),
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
          freshSource(),
        ),
      ).toMatchObject({ code: "relay_busy" });
    } finally {
      await pool.end();
      await db.drop();
    }
  },
);

local(
  "the hosted endpoint issues only to a currently active seat, with the ledger absent",
  async () => {
    const db = await freshDatabase([]);
    const bookings = new Bookings(db.url, { baseBits: 4 });
    let healthy = true;
    const grants = new RelayGrants(
      bookings.pool,
      config,
      () => healthy,
      permits,
      {
        baseBits: 4,
      },
    );
    const origins = ["https://first.test", "https://second.test"];
    const handler = gateway(bookings, origins, origins, grants);
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await Promise.all([bookings.initialize(), grants.initialize()]);
      const key = randomBytes(32).toString("base64url");
      const reservation = await reserveSponsored(bookings, key);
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
        new RelayGrants(pool, config, () => true, permits, {
          baseBits: 4,
          capacity: 4,
        }),
    );
    try {
      await Promise.all([first.initialize(), second.initialize()]);
      const challenge = await first.challenge(account, freshSource());
      const work = solve(challenge);
      await expect(
        second.redeem({ ...account, id: "other-account" }, work, freshSource()),
      ).rejects.toMatchObject({ status: 401 });
      const replies = await Promise.allSettled([
        first.redeem(account, work, freshSource()),
        second.redeem(account, work, freshSource()),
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
        createHmac("sha512", secret).update(grant.username).digest("base64"),
      );
      expect(
        grant.expiresAtUnixSeconds - Math.floor(Date.now() / 1000),
      ).toBeWithin(899, 901);
      const other = { ...account, id: "another-account" };
      const waiting = solve(await first.challenge(other, freshSource()));
      for (let i = 1; i < 4; i++) {
        const puzzle = await second.challenge(account, freshSource());
        if (i === 3)
          expect(puzzle.difficulty).toBeGreaterThan(challenge.difficulty);
        await first.redeem(account, solve(puzzle), freshSource());
      }
      await expect(
        second.redeem(other, waiting, freshSource()),
      ).rejects.toMatchObject({
        code: "relay_busy",
        status: 429,
      });
      await expect(
        first.returnGrant(grant.username, "invalid"),
      ).rejects.toMatchObject({ code: "invalid_grant" });
      const returns = await Promise.all(
        [first, second].map((worker) =>
          worker.returnGrant(grant.username, grant.credential),
        ),
      );
      expect(returns).toEqual([{ returned: true }, { returned: true }]);
      expect(
        (
          await db.client.query(
            "SELECT count(*)::int AS n FROM p2party_relay.grants WHERE returned_at IS NOT NULL",
          )
        ).rows[0].n,
      ).toBe(1);
      await expect(
        first.challenge(account, freshSource()),
      ).rejects.toMatchObject({
        code: "relay_busy",
        status: 429,
      });
      expect(
        (await second.redeem(other, waiting, freshSource())).username,
      ).not.toBe(grant.username);
      await db.client.query(
        "UPDATE p2party_relay.grants SET issued_at=now()-interval '61 minutes',ends_at=now()-interval '46 minutes'",
      );
      await first.redeem(
        account,
        solve(await second.challenge(account, freshSource())),
        freshSource(),
      );
      const stopped = new RelayGrants(pools[0], config, () => false, permits);
      await expect(
        stopped.challenge(account, freshSource()),
      ).rejects.toMatchObject({
        code: "relay_busy",
        status: 503,
      });
    } finally {
      await Promise.all(pools.map((p) => p.end()));
      await db.drop();
    }
  },
);

local(
  "a failed native retirement keeps the slot reserved until the return is retried",
  async () => {
    const db = await freshDatabase([]);
    const pool = new Pool({ connectionString: db.url });
    let busy = true;
    const grants = new RelayGrants(
      pool,
      config,
      () => true,
      {
        ...permits,
        async retire() {
          if (busy) throw Error("allocations active");
        },
      },
      { capacity: 1, baseBits: 4 },
    );
    const next = { ...account, id: "next-account" };
    try {
      await grants.initialize();
      const grant = await grants.redeem(
        account,
        solve(await grants.challenge(account, freshSource())),
        freshSource(),
      );
      await expect(
        grants.returnGrant(grant.username, grant.credential),
      ).rejects.toMatchObject({ status: 503 });
      await expect(grants.challenge(next, freshSource())).rejects.toMatchObject(
        {
          status: 429,
        },
      );
      busy = false;
      await grants.returnGrant(grant.username, grant.credential);
      expect(
        await grants.redeem(
          next,
          solve(await grants.challenge(next, freshSource())),
          freshSource(),
        ),
      ).toHaveProperty("credential");
    } finally {
      await pool.end();
      await db.drop();
    }
  },
);

local(
  "the v1 schema keeps outstanding quota while new grants use full SHA-512 IDs",
  async () => {
    const db = await freshDatabase([]);
    const pool = new Pool({ connectionString: db.url });
    const grants = new RelayGrants(pool, config, () => true, permits, {
      baseBits: 4,
    });
    try {
      await db.client.query(`CREATE SCHEMA p2party_relay;
      CREATE TABLE p2party_relay.grants (
        scope text NOT NULL, puzzle bytea NOT NULL CHECK(octet_length(puzzle)=32),
        account bytea CHECK(octet_length(account)=32),
        issued_at timestamptz NOT NULL, ends_at timestamptz NOT NULL,
        PRIMARY KEY (scope,puzzle))`);
      // Two different legacy accounts used one grant each. Either could own
      // the new ID. Their usage must never be added together.
      for (let i = 0; i < 2; i++)
        await db.client.query(
          "INSERT INTO p2party_relay.grants VALUES ($1,$2,$3,now()-interval '30 minutes',now()-interval '15 minutes')",
          [config.scope, randomBytes(32), randomBytes(32)],
        );
      await grants.initialize();
      await grants.initialize();
      for (let i = 0; i < 3; i++)
        await grants.redeem(
          account,
          solve(await grants.challenge(account, freshSource())),
          freshSource(),
        );
      await expect(
        grants.challenge(account, freshSource()),
      ).rejects.toMatchObject({
        status: 429,
      });
      expect(
        (
          await db.client.query(
            "SELECT count(*)::int AS n FROM p2party_relay.grants WHERE octet_length(puzzle)=64 AND octet_length(account)=64 AND octet_length(return_key)=64",
          )
        ).rows[0].n,
      ).toBe(3);
      await db.client.query(
        "UPDATE p2party_relay.grants SET issued_at=now()-interval '61 minutes' WHERE octet_length(account)=32",
      );
      await grants.redeem(
        account,
        solve(await grants.challenge(account, freshSource())),
        freshSource(),
      );
      await expect(
        grants.challenge(account, freshSource()),
      ).rejects.toMatchObject({
        status: 429,
      });
    } finally {
      await pool.end();
      await db.drop();
    }
  },
);

local(
  "a relay-only operator grants a visiting account once and refuses an introduction seat",
  async () => {
    const db = await freshDatabase([]);
    const pool = new Pool({ connectionString: db.url });
    const grants = new RelayGrants(pool, config, () => true, permits, {
      baseBits: 4,
    });
    const origin = "https://relay.example";
    const handler = publicRelay(origin, grants, false, ed25519Only);
    // Incoming TLS is normally terminated by the operator's proxy.
    const worker = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        return handler.accepts(new URL(req.url))
          ? handler.fetch(req, freshSource())
          : new Response(null, { status: 404 });
      },
    });
    const send = (body: unknown, token?: string) =>
      fetch("http://127.0.0.1:" + worker.port + "/service/relay-grant", {
        method: "POST",
        headers: {
          host: "relay.example",
          ...(token ? { authorization: "Bearer " + token } : {}),
        },
        body: JSON.stringify(body),
      });
    const requester = generateKeyPairSync("ed25519");
    const account = Buffer.from(
      requester.publicKey.export({ format: "jwk" }).x!,
      "base64url",
    ).toString("hex");
    try {
      expect(worker.port!).toBeGreaterThan(5000);
      await grants.initialize();
      const available = await send({ account });
      expect(available.status).toBe(200);
      const work = solve(await available.json());
      const signFor = (url: string) =>
        sign(
          null,
          accountRelayProof(url, account, work.challenge, work.nonce),
          requester.privateKey,
        ).toString("hex");
      expect(
        (
          await send({
            account,
            ...work,
            signature: signFor("https://other.example"),
          })
        ).status,
      ).toBe(401);
      const request = { account, ...work, signature: signFor(origin) };
      const reply = await send(request);
      expect(reply.status).toBe(200);
      const grant = await reply.json();
      expect(grant.urls).toEqual(config.urls);
      expect((await send(request)).status).toBe(401);
      expect(
        (await send({}, randomBytes(32).toString("base64url"))).status,
      ).toBe(401);
      expect(
        (await send({ returnUsername: grant.username }, grant.credential))
          .status,
      ).toBe(200);
      expect(
        (
          await db.client.query(
            "SELECT count(*)::int AS issued FROM p2party_relay.grants",
          )
        ).rows[0].issued,
      ).toBe(1);
      expect(
        (
          await db.client.query(
            "SELECT to_regnamespace('p2party_rendezvous') AS intro",
          )
        ).rows[0].intro,
      ).toBeNull();
    } finally {
      await worker.stop(true);
      await pool.end();
      await db.drop();
    }
  },
);

local(
  "a real introduction seat obtains relay work only from the operator that issued it",
  async () => {
    const databases = await Promise.all([freshDatabase([]), freshDatabase([])]);
    const bookings = databases.map(
      (db) => new Bookings(db.url, { baseBits: 4 }),
    );
    try {
      const handlers = await Promise.all(
        bookings.map(async (local, i) => {
          await databases[i].client.query("CREATE SCHEMA p2party_rendezvous");
          const origin = "https://operator-" + i + ".example";
          const grants = new RelayGrants(
            local.pool,
            {
              ...config,
              scope: new URL(origin).host,
              secret: randomBytes(64).toString("hex"),
            },
            () => true,
            permits,
            { baseBits: 4 },
          );
          await Promise.all([local.initialize(), grants.initialize()]);
          const relay = publicRelay(origin, grants, true, ed25519Only);
          return (seat: string) =>
            relay.fetch(
              new Request(origin + "/service/relay-grant", {
                method: "POST",
                headers: { authorization: "Bearer " + seat },
                body: "{}",
              }),
              freshSource(),
            );
        }),
      );
      const booking = await reserveSponsored(
        bookings[0],
        randomBytes(32).toString("base64url"),
      );
      const seat = booking.participants!.guest;
      await bookings[0].activate(seat);
      expect((await handlers[0](seat)).status).toBe(200);
      expect((await handlers[1](seat)).status).toBe(401);
    } finally {
      await Promise.all(bookings.map((instance) => instance.close()));
      await Promise.all(databases.map((db) => db.drop()));
    }
  },
);

local(
  "a proxy relay verifies seats only at the primary origin without reading introduction tables",
  async () => {
    const db = await freshDatabase([]);
    const role = "relay_" + randomBytes(6).toString("hex");
    const password = randomBytes(24).toString("hex");
    const login = new URL(db.url);
    login.username = role;
    login.password = password;
    const pool = new Pool({ connectionString: login.toString() });
    const bookings = new Bookings(db.url, { paid: false, baseBits: 4 });
    const grants = new RelayGrants(pool, config, () => true, permits, {
      baseBits: 4,
    });
    const signalOrigin = "https://signal.operator.example";
    const introOrigin = "https://intro.operator.example";
    const issuer = publicRelay(
      signalOrigin,
      grants,
      false,
      ed25519Only,
      introOrigin,
    );
    const request = (origin: string, seat: string) =>
      issuer.fetch(
        new Request(origin + "/service/relay-grant", {
          method: "POST",
          headers: { authorization: "Bearer " + seat },
          body: "{}",
        }),
        freshSource(),
      );
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await bookings.initialize();
      await db.client.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}';
      CREATE SCHEMA p2party_relay AUTHORIZATION ${role};
      GRANT USAGE ON SCHEMA p2party_rendezvous TO ${role};
      GRANT EXECUTE ON FUNCTION p2party_rendezvous.active_primary_relay_seat(bytea) TO ${role}`);
      await grants.initialize();
      for (const table of ["seats", "bookings", "admission_key", "tickets"]) {
        await expect(
          pool.query(`SELECT 1 FROM p2party_rendezvous.${table}`),
        ).rejects.toMatchObject({ code: "42501" });
      }
      const booking = await reserveSponsored(
        bookings,
        randomBytes(32).toString("base64url"),
      );
      const seat = booking.participants!.guest;
      await bookings.activate(seat);
      expect((await request(signalOrigin, seat)).status).toBe(401);
      expect((await request("https://other.example", seat)).status).toBe(404);
      expect((await request(introOrigin, seat)).status).toBe(200);
      expect(
        (await request(introOrigin, randomBytes(32).toString("base64url")))
          .status,
      ).toBe(401);
      expect(
        issuer.accepts(
          new URL(
            introOrigin + "/service/relay-grant?next=https://other.example",
          ),
        ),
      ).toBe(false);
    } finally {
      await bookings.close();
      await pool.end();
      try {
        await db.client.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
      } finally {
        await db.drop();
      }
    }
  },
);

local(
  "the HTTPS grant path counts per source, whatever the key, and reads X-Real-IP only from a trusted proxy",
  async () => {
    const db = await freshDatabase([]);
    const pool = new Pool({ connectionString: db.url });
    const grants = new RelayGrants(pool, config, () => true, permits, {
      baseBits: 4,
    });
    const origin = "https://relay.example";
    const handler = publicRelay(origin, grants, false, ed25519Only);
    // The relay host trusts the signaling host's private address, whose
    // Caddy writes the client's address into X-Real-IP.
    const proxies = trustedProxyAddresses("10.9.0.2");
    const post = (remote: string, realIp: string, body: object) => {
      const request = new Request(origin + "/service/relay-grant", {
        method: "POST",
        headers: { "x-real-ip": realIp },
        body: JSON.stringify(body),
      });
      const address = admissionAddress(
        remote,
        request.headers.get("x-real-ip"),
        false,
        proxies,
      );
      return handler.fetch(request, admissionSources(address!));
    };
    /** A grant for a fresh key, as a stranger with a new key every time. */
    const grantFor = async (remote: string, realIp: string) => {
      const keys = generateKeyPairSync("ed25519");
      const account = Buffer.from(
        keys.publicKey.export({ format: "jwk" }).x!,
        "base64url",
      ).toString("hex");
      const puzzle = await post(remote, realIp, { account });
      if (puzzle.status !== 200) return (await puzzle.json()).code as string;
      const work = solve(await puzzle.json());
      const signature = sign(
        null,
        accountRelayProof(origin, account, work.challenge, work.nonce),
        keys.privateKey,
      ).toString("hex");
      const reply = await post(remote, realIp, {
        account,
        ...work,
        signature,
      });
      return reply.status === 200 ? "granted" : (await reply.json()).code;
    };
    try {
      await grants.initialize();
      const four = ["granted", "granted", "granted", "granted"];
      // Thirteen fresh keys from one address used to take 52 grants.
      const first = [];
      for (let i = 0; i < 5; i++)
        first.push(await grantFor("10.9.0.2", "203.0.113.7"));
      expect(first).toEqual([...four, "relay_busy"]);
      // Its /24 has eight in all.
      const neighbour = [];
      for (let i = 0; i < 5; i++)
        neighbour.push(await grantFor("10.9.0.2", "203.0.113.8"));
      expect(neighbour).toEqual([...four, "relay_busy"]);
      // Another network is not held back.
      expect(await grantFor("10.9.0.2", "198.51.100.7")).toBe("granted");
      // A connection that is not the trusted proxy counts as itself, so
      // naming a new address in X-Real-IP gains it nothing.
      const direct = [];
      for (let i = 0; i < 5; i++)
        direct.push(await grantFor("192.0.2.50", `198.18.${String(i)}.1`));
      expect(direct).toEqual([...four, "relay_busy"]);
      // No grant row holds an address or anything derived from one.
      const { rows } = await db.client.query<{ row: string }>(
        "SELECT row_to_json(g)::text AS row FROM p2party_relay.grants g",
      );
      expect(rows.length).toBe(13);
      for (const { row } of rows)
        for (const text of ["203.0.113", "198.51.100", "192.0.2", "10.9.0"])
          expect(row).not.toContain(text);
    } finally {
      await pool.end();
      await db.drop();
    }
  },
);
