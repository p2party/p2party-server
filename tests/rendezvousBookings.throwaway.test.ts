import { expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Bookings, pilot, rotationPause } from "../src/rendezvous/bookings";
import { gateway } from "../src/rendezvous/gateway";
import { freshDatabase, throwawayServerUrl } from "./db/throwawayPostgres";
import ledgerSchema from "../src/ledger/schema.sql" with { type: "text" };
import { LedgerStore } from "../src/ledger/store";
import { genesisFingerprint } from "../src/ledger/config";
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
  "two gateways without Hazel enforce the same seats, store budgets, expiry and sponsored quota",
  async () => {
    const db = await freshDatabase([]),
      first = new Bookings(db.url, 1, 2),
      second = new Bookings(db.url, 1, 2);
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
      const record = await Promise.all([
        first.reserve(checkout, 0, 0),
        second.reserve(checkout, 0, 0),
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
        status: 429,
        code: "daily_allowance",
        retryAfterSeconds: expect.any(Number),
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
            origin + "/.well-known/p2party-store/prototype-v1",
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
      const exhausted = await proxy(
        new Request(pilot.stores[0] + "/service/reserve", {
          method: "POST",
          headers: { authorization: "Bearer " + key() },
          body: JSON.stringify({ price: 0, maxCharge: 0 }),
        }),
      );
      expect(exhausted.status).toBe(429);
      expect(await exhausted.json()).toMatchObject({ code: "daily_allowance" });
      const now = new Date();
      const midnight = new Date(now).setUTCHours(24, 0, 0, 0);
      const wait = Number(exhausted.headers.get("retry-after")) * 1000;
      expect(Math.abs(now.getTime() + wait - midnight)).toBeLessThan(2000);
      expect(
        (
          await proxy(
            new Request(pilot.stores[0] + "/p2party/prototype-v1/head"),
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

local("only paid checkouts require the pinned Hazel ledger", async () => {
  const db = await freshDatabase([]);
  const bookings = new Bookings(db.url);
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
    expect((await bookings.reserve(key(), 0, 0)).participants).toBeDefined();
    await db.client.query("UPDATE p2party_ledger.chain SET genesis_hash=$1", [
      raw(pilot.ledgerGenesis),
    ]);
    const quote = await paid();
    expect(quote).toMatchObject({
      price: pilot.price,
      paymentRequest: { recipient: receiver },
    });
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
  sha = process.env.P2PARTY_TEST_V2_SHA256;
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
    const genesisHash = genesisFingerprint(base),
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
        genesisHash,
        verifier: verifier!,
        corsOrigins: [],
        upgrade: { ...network, executable: worker!, sha256: sha! },
      },
      db.url,
    );
    const bookings = new Bookings(db.url, 0, 1, {
      chainId,
      ledgerGenesis: network.genesisHash,
      genesisFileSha256: pilot.genesisFileSha256,
    });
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
            "SELECT sum(admitted)::int AS count FROM p2party_rendezvous.days",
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
      first = new Bookings(db.url, 8, 8),
      second = new Bookings(db.url, 8, 8);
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
        first.reserve(slot, 0, 0, claims[0]),
        second.reserve(slot, 0, 0, claims[1]),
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
      expect(await first.reserve(key(), 0, 0, key())).toMatchObject({
        price: 0,
      });
    } finally {
      await first.close();
      await second.close();
      await db.drop();
    }
  },
);
