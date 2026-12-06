import { fixtureGenesis } from "../tools/fixtures/ledgerGenesis.ts";
import { localPaidRole } from "../src/rendezvous/paidRole";
import {
  solve,
  sponsoredWork,
  reserveSponsored,
} from "./utils/sponsoredAdmission";
import { occupancyDifficulty, AdmissionWork } from "../src/admission/work";
import { expect, spyOn, test } from "bun:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  Bookings,
  pilot,
  rotationPause,
  seatsForUplink,
} from "../src/rendezvous/bookings";
import { gateway } from "../src/rendezvous/gateway";
import { freshDatabase, throwawayServerUrl } from "./db/throwawayPostgres";
import ledgerSchema from "../src/ledger/schema.sql" with { type: "text" };
import { LedgerStore } from "../src/ledger/store";
import { openNativeKey } from "../clients/evm/native/wallet.mjs";
import {
  receiveOwnerV2,
  signPaymentV2,
  testnet1Upgrade,
} from "../clients/evm/src/upgrade";
import {
  hex,
  receiveOwner,
  type Hex,
  type Unit,
  type LocalSigner,
} from "../clients/evm/src/wire";

const key = () => randomBytes(32).toString("base64url");
const raw = (value: string) => Buffer.from(value.slice(2), "hex");
test("the configured egress budget admits only complete pairs", () => {
  expect(seatsForUplink(undefined)).toBe(8);
  expect(seatsForUplink("36171776")).toBe(8);
  expect(seatsForUplink("36171775")).toBe(6);
  for (const budget of ["0", "9000000", "NaN", "1.5", "-1"])
    expect(() => seatsForUplink(budget)).toThrow();
});
test("admission work doubles per eighth starting at half occupancy", () => {
  expect(
    Array.from({ length: 8 }, (_, seats) => occupancyDifficulty(12, seats, 8)),
  ).toEqual([12, 12, 12, 12, 13, 14, 15, 16]);
});
test("a capacity retry receipt extends one exact puzzle and cannot be changed", () => {
  const work = new AdmissionWork("test secret", "test");
  const id = randomBytes(64),
    expiresAt = Date.now() + 180_000;
  const receipt = work.retryReceipt(id, expiresAt);
  expect(work.retryExpiry(id, receipt)).toBe(expiresAt);
  expect(work.retryExpiry(randomBytes(64), receipt)).toBe(0);
  expect(work.retryExpiry(id, String(expiresAt + 1) + receipt.slice(13))).toBe(
    0,
  );
  expect(work.retryExpiry(id, "0" + receipt.slice(1))).toBe(0);
});
test("rotation drains reservations across month and year boundaries", () => {
  for (const stamp of [
    "2026-02-14T23:57:00Z",
    "2026-02-15T00:00:03Z",
    "2026-12-31T23:59:50Z",
  ])
    expect(rotationPause(new Date(stamp))).toBe(true);
  for (const stamp of ["2026-02-14T23:54:00Z", "2027-01-01T00:00:10Z"])
    expect(rotationPause(new Date(stamp))).toBe(false);
});
const local = test.skipIf(!throwawayServerUrl);
local(
  "a finished sponsored booking disappears after the two opening windows and lease",
  async () => {
    const db = await freshDatabase([]);
    const bookings = new Bookings(db.url, { baseBits: 4, paid: false });
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await bookings.initialize();
      const checkout = key(),
        claim = key();
      await reserveSponsored(bookings, checkout, claim);
      await bookings.finishGroupOpening(checkout, claim);
      const count = async () =>
        (
          await db.client.query(
            "SELECT count(*)::int AS count FROM p2party_rendezvous.bookings",
          )
        ).rows[0].count;
      await bookings.pruneSponsoredBookings();
      expect(await count()).toBe(1);
      await db.client.query(
        "UPDATE p2party_rendezvous.bookings SET booked_at=now()-($1::int + 1)*interval '1 second'",
        [2 * pilot.startWithinSeconds + pilot.seconds],
      );
      await bookings.pruneSponsoredBookings();
      expect(await count()).toBe(0);
      const live = await reserveSponsored(bookings, key());
      await db.client.query(
        "UPDATE p2party_rendezvous.bookings SET booked_at=now()-interval '1 hour'",
      );
      await bookings.pruneSponsoredBookings();
      expect(await count()).toBe(1);
      expect(await bookings.activate(live.participants!.host)).toHaveProperty(
        "tickets",
      );
      await db.client.query(
        "UPDATE p2party_rendezvous.seats SET start_by=now()-interval '1 minute', ends_at=now()-interval '1 second'",
      );
      await bookings.pruneSponsoredBookings();
      expect(await count()).toBe(0);
      expect(
        (
          await db.client.query(
            "SELECT count(*)::int AS count FROM p2party_rendezvous.tickets",
          )
        ).rows[0].count,
      ).toBe(0);
    } finally {
      await bookings.close();
      await db.drop();
    }
  },
);
local(
  "the paid login initializes the shared schema for both workers",
  async () => {
    const db = await freshDatabase([]);
    const free = "intro_" + randomBytes(6).toString("hex");
    const paid = free + "_paid";
    const password = randomBytes(16).toString("hex");
    const login = (name: string) => {
      const url = new URL(db.url);
      url.username = name;
      url.password = password;
      return url.toString();
    };
    const freeBookings = new Bookings(login(free), {
      baseBits: 4,
      paid: false,
    });
    const paidBookings = new Bookings(login(paid), {
      baseBits: 4,
      schemaOwner: free,
    });
    try {
      await db.client.query(`CREATE ROLE ${free} LOGIN PASSWORD '${password}';
      CREATE ROLE ${paid} LOGIN PASSWORD '${password}' IN ROLE ${free};
      CREATE SCHEMA p2party_rendezvous AUTHORIZATION ${free}`);
      await paidBookings.initialize();
      await freeBookings.initialize();
      expect(
        (
          await db.client.query(
            "SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname='p2party_rendezvous'",
          )
        ).rows,
      ).toEqual([{ tableowner: free }]);
      expect(
        (await paidBookings.pool.query("SELECT current_user")).rows,
      ).toEqual([{ current_user: paid }]);
      const intent = key();
      await reserveSponsored(freeBookings, intent);
      expect(await paidBookings.findSponsored(intent)).toEqual(
        await freeBookings.findSponsored(intent),
      );
    } finally {
      await Promise.all([freeBookings.close(), paidBookings.close()]);
      try {
        await db.client.query(
          `DROP OWNED BY ${paid}, ${free} CASCADE; DROP ROLE ${paid}, ${free}`,
        );
      } finally {
        await db.drop();
      }
    }
  },
);
local(
  "two gateways without the ledger enforce the same seats, store budgets, expiry and signed sponsored admission",
  async () => {
    const db = await freshDatabase([]),
      first = new Bookings(db.url, { baseBits: 4 }),
      second = new Bookings(db.url, { baseBits: 4 });
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await Promise.all([first.initialize(), second.initialize()]);
      const checkout = key();
      expect(await first.findSponsored(checkout)).toEqual({ waiting: true });
      await expect(first.reserve(checkout, 1, 0)).rejects.toMatchObject({
        status: 400,
      });
      const hostWake = second.findSponsored(
        checkout,
        AbortSignal.timeout(6000),
        true,
      );
      const proof = await sponsoredWork(first, checkout);
      const record = await Promise.all([
        first.reserve(checkout, 0, 0, undefined, proof),
        second.reserve(checkout, 0, 0, undefined, proof),
      ]);
      expect(record[0]).toEqual(record[1]);
      const seats = record[0].participants!;
      const proxy = gateway(first, pilot.stores, [
        "http://127.0.0.1:59991",
        "http://127.0.0.1:59992",
      ]);
      const seatRequest = (path: string, seat: string) =>
        new Request(pilot.stores[0] + "/service/" + path, {
          method: "POST",
          headers: { authorization: "Bearer " + seat },
        });
      expect(await hostWake).toEqual(seats);
      expect(seats.host).not.toBe(seats.guest);
      expect(await second.findSponsored(checkout)).toEqual(seats);
      expect(await second.findSponsored(key())).toEqual({ waiting: true });
      await expect(first.reserve(checkout, 1, 1)).rejects.toMatchObject({
        status: 409,
      });
      await expect(first.reserve(key(), 0, 0)).rejects.toMatchObject({
        status: 428,
        code: "puzzle_required",
      });
      const pending = await first.activate(seats.host, true);
      expect(pending).toMatchObject({ waiting: true });
      const waiting = await (
        await proxy(seatRequest("meet", seats.host))
      ).json();
      expect(waiting).toMatchObject(pending);
      expect(waiting).not.toHaveProperty("remainingMs");
      expect(await second.activate(seats.host, true)).toEqual(pending);
      const unsent = await db.client.query(
        "SELECT used, ends_at FROM p2party_rendezvous.bookings JOIN p2party_rendezvous.seats ON booking=p2party_rendezvous.bookings.id",
      );
      expect(unsent.rows).toEqual([
        { used: false, ends_at: null },
        { used: false, ends_at: null },
      ]);
      // Closing the first tab leaves a stale heartbeat. Arriving alone must
      // still preserve the reservation until a second live tab checks in.
      await db.client.query(
        "UPDATE p2party_rendezvous.seats SET ready_at=now()-interval '30 seconds' WHERE ready_at IS NOT NULL",
      );
      expect(await second.activate(seats.guest, true)).toMatchObject({
        waiting: true,
      });
      const pendingGuest = second.meet(
        seats.guest,
        new AbortController().signal,
        true,
      );
      await Bun.sleep(75);
      const [hostAccess, guestAccess] = await Promise.all([
        first.activate(seats.host, true),
        second.activate(seats.guest, true),
      ]);
      expect(hostAccess).toHaveProperty("endsAt");
      const reunited = await first.activate(seats.guest, true);
      if (!("endsAt" in hostAccess) || !("endsAt" in reunited))
        throw Error("Pair failed to activate");
      expect(reunited.endsAt).toBe(hostAccess.endsAt);
      for (const path of ["meet", "activate"]) {
        const before = Date.now();
        const response = await proxy(seatRequest(path, seats.host));
        const after = Date.now();
        const active = await response.json();
        expect(response.status).toBe(200);
        expect(active).toMatchObject(hostAccess);
        expect(active.remainingMs).toBeGreaterThanOrEqual(
          hostAccess.endsAt - after,
        );
        expect(active.remainingMs).toBeLessThanOrEqual(
          hostAccess.endsAt - before,
        );
      }
      expect(
        await Promise.race([
          pendingGuest,
          Bun.sleep(1200).then(() => "timed out"),
        ]),
      ).toEqual(reunited);
      expect(reunited.tickets).not.toEqual(hostAccess.tickets);
      if ("endsAt" in guestAccess) expect(guestAccess).toEqual(reunited);
      const duplicates = await Promise.all([
        first.activate(seats.host),
        second.activate(seats.host),
      ]);
      expect(duplicates[0]).toEqual(duplicates[1]);
      const guest = await second.activate(seats.guest);
      expect(new Set([...guest.tickets, ...duplicates[0].tickets]).size).toBe(
        4,
      );
      const token = guest.tickets[0];
      await expect(first.allot(token, 1, 1, 1)).rejects.toMatchObject({
        status: 403,
      });
      const debit = () => second.allot(token, 0, 1024 * 1024, 1);
      const attempts = await Promise.allSettled(
        Array.from({ length: 34 }, debit),
      );
      expect(attempts.filter((x) => x.status === "fulfilled")).toHaveLength(32);
      const timeHeader = "x-p2party-server-time-ms";
      const upstream = spyOn(globalThis, "fetch");
      try {
        for (const origin of pilot.stores) {
          const descriptor = new Request(
            origin + "/.well-known/p2party-store/prototype-v2",
          );
          upstream.mockResolvedValueOnce(
            new Response("descriptor", { headers: { [timeHeader]: "0" } }),
          );
          const before = Date.now();
          const response = await proxy(descriptor);
          const time = Number(response.headers.get(timeHeader));
          expect(response.status).toBe(200);
          expect(time).toBeGreaterThanOrEqual(before);
          expect(time).toBeLessThanOrEqual(Date.now());
          expect(
            response.headers.get("access-control-expose-headers")?.split(", "),
          ).toContain(timeHeader);
          expect(await response.text()).toBe("descriptor");
          upstream.mockResolvedValueOnce(
            new Response(null, { status: 503, headers: { [timeHeader]: "0" } }),
          );
          expect((await proxy(descriptor)).headers.has(timeHeader)).toBe(false);
        }
      } finally {
        upstream.mockRestore();
      }
      expect(
        (
          await proxy(
            new Request(pilot.stores[0] + "/p2party/prototype-v2/head"),
          )
        ).status,
      ).toBe(401);
      expect(
        (
          await proxy(
            new Request(pilot.stores[1] + "/service/reserve", {
              method: "POST",
            }),
          )
        ).status,
      ).toBe(404);
      await db.client.query(
        "UPDATE p2party_rendezvous.seats SET ends_at=now()-interval '1 hour'",
      );
      expect(await second.findSponsored(checkout)).toEqual({ waiting: true });
      await expect(second.activate(seats.host)).rejects.toMatchObject({
        status: 410,
      });
      await expect(second.reserve(checkout, 0, 0)).rejects.toMatchObject({
        status: 410,
      });
      await expect(
        second.allot(guest.tickets[1], 1, 1, 1),
      ).rejects.toMatchObject({ status: 403 });
    } finally {
      await first.close();
      await second.close();
      await db.drop();
    }
  },
);

