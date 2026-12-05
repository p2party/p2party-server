import { expect, test } from "bun:test";
import { freshSource } from "./utils/grantSources";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { RelayGrants, relayConfig } from "../src/relay/grants";
import type { SplitRole } from "../src/rendezvous/bookings";
import { throwawayServerUrl } from "./db/throwawayPostgres";
import { splitOperator as operator } from "./utils/splitOperator";
import { Bookings } from "../src/rendezvous/bookings";
import { solve } from "./utils/sponsoredAdmission";

const key = () => randomBytes(32).toString("base64url");
const local = test.skipIf(!throwawayServerUrl);
local(
  "independent operators admit their own store, bind retries and release partial reservations",
  async () => {
    const primary = await operator("primary");
    let secondary: Awaited<ReturnType<typeof operator>> | undefined;
    try {
      secondary = await operator("secondary");
      const a = primary,
        b = secondary;
      expect(a.identity.operator.key).not.toBe(b.identity.operator.key);
      const checkout = key(),
        claim = key();
      const terms = (role: SplitRole) => ({
        price: 0,
        maxCharge: 0,
        claim,
        splitRole: role,
      });
      const reserve = (
        op: typeof a,
        bearer: string,
        role: SplitRole,
        work?: ReturnType<typeof solve>,
      ) =>
        op.call("/service/reserve", bearer, {
          ...terms(role),
          ...(work && { work }),
        });
      const challenge = async (
        op: typeof a,
        bearer: string,
        role: SplitRole,
      ) => {
        const r = await reserve(op, bearer, role);
        expect(r.status).toBe(428);
        return solve(await r.json());
      };
      const [proofA, proofB] = await Promise.all([
        challenge(a, checkout, "primary"),
        challenge(b, checkout, "secondary"),
      ]);
      expect(proofA.challenge).not.toBe(proofB.challenge);
      expect((await reserve(b, checkout, "secondary", proofA)).status).toBe(
        428,
      );
      expect((await reserve(a, checkout, "secondary", proofA)).status).toBe(
        428,
      );
      const [ra, rb] = await Promise.all([
        reserve(a, checkout, "primary", proofA),
        reserve(b, checkout, "secondary", proofB),
      ]);
      expect(ra.status).toBe(200);
      expect(rb.status).toBe(200);
      const seatsA = (await ra.json()).participants,
        seatsB = (await rb.json()).participants;
      expect(
        new Set([seatsA.host, seatsA.guest, seatsB.host, seatsB.guest]).size,
      ).toBe(4);
      expect(
        (await (await reserve(a, checkout, "primary", proofA)).json())
          .participants,
      ).toEqual(seatsA);
      expect((await reserve(a, checkout, "secondary", proofA)).status).toBe(
        409,
      );
      expect(
        await (await b.call("/service/pending", checkout, {})).json(),
      ).toEqual(seatsB);
      expect(
        await (await b.call("/service/group-pending", checkout, {})).json(),
      ).toEqual({ available: true });
      const replacement = new Bookings(b.db.url, { paid: false });
      try {
        await replacement.initialize();
        expect(await replacement.findSponsored(checkout)).toEqual(seatsB);
      } finally {
        await replacement.close();
      }
      const activate = async (op: typeof a, seats: typeof seatsA) => {
        const first = await (
          await op.call("/service/meet", seats.host, {})
        ).json();
        expect(first.waiting).toBe(true);
        const guest = await (
          await op.call("/service/meet", seats.guest, {})
        ).json();
        const host = await (
          await op.call("/service/meet", seats.host, {})
        ).json();
        expect(guest.tickets).toHaveLength(1);
        expect(host.tickets).toHaveLength(1);
        expect(guest.tickets).not.toEqual(host.tickets);
        expect(host.endsAt).toBe(guest.endsAt);
        return host.tickets[0] as string;
      };
      const [ticketA, ticketB] = await Promise.all([
        activate(a, seatsA),
        activate(b, seatsB),
      ]);
      expect(ticketA).not.toBe(ticketB);
      for (const [op, pass, foreign] of [
        [a, ticketA, ticketB],
        [b, ticketB, ticketA],
      ] as const) {
        const row = (
          await op.db.client.query(
            "SELECT start_window, profile_hash FROM p2party_store.chain WHERE origin=$1",
            [op.origins[0]],
          )
        ).rows[0];
        const path =
          "/p2party/prototype-v2/checkpoint/" +
          row.profile_hash +
          "/" +
          row.start_window;
        let checkpoint: Response | undefined;
        for (let i = 0; i < 60; i++) {
          checkpoint = await op.call(path, pass);
          if (checkpoint.ok) break;
          await checkpoint.body?.cancel();
          await Bun.sleep(50);
        }
        expect(checkpoint!.status).toBe(200);
        expect((await checkpoint!.arrayBuffer()).byteLength).toBeGreaterThan(
          64,
        );
        expect((await op.call(path, pass, undefined, 1)).status).toBe(403);
        expect((await op.call(path, foreign)).status).toBe(403);
        expect(
          (
            await op.db.client.query(
              "SELECT store FROM p2party_rendezvous.tickets ORDER BY store",
            )
          ).rows,
        ).toEqual([{ store: 0 }, { store: 0 }]);
      }
      // Grant authorization here uses the actual database. TURN packet relay is
      // exercised in the separate coturn test.
      for (const [op, seat, allowed] of [
        [a, seatsA.host, true],
        [b, seatsB.host, false],
      ] as const) {
        const pool = new Pool({ connectionString: op.db.url });
        try {
          const grants = new RelayGrants(
            pool,
            relayConfig({
              COTURN_URLS: "turn:relay.example:55678",
              COTURN_SECRET: randomBytes(32).toString("hex"),
            })!,
            () => true,
            { issue: async () => {}, retire: async () => {} },
            { baseBits: 4 },
          );
          await grants.initialize();
          if (allowed)
            expect(
              (
                await grants.challenge(
                  { kind: "seat", id: seat },
                  freshSource(),
                )
              ).difficulty,
            ).toBe(4);
          else
            await expect(
              grants.challenge({ kind: "seat", id: seat }, freshSource()),
            ).rejects.toMatchObject({ code: "invalid_seat" });
          await expect(
            grants.challenge(
              {
                kind: "seat",
                id: op === a ? seatsB.host : seatsA.host,
              },
              freshSource(),
            ),
          ).rejects.toMatchObject({ code: "invalid_seat" });
        } finally {
          await pool.end();
        }
      }
      const finish = (op: typeof a, id: string) =>
        op.call("/service/group-finish", id, { claim });
      expect((await finish(a, checkout)).status).toBe(200);
      const partial = key();
      const another = await reserve(
        a,
        partial,
        "primary",
        await challenge(a, partial, "primary"),
      );
      expect(another.status).toBe(200);
      const full = await reserve(b, partial, "secondary");
      expect(full.status).toBe(429);
      expect(Number(full.headers.get("retry-after"))).toBeGreaterThan(0);
      expect((await finish(a, partial)).status).toBe(200);
      expect((await finish(a, partial)).status).toBe(200);
      expect((await finish(b, partial)).status).toBe(200);
      expect((await reserve(a, partial, "primary")).status).toBe(409);
      expect(
        (
          await a.db.client.query(
            "SELECT count(*) FROM p2party_rendezvous.seats",
          )
        ).rows[0].count,
      ).toBe("0");
      expect(
        (
          await b.db.client.query(
            "SELECT count(*) FROM p2party_rendezvous.bookings",
          )
        ).rows[0].count,
      ).toBe("1");
      expect((await finish(b, checkout)).status).toBe(200);
      const abandoned = key();
      const incomplete = await reserve(
        a,
        abandoned,
        "primary",
        await challenge(a, abandoned, "primary"),
      );
      const pass = (await incomplete.json()).participants.host;
      await a.db.client.query(
        "UPDATE p2party_rendezvous.seats SET start_by=now()-interval '1 second'",
      );
      expect((await a.call("/service/meet", pass, {})).status).toBe(410);
      expect((await reserve(a, key(), "primary")).status).toBe(428);
      const sweeper = new Bookings(a.db.url, { paid: false });
      try {
        await sweeper.initialize();
        await sweeper.pruneSponsoredBookings();
        expect(
          (
            await a.db.client.query(
              "SELECT count(*) FROM p2party_rendezvous.bookings",
            )
          ).rows[0].count,
        ).toBe("3");
        await a.db.client.query(
          "UPDATE p2party_rendezvous.bookings SET booked_at=now()-interval '8 minutes'",
        );
        await sweeper.pruneSponsoredBookings();
        for (const table of ["bookings", "seats", "tickets"])
          expect(
            (
              await a.db.client.query(
                "SELECT count(*) FROM p2party_rendezvous." + table,
              )
            ).rows[0].count,
          ).toBe("0");
      } finally {
        await sweeper.close();
      }
    } finally {
      await secondary?.stop();
      await primary.stop();
    }
  },
  30000,
);
