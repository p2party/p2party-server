import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import {
  pickup,
  cachePieces,
  reserveHelperPieces,
  upload,
  verifyCustody,
  verifyIndex,
  type Transport,
} from "@p2party/transfers";
import {
  CLEAR_BYTES,
  PIECE_BYTES,
  SWARM_PATH,
  encode,
  random,
  type Label,
  type ReadHost,
  type PieceIndex,
} from "@p2party/transfers/wire";
import {
  mintTicket,
  openIntroduction,
  sealIntroduction,
} from "@p2party/transfers/routing";
import { openSwarm, type SwarmRole } from "../src/swarm/role";
import { relayConfig, relayLimits, RELAY_LIMITS } from "../src/relay/grants";
import { coturnConfig } from "../src/relay/supervisor";

const roots: string[] = [];
const services: SwarmRole[] = [];
const cap = () => encode(random(32));
async function directory() {
  const d = await mkdtemp(join(tmpdir(), "p2party-swarm-unit-"));
  roots.push(d);
  return d;
}
afterEach(async () => {
  for (const r of services.splice(0)) r.close();
  await Promise.all(
    roots.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});
async function start(opts: Parameters<typeof openSwarm>[0]) {
  const role = await openSwarm(opts);
  services.push(role);
  return role;
}
test("two disjoint stores, a scoped browser credential, waiting for a missing piece and verified restart", async () => {
  const origins = ["https://a.example", "https://b.example"],
    admin = cap(),
    ends = await Promise.all(
      origins.map(async (origin) => ({
        origin,
        clients: [],
        directory: await directory(),
        storage: {
          admission: admin,
          storageBytes: 8 * PIECE_BYTES,
          slots: 8,
          uploadBytesPerSecond: 1e9,
          downloadBytesPerSecond: 1e9,
        },
      })),
    );
  const roles = await Promise.all(ends.map(start));
  let missing = -1;
  const send: Transport = async (req) => {
    const index = origins.indexOf(new URL(req.url).origin);
    if (index === missing) throw Error("offline");
    return roles[index].fetch(req);
  };
  const hosts = (await Promise.all(
    origins.map(async (origin) => ({
      origin,
      admission: admin,
      key: (
        await (
          await send(new Request(origin + SWARM_PATH + "/operator"))
        ).json()
      ).key,
    })),
  )) as Parameters<typeof upload>[1];
  const file = new File([random(CLEAR_BYTES + 32)], "private-test.bin");
  const { pickup: inv, helper } = await upload(file, hosts, 24, {
    send,
    expectedRecipients: 3,
  });
  expect("key" in helper).toBe(false);
  expect(inv.receipts.every((r) => r.bytes === 2 * PIECE_BYTES)).toBe(true);
  async function get(h: ReadHost, path: string) {
    return send(
      new Request(h.origin + SWARM_PATH + path, {
        headers: { authorization: "Bearer " + h.token },
      }),
    );
  }
  const index: PieceIndex = await (
    await get(inv.hosts[0], "/index/" + inv.id)
  ).json();
  expect(index.helperPlan?.pieces).toBe(2);
  const larger = structuredClone(index);
  larger.helperPlan!.pieces--;
  await expect(verifyIndex(larger, inv.pin)).rejects.toThrow();
  // Both operators allocate under a shared quota even when tabs race on the same helper invitation.
  const caches = await Promise.all(
    [1, 1, 1].map((n) => reserveHelperPieces(helper, index, n, send)),
  );
  const allocated = caches.flatMap((c) => c.sessions.flatMap((s) => s.stripes));
  expect(allocated.sort()).toEqual([0, 1]);
  expect(
    caches.filter((c) => !c.sessions.some((s) => s.stripes.length)),
  ).toHaveLength(1);
  roles[0].close();
  services.splice(services.indexOf(roles[0]), 1);
  roles[0] = await start(ends[0]);
  const afterRestart = await reserveHelperPieces(helper, index, 2, send);
  expect(afterRestart.sessions.flatMap((s) => s.stripes)).toEqual([]);
  await afterRestart.release();
  const tampered = structuredClone(inv);
  tampered.receipts[1].bytes++;
  await expect(verifyCustody(tampered, index)).rejects.toThrow();
  for (let slot = 0; slot < 2; slot++) {
    const db = new Database(join(ends[slot].directory, "swarm.sqlite"), {
      readonly: true,
    });
    const rows = db
      .query<{ n: number; label: Label }, []>(
        "SELECT n,label FROM pieces ORDER BY n",
      )
      .all();
    db.close();
    for (const { n, label } of rows) {
      const path = "/piece/" + inv.id + "/" + n + "/" + label;
      expect((await get(helper.hosts[slot], path)).status).toBe(403);
      for (const cache of caches) {
        const lease = cache.sessions[slot];
        expect((await get(lease.host, path)).status).toBe(
          lease.stripes.includes(n) ? 200 : 403,
        );
      }
      expect((await get(inv.hosts[1 - slot], path)).status).toBe(404);
    }
  }
  const first = caches.find((c) => c.sessions.some((s) => s.stripes.length))!;
  const released = first.sessions.flatMap((s) => s.stripes);
  await first.release();
  const replacement = await reserveHelperPieces(helper, index, 2, send);
  expect(replacement.sessions.flatMap((s) => s.stripes)).toEqual(released);
  await Promise.all([...caches, replacement].map((c) => c.release()));
  missing = 1;
  let waiting = 0;
  const pieces = new Map<number, Uint8Array<ArrayBuffer>>();
  const sink = {
    read: async (i: number) => pieces.get(i),
    write: async (i: number, _off: number, p: Uint8Array<ArrayBuffer>) => {
      pieces.set(i, p);
    },
  };
  await expect(
    pickup(inv, sink, { send, retries: 0, waiting: () => waiting++ }),
  ).rejects.toThrow("complementary");
  expect(waiting).toBeGreaterThan(0);
  expect(pieces.size).toBe(0);
  missing = -1;
  await pickup(inv, sink, { send });
  pieces.get(0)![0] ^= 1;
  const resumed = await pickup(inv, sink, { send });
  expect(Object.values(resumed.sourceBytes).reduce((a, b) => a + b, 0)).toBe(
    2 * PIECE_BYTES,
  );
  expect(new Blob([...pieces.values()]).size).toBe(file.size);
  expect(
    await crypto.subtle.digest(
      "SHA-512",
      await new Blob([pieces.get(0)!, pieces.get(1)!]).arrayBuffer(),
    ),
  ).toEqual(await crypto.subtle.digest("SHA-512", await file.arrayBuffer()));
  const single = await upload(
    new File([Uint8Array.of(17)], "one.bin"),
    hosts,
    24,
    { send, expectedRecipients: 1 },
  );
  expect(single.helperPieces).toBe(0);
  const operations: string[] = [];
  const unused = await cachePieces(
    single.helper,
    {
      storageBytes: 8 * PIECE_BYTES,
      slots: 2,
      uploadBytesPerSecond: 1e6,
      downloadBytesPerSecond: 1e6,
    },
    {
      send: (r) => {
        operations.push(r.method + " " + new URL(r.url).pathname);
        return send(r);
      },
    },
  );
  expect(operations).toEqual([
    "GET " + SWARM_PATH + "/index/" + single.helper.id,
  ]);
  expect(unused.inventory.some(Boolean)).toBe(false);
  await unused.close();
  // Estimate one still permits independent pickups by two holders of the forwarded capability.
  for (let i = 0; i < 2; ++i) {
    const bytes: number[] = [];
    await pickup(
      single.pickup,
      {
        write: async (_n, _offset, data) => {
          bytes.push(...data);
        },
      },
      { send },
    );
    expect(bytes).toEqual([17]);
  }
  const last = await reserveHelperPieces(helper, index, 2, send);
  expect(last.sessions[0].stripes).toEqual([0]);
  const db = new Database(join(ends[0].directory, "swarm.sqlite"));
  db.run("UPDATE holds SET expires=0");
  db.close();
  expect((await get(inv.hosts[0], "/index/" + inv.id)).status).toBe(404);
  roles[0].close();
  services.splice(services.indexOf(roles[0]), 1);
  roles[0] = await start(ends[0]);
  const expired = new Database(join(ends[0].directory, "swarm.sqlite"), {
    readonly: true,
  });
  expect(
    expired.query("SELECT COUNT(*) AS n FROM helper_pieces").get(),
  ).toEqual({ n: 0 });
  expired.close();
});
test("blind mailbox tickets are single-use across restart, bound to audience and message size", async () => {
  const admission = cap(),
    issuer = "https://issuer.example",
    origin = "https://mail.example",
    box = encode(random(64)),
    key = cap();
  const a = await start({
    origin: issuer,
    directory: await directory(),
    clients: [],
    issuer: { admission, ticketsPerHour: 10 },
  });
  const policy = {
    issuer,
    origin,
    key: (
      await (
        await a.fetch(new Request(issuer + SWARM_PATH + "/issuer-key"))
      ).json()
    ).key,
  };
  const mail = {
    origin,
    directory: await directory(),
    clients: [],
    mailbox: policy,
  };
  const b = await start(mail);
  const issue: Transport = (r) => a.fetch(r),
    ticket = await mintTicket(policy, admission, issue);
  const wire = await sealIntroduction(key, box, { sdp: "private-sdp" });
  expect(wire.length).toBe(32808);
  expect(await openIntroduction(key, box, wire)).toEqual({
    sdp: "private-sdp",
  });
  await expect(openIntroduction(cap(), box, wire)).rejects.toThrow();
  const post = (token: string) =>
    new Request(origin + SWARM_PATH + "/box/" + box, {
      method: "POST",
      headers: { authorization: "Bearer " + token },
      body: wire,
    });
  expect((await b.fetch(post(ticket))).status).toBe(204);
  b.close();
  services.splice(services.indexOf(b), 1);
  const restored = await start(mail);
  expect((await restored.fetch(post(ticket))).status).toBe(409);
  expect(
    (
      await restored.fetch(
        post(
          await mintTicket(
            { ...policy, origin: "https://other.example" },
            admission,
            issue,
          ),
        ),
      )
    ).status,
  ).toBe(403);
  const value = await (
    await restored.fetch(new Request(origin + SWARM_PATH + "/box/" + box))
  ).text();
  expect(value).not.toContain("private-sdp");
  expect(JSON.parse(value)).toHaveLength(1);
});
test("bulk TURN configuration uses the same limits in coturn and admission", () => {
  expect(relayLimits({})).toBe(RELAY_LIMITS);
  const env = {
    P2PARTY_TURN_PROFILE: "bulk",
    P2PARTY_BULK_TURN_BYTES_PER_SECOND: "180000",
    P2PARTY_BULK_TURN_GRANT_SECONDS: "80",
    COTURN_SECRET: "x".repeat(32),
    COTURN_URLS: "turn:test.example",
  };
  const cfg = relayConfig(env)!;
  expect(cfg.limits!.seconds).toBe(80);
  expect(JSON.stringify(coturnConfig(env, cfg, false, "/tmp/relay"))).toContain(
    "max-bps=180000",
  );
  expect(() =>
    relayLimits({ ...env, P2PARTY_BULK_TURN_CAPACITY_BYTES_PER_SECOND: "1" }),
  ).toThrow();
});