local("only paid checkouts require the pinned testnet ledger", async () => {
  const db = await freshDatabase([]);
  const bookings = new Bookings(db.url, { baseBits: 4 });
  const receiver = {
    suite: 1,
    commitment: "0x" + randomBytes(64).toString("hex"),
  };
  const checkout = key();
  try {
    await db.client.query("CREATE SCHEMA p2party_rendezvous");
    await bookings.initialize([receiver]);
    const paid = () => bookings.reserve(checkout, pilot.price, pilot.price);
    await expect(paid()).rejects.toMatchObject({ status: 503 });
    await db.client.query(ledgerSchema);
    await db.client.query(
      "INSERT INTO p2party_ledger.chain VALUES(true,$1,$2,0)",
      [raw(pilot.chainId), randomBytes(32)],
    );
    await expect(paid()).rejects.toMatchObject({ status: 503 });
    expect(
      (await db.client.query("SELECT id FROM p2party_rendezvous.bookings"))
        .rows,
    ).toEqual([]);
    expect(
      (await reserveSponsored(bookings, key())).participants,
    ).toBeDefined();
    await db.client.query("UPDATE p2party_ledger.chain SET genesis_hash=$1", [
      raw(pilot.ledgerGenesis),
    ]);
    const freeOnly = new Bookings(db.url, { paid: false, baseBits: 4 });
    try {
      await freeOnly.initialize();
      await expect(
        freeOnly.reserve(key(), pilot.price, pilot.price),
      ).rejects.toMatchObject({ status: 503 });
      expect(
        (await reserveSponsored(freeOnly, key())).participants,
      ).toBeDefined();
      const origins = ["https://first.test", "https://second.test"];
      const endpoint = gateway(freeOnly, origins, [
        "http://127.0.0.1:59991",
        "http://127.0.0.1:59992",
      ]);
      expect(
        (
          await (
            await endpoint(new Request(origins[0] + "/service/terms"))
          ).json()
        ).paidEnabled,
      ).toBe(false);
      const localStores = ["http://127.0.0.1:59991", "http://127.0.0.1:59992"];
      const ledgerGateway = gateway(bookings, origins, localStores);
      const ledgerProcess = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) => ledgerGateway(request),
      });
      try {
        const routed = gateway(
          freeOnly,
          origins,
          localStores,
          null,
          localPaidRole(ledgerProcess.port!, origins[0]),
        );
        const terms = () => routed(new Request(origins[0] + "/service/terms"));
        const reserve = (price: number, bearer: string) =>
          routed(
            new Request(origins[0] + "/service/reserve", {
              method: "POST",
              headers: {
                authorization: "Bearer " + bearer,
                "content-type": "application/json",
              },
              body: JSON.stringify({ price, maxCharge: price }),
            }),
          );
        expect((await (await terms()).json()).paidEnabled).toBe(true);
        expect(await (await reserve(1, checkout)).json()).toEqual(await paid());
        expect((await reserve(0, key())).status).toBe(428);
        await ledgerProcess.stop(true);
        expect((await (await terms()).json()).paidEnabled).toBe(false);
        expect((await reserve(1, checkout)).status).toBe(503);
        expect((await reserve(0, key())).status).toBe(428);
      } finally {
        await ledgerProcess.stop(true);
      }
    } finally {
      await freeOnly.close();
    }
    const quote = await paid();
    expect(quote).toMatchObject({
      price: pilot.price,
      paymentRequest: { recipient: receiver },
    });
    await db.client.query(
      "UPDATE p2party_rendezvous.bookings SET booked_at=now()-interval '2 hours' WHERE price>0",
    );
    await bookings.pruneSponsoredBookings();
    expect(await paid()).toEqual(quote);
    await expect(
      bookings.reserve(key(), pilot.price, pilot.price),
    ).rejects.toMatchObject({ status: 503 });
    await db.client.query("UPDATE p2party_ledger.chain SET chain_id=$1", [
      randomBytes(32),
    ]);
    await expect(paid()).rejects.toMatchObject({ status: 503 });
    await db.client.query("UPDATE p2party_ledger.chain SET chain_id=$1", [
      raw(pilot.chainId),
    ]);
    expect(await paid()).toEqual(quote);
  } finally {
    await bookings.close();
    await db.drop();
  }
});

