import { Database } from "bun:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { ByteRate } from "@p2party/transfers";
import {
  ROUTE_MAX,
  generateIssuer,
  issuerFromKeys,
  openGateway,
  ticketEpoch,
  ticketVerifier,
  type TicketPolicy,
} from "@p2party/transfers/routing";
import {
  SWARM_PATH,
  checkOrigin,
  commit,
  decode,
  encode,
  random,
} from "@p2party/transfers/wire";
import {
  Rejected,
  bearer,
  body,
  equal,
  integer,
  reject,
  secret,
  storage,
  type StoragePolicy,
} from "./storage";

interface ForwardPolicy {
  admission: string;
  targets: Record<string, string>;
  grantBytes: number;
  hourlyBytes: number;
  grantSeconds: number;
  slots: number;
  bytesPerSecond: number;
}
export interface SwarmConfig {
  directory: string;
  origin: string;
  clients: string[];
  metricsToken?: string;
  storage?: StoragePolicy;
  gateway?: { targets: string[] };
  forward?: ForwardPolicy;
  issuer?: { admission: string; ticketsPerHour: number };
  mailbox?: TicketPolicy;
}
export const swarmBodyBytes = ROUTE_MAX + 256;
const freshHeaders = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};
export async function swarmConfig(
  file: string | undefined,
): Promise<SwarmConfig> {
  if (!file)
    throw Error(
      "Set P2PARTY_SWARM_CONFIG to the swarm role configuration file",
    );
  const cfg: SwarmConfig = await Bun.file(file).json();
  checkOrigin(cfg.origin);
  cfg.clients.forEach(checkOrigin);
  if (
    !cfg.directory ||
    ![cfg.storage, cfg.gateway, cfg.forward, cfg.issuer, cfg.mailbox].some(
      Boolean,
    )
  )
    throw Error("Choose a swarm service and data directory");
  cfg.gateway?.targets.forEach(checkOrigin);
  if (cfg.forward) {
    for (const [alias, origin] of Object.entries(cfg.forward.targets)) {
      if (!/^[a-z0-9-]{1,48}$/.test(alias)) throw Error("Invalid route alias");
      checkOrigin(origin);
    }
    integer(cfg.forward.grantBytes, 4096);
    integer(cfg.forward.grantSeconds, 2, 86400);
    integer(cfg.forward.slots, 1, 128);
    integer(cfg.forward.hourlyBytes, cfg.forward.grantBytes);
    integer(cfg.forward.bytesPerSecond, 1);
  }
  for (const key of [
    cfg.metricsToken,
    cfg.issuer?.admission,
    cfg.forward?.admission,
  ].filter((x) => x !== undefined))
    if (!/^[A-Za-z0-9_-]{22,256}$/.test(key!))
      throw Error("Choose a high-entropy admission capability");
  if (cfg.issuer) integer(cfg.issuer.ticketsPerHour, 1);
  if (cfg.mailbox && cfg.mailbox.origin !== cfg.origin)
    throw Error("Mailbox ticket audience mismatch");
  return cfg;
}
export async function openSwarm(cfg: SwarmConfig) {
  mkdirSync(cfg.directory, { recursive: true, mode: 0o700 });
  const filename = join(cfg.directory, "swarm.sqlite"),
    db = new Database(filename, { create: true });
  chmodSync(filename, 0o600);
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON",
  );
  db.exec(`CREATE TABLE IF NOT EXISTS grants(token TEXT PRIMARY KEY,expires INTEGER,remaining INTEGER);
   CREATE TABLE IF NOT EXISTS budgets(kind TEXT,window INTEGER,total INTEGER,PRIMARY KEY(kind,window));
   CREATE TABLE IF NOT EXISTS spent(nonce TEXT PRIMARY KEY,epoch INTEGER);
   CREATE TABLE IF NOT EXISTS boxes(seq INTEGER PRIMARY KEY AUTOINCREMENT,box TEXT,value BLOB,expires INTEGER);
   CREATE INDEX IF NOT EXISTS boxes_lookup ON boxes(box,seq);`);
  const store = cfg.storage ? storage(db, cfg.storage) : undefined;
  const gateway = cfg.gateway
    ? await openGateway(decode(secret(db, "ohttp", () => encode(random(64)))))
    : undefined;
  const mailbox = cfg.mailbox ? await ticketVerifier(cfg.mailbox) : undefined;
  const issuer = cfg.issuer
    ? await (async () => {
        db.exec("CREATE TABLE IF NOT EXISTS ticket_keys(pair TEXT NOT NULL)");
        let saved = db
          .query<{ pair: string }, []>("SELECT pair FROM ticket_keys LIMIT 1")
          .get()?.pair;
        if (!saved) {
          const keys = await generateIssuer();
          saved = JSON.stringify(
            await Promise.all(
              [keys.privateKey, keys.publicKey].map((k) =>
                crypto.subtle.exportKey("jwk", k),
              ),
            ),
          );
          db.run("INSERT INTO ticket_keys VALUES(?)", [saved]);
        }
        const [priv, pub] = JSON.parse(saved),
          alg = { name: "RSA-PSS", hash: "SHA-384" };
        return issuerFromKeys(cfg.origin, {
          privateKey: await crypto.subtle.importKey("jwk", priv, alg, true, [
            "sign",
          ]),
          publicKey: await crypto.subtle.importKey("jwk", pub, alg, true, [
            "verify",
          ]),
        });
      })()
    : undefined;
  const rate = cfg.forward
    ? new ByteRate(cfg.forward.bytesPerSecond)
    : undefined;
  let slots = 0;
  const forwarded = { requests: 0, requestBytes: 0, responseBytes: 0 };
  function clean() {
    const now = Date.now();
    store?.collect();
    db.run("DELETE FROM grants WHERE expires<=?", [now]);
    db.run("DELETE FROM boxes WHERE expires<=?", [now]);
    db.run("DELETE FROM spent WHERE epoch<?", [ticketEpoch()]);
    db.run("DELETE FROM budgets WHERE window<?", [Math.floor(now / 3600000)]);
  }
  function charge(kind: string, amount: number, limit: number) {
    const hour = Math.floor(Date.now() / 3600000);
    const used =
      db
        .query<{ total: number }, [string, number]>(
          "SELECT total FROM budgets WHERE kind=? AND window=?",
        )
        .get(kind, hour)?.total ?? 0;
    if (used + amount > limit) reject(429);
    db.run(
      "INSERT INTO budgets VALUES(?,?,?) ON CONFLICT(kind,window) DO UPDATE SET total=total+excluded.total",
      [kind, hour, amount],
    );
  }
  const timer = setInterval(clean, 60000);
  timer.unref();
  clean();
  async function handle(req: Request) {
    const url = new URL(req.url),
      parts = url.pathname.slice(SWARM_PATH.length + 1).split("/"),
      [action, arg] = parts;
    if (
      action === "metrics" &&
      cfg.metricsToken &&
      req.method === "GET" &&
      equal(bearer(req), cfg.metricsToken)
    )
      return Response.json({ storage: store?.totals, forwarded });
    if (action === "cover" && req.method === "POST")
      return new Response(null, { status: 204 });
    if (action === "gateway-key" && gateway && req.method === "GET")
      return Response.json({ key: gateway.key });
    if (action === "gateway" && gateway && req.method === "POST") {
      const opaque = await body(req, swarmBodyBytes);
      const { request, context } = await gateway.gateway.decapsulateRequest(
        new Request(req.url, {
          method: "POST",
          headers: { "content-type": "message/ohttp-req" },
          body: new Uint8Array(opaque),
        }),
      );
      const target = new URL(request.url);
      if (
        !cfg.gateway!.targets.includes(target.origin) ||
        !target.pathname.startsWith(SWARM_PATH + "/") ||
        target.username ||
        target.password ||
        ["/forward/", "/grant"].some((s) => target.pathname.includes(s))
      )
        reject(403);
      const headers = new Headers();
      for (const field of ["authorization", "content-type"]) {
        const v = request.headers.get(field);
        if (v) headers.set(field, v);
      }
      const result = await fetch(target, {
        method: request.method,
        headers,
        body: request.body ? await request.arrayBuffer() : undefined,
        redirect: "error",
        signal: req.signal,
      });
      const response = new Response(result.body, {
        status: result.status,
        headers: result.headers.has("content-type")
          ? { "content-type": result.headers.get("content-type")! }
          : {},
      });
      return context.encapsulateResponse(response);
    }
    if (action === "grant" && cfg.forward && req.method === "POST") {
      if (!equal(bearer(req), cfg.forward.admission)) reject(403);
      const token = encode(random(32)),
        hash = await commit(token),
        expires = Date.now() + 1000 * cfg.forward.grantSeconds;
      db.transaction(() => {
        charge("grants", cfg.forward!.grantBytes, cfg.forward!.hourlyBytes);
        db.run("INSERT INTO grants VALUES(?,?,?)", [
          hash,
          expires,
          cfg.forward!.grantBytes,
        ]);
      }).immediate();
      return Response.json({ token, expires });
    }
    if (action === "forward" && cfg.forward && req.method === "POST") {
      const limit = cfg.forward,
        target = Object.hasOwn(limit.targets, arg)
          ? limit.targets[arg]
          : undefined;
      if (!target || slots >= limit.slots) return reject(target ? 429 : 404);
      const hash = await commit(bearer(req)),
        grant = db
          .query<{ expires: number; remaining: number }, [string]>(
            "SELECT expires,remaining FROM grants WHERE token=?",
          )
          .get(hash);
      if (!grant || grant.expires <= Date.now()) reject(401);
      slots++;
      try {
        const payload = await body(req, swarmBodyBytes);
        // Reserve the largest possible response before forwarding. Refund only what was unused.
        const reserved = payload.length + swarmBodyBytes;
        if (
          !db.run(
            "UPDATE grants SET remaining=remaining-? WHERE token=? AND remaining>=? AND expires>?",
            [reserved, hash, reserved, Date.now()],
          ).changes
        )
          reject(402);
        let used = payload.length;
        try {
          forwarded.requests++;
          forwarded.requestBytes += used;
          await rate!.take(used, req.signal);
          const res = await fetch(target + SWARM_PATH + "/gateway", {
            method: "POST",
            redirect: "error",
            headers: { "content-type": "message/ohttp-req" },
            body: new Uint8Array(payload),
            signal: req.signal,
          });
          if (!res.ok || !res.body) {
            await res.body?.cancel();
            return reject(502);
          }
          const data = await body(
            new Request(cfg.origin, {
              method: "POST",
              body: res.body,
              signal: req.signal,
            }),
            swarmBodyBytes,
          );
          used += data.length;
          forwarded.responseBytes += data.length;
          await rate!.take(data.length, req.signal);
          return new Response(new Uint8Array(data), {
            headers: { "content-type": "message/ohttp-res" },
          });
        } finally {
          db.run("UPDATE grants SET remaining=remaining+? WHERE token=?", [
            reserved - used,
            hash,
          ]);
        }
      } finally {
        slots--;
      }
    }
    if (action === "issuer-key" && issuer && req.method === "GET")
      return Response.json({ key: issuer.key });
    if (action === "issue" && issuer && cfg.issuer && req.method === "POST") {
      if (!equal(bearer(req), cfg.issuer.admission)) reject(403);
      charge("tickets", 1, cfg.issuer.ticketsPerHour);
      return new Response(await issuer.issue(await body(req, 1024)));
    }
    if (action === "box" && parts.length === 2 && mailbox) {
      decode(arg, 64);
      if (req.method === "GET") {
        const after = integer(Number(url.searchParams.get("after") ?? 0), 0);
        const rows = db
          .query<{ seq: number; value: Uint8Array }, [string, number, number]>(
            "SELECT seq,value FROM boxes WHERE box=? AND seq>? AND expires>? ORDER BY seq LIMIT 32",
          )
          .all(arg, after, Date.now());
        return Response.json(
          rows.map((r) => ({ seq: r.seq, value: encode(r.value) })),
        );
      }
      if (req.method === "POST") {
        const value = await body(req, 32808);
        if (value.length !== 32808) reject(400);
        let nonce: string;
        try {
          nonce = await mailbox(bearer(req));
        } catch {
          return reject(403);
        }
        db.transaction(() => {
          if (
            !db.run("INSERT OR IGNORE INTO spent VALUES(?,?)", [
              nonce,
              ticketEpoch(),
            ]).changes
          )
            reject(409);
          if (
            db
              .query<{ n: number }, [string, number]>(
                "SELECT count(*) n FROM boxes WHERE box=? AND expires>?",
              )
              .get(arg, Date.now())!.n >= 64
          )
            reject(429);
          db.run("INSERT INTO boxes(box,value,expires) VALUES(?,?,?)", [
            arg,
            value,
            Date.now() + 120000,
          ]);
        }).immediate();
        return new Response(null, { status: 204 });
      }
    }
    return store ? store.fetch(req, parts) : reject(404);
  }
  return {
    maxBodyBytes: swarmBodyBytes,
    accepts: (u: URL) => u.pathname.startsWith(SWARM_PATH + "/"),
    async fetch(req: Request) {
      const from = req.headers.get("origin");
      if (from && !cfg.clients.includes(from))
        return new Response(null, { status: 403 });
      let res;
      try {
        res =
          req.method === "OPTIONS"
            ? new Response(null, { status: 204 })
            : await handle(req);
      } catch (e) {
        res = new Response(null, {
          status:
            e instanceof Rejected
              ? e.status
              : e instanceof RangeError
                ? 413
                : 400,
        });
      }
      for (const [k, v] of Object.entries(freshHeaders)) res.headers.set(k, v);
      if (from) {
        res.headers.set("access-control-allow-origin", from);
        res.headers.set("vary", "Origin");
        res.headers.set(
          "access-control-allow-methods",
          "GET,POST,PUT,DELETE,OPTIONS",
        );
        res.headers.set(
          "access-control-allow-headers",
          "authorization,content-type",
        );
      }
      return res;
    },
    close() {
      clearInterval(timer);
      db.close();
    },
  };
}
export type SwarmRole = Awaited<ReturnType<typeof openSwarm>>;
