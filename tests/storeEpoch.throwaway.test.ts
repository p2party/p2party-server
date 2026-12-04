import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fixture from "./fixtures/store-epoch-v1.json";
import { freshDatabase, throwawayServerUrl } from "./db/throwawayPostgres";
import { StoreSession } from "../src/rendezvous/store/session";
import {
  fingerprint,
  openCore,
  storeProfile,
} from "../src/rendezvous/store/identity";
import { decodeCapturedDescriptor } from "../vendor/p2party-store/store.mjs";

test.skipIf(!throwawayServerUrl)(
  "the v1 signer moves to a distinct epoch once, retains exact public proofs and expires private windows",
  async () => {
    const db = await freshDatabase([]);
    const id = {
      origin: fixture.origin,
      generation: fixture.generation,
      seed: Uint8Array.from({ length: 32 }, (_, i) => i),
    };
    const profile = await storeProfile();
    const clock0 = BigInt(fixture.clock0),
      start = BigInt(fixture.checkpoints[0]!.window);
    let clock = clock0 + 3000n;
    const now = () => clock;
    const request = (path: string) => new Request(id.origin + path);
    let session = (await StoreSession.acquire(db.url, id.origin))!;
    try {
      const chain = (
        await db.client.query(
          "INSERT INTO p2party_store.chain(origin,generation,seed_fingerprint,start_window,profile_hash,descriptor_hash) VALUES($1,$2,$3,$4,$5,$6) RETURNING id",
          [
            id.origin,
            id.generation,
            fingerprint(id.seed),
            start,
            fixture.profileHash,
            Buffer.from(fixture.descriptorHash, "hex"),
          ],
        )
      ).rows[0].id;
      for (const p of fixture.checkpoints)
        await db.client.query(
          "INSERT INTO p2party_store.window(chain,win,finalized,state) VALUES($1,$2,true,$3)",
          [
            chain,
            p.window,
            Buffer.from(
              JSON.stringify({
                version: 1,
                window: p.window,
                allocations: [],
                slots: [],
                finalized: { checkpoint: p.bytes, chunks: [] },
              }),
            ),
          ],
        );
      // No HTTP cache rows. The last finalized PostgreSQL transaction is authoritative.
      await expect(
        openCore(session, profile, { ...id, seed: new Uint8Array(32) }, now),
      ).rejects.toThrow("identity");
      await db.client.query("UPDATE p2party_store.chain SET profile_hash=$1", [
        profile.profileHash,
      ]);
      await expect(openCore(session, profile, id, now)).rejects.toThrow(
        "historical chain",
      );
      expect(
        (
          await db.client.query(
            "SELECT count(*) FROM p2party_store.epoch_checkpoint",
          )
        ).rows[0].count,
      ).toBe("0");
      await db.client.query("UPDATE p2party_store.chain SET profile_hash=$1", [
        fixture.profileHash,
      ]);
      const core = await openCore(session, profile, id, now);
      const get = async (
        core: Awaited<ReturnType<typeof openCore>>,
        path: string,
      ) => {
        const r = await core.fetch(request(path));
        expect(r.status).toBe(200);
        return Buffer.from(await r.arrayBuffer());
      };
      const prefix = "/p2party/prototype-v2/",
        previous = await get(core, prefix + "previous-epoch-checkpoint"),
        transition = await get(core, prefix + "epoch-transition");
      expect(previous).toEqual(
        Buffer.from(fixture.checkpoints.at(-1)!.bytes, "hex"),
      );
      expect(createHash("sha512").update(previous).digest("hex")).toBe(
        fixture.lastSignedCheckpointSHA512,
      );
      expect(transition.length).toBe(233);
      expect(await core.verifyTransition(transition, previous)).toBe(true);
      expect(
        await core.verifyTransition(
          transition,
          Buffer.from(fixture.checkpoints[0]!.bytes, "hex"),
        ),
      ).toBe(false);
      const oldKey = decodeCapturedDescriptor(
        Buffer.from(fixture.oldPublicDescriptor, "hex"),
      ).descriptor.storeIdentityEd25519Key;
      expect(core.publicKey).toEqual(Buffer.from(oldKey));
      expect(core.descriptorHash.toString("hex")).not.toBe(
        fixture.descriptorHash,
      );
      expect(
        (
          await db.client.query(
            "SELECT count(*) FROM p2party_store.epoch_checkpoint",
          )
        ).rows[0].count,
      ).toBe(String(fixture.checkpoints.length));
      expect(
        (await db.client.query("SELECT count(*) FROM p2party_store.window"))
          .rows[0].count,
      ).toBe(String(fixture.checkpoints.length));
      // The old rows expire even if the new epoch has not yet finalized any window.
      clock += BigInt(core.retentionWindows + 10) * 500n;
      await core.sweep();
      expect(
        (await db.client.query("SELECT count(*) FROM p2party_store.window"))
          .rows[0].count,
      ).toBe("0");
      await session.close();
      session = (await StoreSession.acquire(db.url, id.origin))!;
      const restored = await openCore(session, profile, id, now);
      expect(await get(restored, prefix + "epoch-transition")).toEqual(
        transition,
      );
      expect(await get(restored, prefix + "previous-epoch-checkpoint")).toEqual(
        previous,
      );
      expect(
        (
          await restored.fetch(
            request("/.well-known/p2party-store/prototype-v1"),
          )
        ).ok,
      ).toBe(false);
    } finally {
      await session.close();
      await db.drop();
    }
  },
  30000,
);