const verifier = process.env.P2PARTY_TEST_LEDGER_VERIFIER,
  worker = process.env.P2PARTY_TEST_V2_WORKER,
  sha = process.env.P2PARTY_TEST_V2_SHA512;
test.skipIf(!throwawayServerUrl || !verifier || !worker || !sha)(
  "a native-verified one-unit payment releases one recoverable two-person reservation",
  async () => {
    const db = await freshDatabase([]),
      chainId = hex(randomBytes(32)),
      payer = openNativeKey(1, randomBytes(32)),
      recipient = openNativeKey(1, randomBytes(32));
    const signer: LocalSigner = { ...payer, suite: 1 },
      nonce = randomBytes(32);
    const source: Unit = {
      ...receiveOwner(signer, nonce),
      id: hex(randomBytes(64)),
      weight: "0x1",
      createdHeight: "0x0",
      spentHeight: null,
    };
    const dest = receiveOwnerV2(
      chainId,
      { ...recipient, suite: 1 },
      randomBytes(32),
    );
    const base = {
      chainId,
      rpcChainId: 20261130,
      spendMask: 3,
      receiveMask: 3,
      units: [source],
    };
    const publishedGenesis = fixtureGenesis(base),
      genesisHash = publishedGenesis.id,
      network = {
        ...testnet1Upgrade,
        chainId,
        genesisHash: ("0x" + genesisHash) as Hex,
        activationHeight: "0x1" as Hex,
        directSpendHeight: "0x1" as Hex,
      };
    const ledger = new LedgerStore(
      {
        ...base,
        publishedGenesis,
        genesisHash,
        verifier: verifier!,
        corsOrigins: [],
        upgrade: { ...network, executable: worker!, sha512: sha! },
      },
      db.url,
    );
    const bookings = new Bookings(
      db.url,
      {},
      {
        chainId,
        ledgerGenesis: network.genesisHash,
        genesisFileSha256: pilot.genesisFileSha256,
      },
    );
    try {
      await ledger.initialize();
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await bookings.initialize([dest]);
      const checkout = key();
      const quote = await bookings.reserve(checkout, 1, 1);
      expect(quote).toMatchObject({
        price: 1,
        paymentRequest: {
          recipient: dest,
          chainId,
          genesis: pilot.genesisFileSha256,
          weight: "0x1",
        },
      });
      expect(quote.participants).toBeUndefined();
      expect(await bookings.reserve(checkout, 1, 1)).toEqual(quote);
      await expect(bookings.reserve(key(), 1, 1)).rejects.toMatchObject({
        status: 503,
      });
      const wire = await signPaymentV2(
        network,
        source,
        dest,
        1n,
        10n,
        signer,
        nonce,
      );
      const receipt = await ledger.submit(raw(wire));
      expect(await ledger.submit(raw(wire))).toBe(receipt);
      const redeemed = await bookings.reserve(checkout, 1, 1);
      expect(redeemed.participants).toBeDefined();
      await db.client.query(
        "UPDATE p2party_rendezvous.seats SET start_by=now()-interval '1 hour'",
      );
      expect(await bookings.reserve(checkout, 1, 1)).toEqual(redeemed);
      await bookings.activate(redeemed.participants!.guest);
      await db.client.query(
        "UPDATE p2party_rendezvous.seats SET start_by=now()-interval '1 hour', ends_at=now()-interval '1 hour'",
      );
      await expect(bookings.reserve(checkout, 1, 1)).rejects.toMatchObject({
        status: 410,
      });
      expect(
        (
          await db.client.query(
            "SELECT count(*)::int AS count FROM p2party_rendezvous.bookings WHERE admitted_at IS NOT NULL",
          )
        ).rows[0].count,
      ).toBe(1);
    } finally {
      payer.lock();
      recipient.lock();
      await bookings.close();
      await ledger.close();
      await db.drop();
    }
  },
  30000,
);

local(
  "two gateways claim each group opening once, reuse it only for the same guest, and protect completion",
  async () => {
    const db = await freshDatabase([]),
      first = new Bookings(db.url, { baseBits: 4 }),
      second = new Bookings(db.url, { baseBits: 4 });
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await Promise.all([first.initialize(), second.initialize()]);
      const slot = key(),
        claims = [key(), key()],
        signal = new AbortController().signal;
      expect(await first.findGroupOpening(slot, signal, false)).toMatchObject({
        waiting: true,
      });
      const competing = await Promise.allSettled([
        reserveSponsored(first, slot, claims[0]),
        reserveSponsored(second, slot, claims[1]),
      ]);
      expect(
        competing.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      const winner = competing.findIndex(
        (result) => result.status === "fulfilled",
      );
      expect(competing[1 - winner]).toMatchObject({
        status: "rejected",
        reason: { status: 409 },
      });
      expect(await second.reserve(slot, 0, 0, claims[winner])).toMatchObject({
        price: 0,
        participants: { guest: expect.any(String) },
      });
      await expect(second.reserve(slot, 0, 0)).rejects.toMatchObject({
        status: 409,
      });
      await second.finishGroupOpening(slot, claims[1 - winner]);
      expect(await first.findGroupOpening(slot, signal, false)).toEqual({
        available: true,
      });
      await first.finishGroupOpening(slot, claims[winner]);
      expect(
        (
          await db.client.query(
            "SELECT COUNT(*)::int AS seats FROM p2party_rendezvous.seats",
          )
        ).rows[0].seats,
      ).toBe(0);
      expect(await second.findGroupOpening(slot, signal, false)).toEqual({
        available: false,
      });
      await expect(
        first.reserve(slot, 0, 0, claims[winner]),
      ).rejects.toMatchObject({ status: 409 });
      expect(await reserveSponsored(first, key(), key())).toMatchObject({
        price: 0,
      });
    } finally {
      await first.close();
      await second.close();
      await db.drop();
    }
  },
);

local(
  "sponsored HTTP checkouts retain paid work at capacity and have no daily ration",
  async () => {
    const db = await freshDatabase([]);
    const options = { capacity: 2, baseBits: 4 };
    const first = new Bookings(db.url, options);
    const second = new Bookings(db.url, options);
    const origins = ["https://first.test", "https://second.test"];
    const handlers = [first, second].map((bookings) =>
      gateway(bookings, origins, [
        "http://127.0.0.1:59991",
        "http://127.0.0.1:59992",
      ]),
    );
    const call = (checkout: string, terms: object, replica = 0) =>
      handlers[replica](
        new Request(origins[0] + "/service/reserve", {
          method: "POST",
          headers: { authorization: "Bearer " + checkout },
          body: JSON.stringify({ price: 0, maxCharge: 0, ...terms }),
        }),
      );
    const counts = async () =>
      (
        await db.client.query(
          "SELECT (SELECT count(*)::int FROM p2party_rendezvous.bookings) AS bookings, (SELECT count(*)::int FROM p2party_rendezvous.seats) AS seats, (SELECT count(*)::int FROM p2party_rendezvous.tickets) AS tickets",
        )
      ).rows[0];
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await Promise.all([first.initialize(), second.initialize()]);
      const next = key(),
        claim = key();
      const challenge = await call(next, { claim });
      expect(challenge.status).toBe(428);
      const puzzle = await challenge.json();
      expect(puzzle).toMatchObject({
        code: "puzzle_required",
        difficulty: 4,
      });
      expect(typeof puzzle.expiresAt).toBe("number");
      const work = solve(puzzle);
      expect((await call(key(), { claim, work })).status).toBe(428);
      expect((await call(next, { claim: key(), work })).status).toBe(428);
      expect((await call(next, { claim, maxCharge: 1, work })).status).toBe(
        428,
      );
      expect(await counts()).toEqual({ bookings: 0, seats: 0, tickets: 0 });
      const occupying = key(),
        occupyingClaim = key();
      await reserveSponsored(first, occupying, occupyingClaim);
      const refused = await call(next, { claim, work }, 1);
      expect(refused.status).toBe(429);
      expect(refused.headers.get("retry-after")).toBe("5");
      const { code, retry } = await refused.json();
      expect(code).toBe("capacity");
      expect(typeof retry).toBe("string");
      expect(Number(retry.split(".")[0])).toBeGreaterThan(puzzle.expiresAt);
      const waiting = await call(key(), {});
      expect(waiting.status).toBe(429);
      expect(waiting.headers.get("retry-after")).toBe("5");
      expect(await counts()).toEqual({ bookings: 1, seats: 2, tickets: 4 });
      await first.finishGroupOpening(occupying, occupyingClaim);
      const accepted = await call(next, { claim, work: { ...work, retry } }, 1);
      expect(accepted.status).toBe(200);
      expect(await (await call(next, { claim })).json()).toEqual(
        await accepted.json(),
      );
      await second.finishGroupOpening(next, claim);
      for (let i = 0; i < 16; i++) {
        const checkout = key(),
          guest = key();
        await reserveSponsored(first, checkout, guest);
        await second.finishGroupOpening(checkout, guest);
      }
      expect(
        (await reserveSponsored(second, key())).participants,
      ).toBeDefined();
      expect(await counts()).toEqual({ bookings: 19, seats: 2, tickets: 4 });
    } finally {
      await first.close();
      await second.close();
      await db.drop();
    }
  },
  15000,
);

local(
  "v1 seats and tickets stop working and unpaid v1 obligations prevent a paid cutover",
  async () => {
    const db = await freshDatabase([]),
      initial = new Bookings(db.url, { baseBits: 4 }),
      reopened = new Bookings(db.url, { baseBits: 4 });
    // Fixed credentials and database values created by the original v1 derivation.
    const checkout = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
      seat = "G-kM_O78gsGK20zdDa4pxLb5Py-NZmbtuVRoAYfIv3A",
      ticket = "jaXLgYWAs2DT0EIvc3RZ5fxSbMjkrtmmnvR5EwlqBsY";
    const oldBookingId = Buffer.from(
        "630dcd2966c4336691125448bbb25b4ff412a49c732db2c8abc1b8581bd710dd",
        "hex",
      ),
      oldSeatId = Buffer.from(
        "990cf2b2f77e3cc8c96be5f90297179bde0b31c54bb1e49923d72754bbe7e2c0",
        "hex",
      ),
      oldTicketId = Buffer.from(
        "c897c92465ed6ea523089f962a964de5ec5cc2b95bdeb8dbfa6b091e1f8b728d",
        "hex",
      );
    try {
      await db.client.query("CREATE SCHEMA p2party_rendezvous");
      await initial.initialize();
      // Reproduce the original constraints before restarting with a live guest claim.
      for (const [table, column] of [
        ["bookings", "id"],
        ["bookings", "group_claim"],
        ["seats", "id"],
        ["tickets", "id"],
      ]) {
        const name = table + "_" + column + "_check";
        await db.client.query(
          `ALTER TABLE p2party_rendezvous.${table} DROP CONSTRAINT ${name}_versions, ADD CONSTRAINT ${name} CHECK(octet_length(${column})=32)`,
        );
      }
      await db.client.query(
        "INSERT INTO p2party_rendezvous.bookings(id,price,admitted_at) VALUES($1,0,now())",
        [oldBookingId],
      );
      await db.client.query(
        "INSERT INTO p2party_rendezvous.seats(id,booking,start_by) VALUES($1,$2,now()+interval '3 minutes')",
        [oldSeatId, oldBookingId],
      );
      await db.client.query(
        "INSERT INTO p2party_rendezvous.tickets(id,seat,store,remaining,requests) VALUES($1,$2,1,2048,12)",
        [oldTicketId, oldSeatId],
      );
      await reopened.initialize();
      expect(await reopened.findSponsored(checkout)).toEqual({ waiting: true });
      await expect(reopened.activate(seat)).rejects.toMatchObject({
        status: 410,
      });
      await expect(reopened.allot(ticket, 1, 1, 1)).rejects.toMatchObject({
        status: 403,
      });
      const modern = key(),
        seats = (await reserveSponsored(reopened, modern)).participants!;
      const modernHost = createHmac("sha512", Buffer.from(modern, "base64url"))
        .update("p2party/rendezvous/access/v2/host")
        .digest()
        .subarray(0, 32)
        .toString("base64url");
      expect(seats.host).toBe(modernHost);
      const stored = (
        await db.client.query(
          "SELECT id FROM p2party_rendezvous.bookings WHERE octet_length(id)=64",
        )
      ).rows.map((row) => row.id);
      expect(stored).toEqual([
        createHash("sha512").update(Buffer.from(modern, "base64url")).digest(),
      ]);
      const recipient = randomBytes(64);
      await db.client.query(
        "INSERT INTO p2party_rendezvous.receivers(commitment,suite) VALUES($1,1)",
        [recipient],
      );
      await db.client.query(
        "INSERT INTO p2party_rendezvous.bookings(id,price,recipient) VALUES($1,1,$2)",
        [randomBytes(32), recipient],
      );
      const paid = new Bookings(db.url);
      try {
        await expect(paid.initialize()).rejects.toThrow(
          "Settle outstanding v1 paid checkouts",
        );
        expect(
          (
            await db.client.query(
              "SELECT recipient FROM p2party_rendezvous.bookings WHERE price=1",
            )
          ).rows,
        ).toEqual([{ recipient }]);
      } finally {
        await paid.close();
      }
    } finally {
      await initial.close();
      await reopened.close();
      await db.drop();
    }
  },
);
