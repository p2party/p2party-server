import { fixtureGenesisEnv } from "../fixtures/ledgerGenesis.ts";
import { timed, timedAsync, startProfile, finishProfile } from "./profile.ts";
// Bounded loopback experiment. Each process has its own signing journal and
// learns certified data from other peers before executing it against genesis.
import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { ledgerConfig } from "../../src/ledger/config.ts";
import { checkSignature, hasQuorum, memberIndex } from "./committee.mjs";
import { submittedMove } from "./payout-witness.ts";
import { isPayoutHex } from "../../clients/evm/src/payout.ts";
import { certifyVertex, Validator, vertexId } from "./dag.mjs";
import { buildStakeEpoch } from "./stake-epoch.ts";
import { verifyStakeHandoff } from "./successor-epoch.ts";
import {
  largestLegacyWire,
  MAX_PENDING_TRANSFERS,
  MAX_SUBMISSION_BATCH,
  TransferPool,
} from "./transfer-pool.mjs";
import { signTip } from "./fresh-tip.mjs";
import { createCertifiedTransferReader } from "./certified-transfer.ts";
import { createPoolSync, createTransferRpc } from "./transfer-rpc.mjs";

// The optional benchmark control channel is inherited from its local parent.
if (process.send)
  process.on("message", (message) => {
    if (message === "profile-start") {
      startProfile();
      process.send("profile-started");
    } else if (message === "profile-stop") {
      process.send(finishProfile());
    }
  });
const config = JSON.parse(readFileSync(process.argv[2], "utf8"));
const bin = resolve(config.nativeBin);
const genesis = ledgerConfig({
  LEDGER_ENABLED: "true",
  ...fixtureGenesisEnv(config.genesis),
  LEDGER_GENESIS_FILE: config.genesis,
  LEDGER_CHAIN_ID: config.chainId,
  LEDGER_VERIFIER: join(bin, "demos-ledger-verify"),
});
if (!/^0x[0-9a-f]{128}$/.test(config.registryId))
  throw Error("Expected pinned stake registry");
const ledger = config.handoff
  ? await verifyStakeHandoff(
      genesis,
      bin,
      config.registryId,
      JSON.parse(readFileSync(config.handoff, "utf8")),
    )
  : await buildStakeEpoch(genesis, bin, config.manifest, config.registryId);
if (
  Boolean(config.handoff) !== (config.activeRegistryId !== undefined) ||
  ledger.registryId !== (config.activeRegistryId ?? config.registryId)
)
  throw Error("Successor differs from the configured active registry");
const committee = ledger.committee;
const key = createPrivateKey(readFileSync(config.keyFile));
const index = memberIndex(committee, key);
const { ports, roundLimit } = config;
const roundIntervalMs = config.roundIntervalMs ?? 70;
if (
  ports.length !== committee.operators.length ||
  new Set(ports).size !== ports.length ||
  !ports.every((p) => Number.isInteger(p) && p >= 1024 && p <= 65535) ||
  !Number.isInteger(roundLimit) ||
  roundLimit < 4 ||
  roundLimit > 128 ||
  !Number.isInteger(roundIntervalMs) ||
  roundIntervalMs < 70 ||
  roundIntervalMs > 60_000
)
  throw Error("Invalid local peer configuration");
const origin = (i) => "http://127.0.0.1:" + ports[i];
const peers = ports.map((_, i) => i).filter((i) => i !== index);
const maxBytes = 2 * 1024 * 1024;
const idPattern = /^0x[0-9a-f]{128}$/;
const v = new Validator(committee, key, config.journal, {
  create: config.create === true,
});
const known = new Map(v.certificateIndex().map((row) => [row.id, row]));
const attestations = new Map();
const shutdown = new AbortController();
const firstClosingAnchor = () =>
  v.anchorIds.find((id) => known.get(id).round >= committee.terminalRound);
let stopping = false,
  ready = false;
const latestAnchor = () => v.anchorIds.at(-1) ?? null;
let snapshotAnchor, snapshotPromise;
function snapshotFor(anchor) {
  if (anchor === snapshotAnchor) return snapshotPromise;
  const result = ledger.snapshot(anchor === null ? [] : v.orderedWires(anchor));
  if (anchor === latestAnchor()) {
    snapshotAnchor = anchor;
    snapshotPromise = result;
    result.catch(() => {
      if (result === snapshotPromise) {
        snapshotAnchor = undefined;
        snapshotPromise = undefined;
      }
    });
  }
  return result;
}
const lastProposed = new Map();
let lastSignedRound = 0;
function rememberProposal(p) {
  lastSignedRound = Math.max(lastSignedRound, p.header.round);
  for (const wire of p.wires)
    lastProposed.set(
      submittedMove(committee.chainId, wire, committee.payoutWireBytes).id,
      p.header.round,
    );
}
for (let round = 1; round <= roundLimit; round++) {
  const p = v.ownProposal(round);
  if (p) rememberProposal(p);
}
const pool = new TransferPool(config.journal, committee.chainId, {
  payoutWireBytes: committee.payoutWireBytes,
  head: latestAnchor,
  snapshot: snapshotFor,
  accepting: () =>
    !stopping &&
    !v.epochClosed &&
    !firstClosingAnchor() &&
    lastSignedRound < committee.activeThroughRound &&
    (known.get(latestAnchor())?.round ?? 0) < committee.activeThroughRound,
});
const submitTransfer = (wire) => pool.submit(wire);
const pendingTransfer = (id) => pool.get(id);
const pendingIds = () => pool.ids();
let prunedAnchor,
  orderedCount = 0,
  poolRefresh;
function retireOrdered() {
  const anchor = latestAnchor();
  if (anchor === prunedAnchor) return;
  prunedAnchor = anchor;
  if (firstClosingAnchor() || v.epochClosed) {
    pool.clear();
    return;
  }
  if (anchor) {
    const ordered = v.orderedWires(anchor);
    pool.forgetOrdered(ordered.slice(orderedCount));
    orderedCount = ordered.length;
    // Remove stale local competitors and expired transfers as soon as replay
    // finishes, including on a node that has exhausted its proposal rounds.
    poolRefresh = pool.refresh().catch(() => {
      /* The next admission or proposal retries failed local replay. */
    });
  }
}
retireOrdered();

async function json(stream, limit = maxBytes) {
  const chunks = [];
  let n = 0;
  for await (const b of stream) {
    n += b.length;
    if (n > limit) throw new RangeError("Message too large");
    chunks.push(b);
  }
  return timed("http.decodeJson", () =>
    JSON.parse(Buffer.concat(chunks).toString("utf8")),
  );
}
async function request(i, route, data, signal = shutdown.signal) {
  const res = await fetch(origin(i) + route, {
    method: data ? "POST" : "GET",
    body: data
      ? timed("http.encodePeerRequest", () => JSON.stringify(data))
      : undefined,
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw Error("Peer unavailable");
  }
  return json(Readable.fromWeb(res.body));
}
function add(cert) {
  const { round, author } = cert.proposal.header;
  if (round > roundLimit) throw Error("Outside local run");
  const id = timed("dag.admit", () => v.admit(cert));
  known.set(id, { id, round, author });
  retireOrdered();
}
// A voter has durably stored the entire proposal before signing availability.
// Notify it of the quorum using just the vertex ID and votes. The normal
// inventory poll repairs a missed notification, missing body or missing parent.
const notifying = new Set();
function announce(id, votes) {
  for (const i of peers) {
    if (notifying.has(i)) continue;
    notifying.add(i);
    void timedAsync("gossip.notify", () =>
      request(i, "/certificate-ready", { id, votes }),
    )
      .catch(() => {})
      .finally(() => notifying.delete(i));
  }
}
async function route(req) {
  if (req.headers.host !== "127.0.0.1:" + ports[index] || req.headers.origin)
    throw Error("Loopback peer required");
  if (req.method === "POST" && req.url === "/rpc") {
    if (
      req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !==
      "application/json"
    )
      throw Object.assign(Error("Expected JSON"), { httpStatus: 415 });
    if (rpcRequests >= 8)
      throw Object.assign(Error("Validator busy"), { httpStatus: 429 });
    rpcRequests++;
    try {
      let input;
      try {
        input = await timedAsync("rpc.readJson", () =>
          json(
            req,
            2 *
              MAX_SUBMISSION_BATCH *
              Math.max(largestLegacyWire, committee.payoutWireBytes ?? 0) +
              2048,
          ),
        );
      } catch (e) {
        if (e instanceof RangeError)
          throw Object.assign(e, { httpStatus: 413 });
        return {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        };
      }
      return await transferRpc(input);
    } finally {
      rpcRequests--;
    }
  }
  if (req.method === "POST" && req.url === "/certificate-ready") {
    const { id, votes } = await json(req, 256 * 1024);
    if (
      !idPattern.test(id) ||
      !Array.isArray(votes) ||
      votes.length > peers.length + 1
    )
      throw Error("Invalid availability notification");
    if (!known.has(id)) {
      const proposal = v.storedProposal(id);
      if (proposal) add({ proposal, votes });
    }
    return true;
  }
  if (req.method === "POST" && req.url === "/availability") {
    const p = await json(req);
    if (p.header.round > roundLimit) throw Error("Outside local run");
    return timed("availability.acknowledge", () => v.acknowledge(p));
  }
  if (req.method === "POST" && req.url === "/fresh-tip") {
    const { nonce } = await json(req);
    if (!/^0x[0-9a-f]{64}$/.test(nonce))
      throw Error("Expected a fresh 32-byte challenge");
    if (v.epochClosed || firstClosingAnchor())
      throw Error("Stake epoch is closing");
    const anchor = v.anchorIds.at(-1);
    if (!anchor) throw Error("Waiting for a committed anchor");
    const { checkpoint } = await execution(anchor);
    if (v.epochClosed || firstClosingAnchor() || v.anchorIds.at(-1) !== anchor)
      throw Error("Epoch closed or anchor advanced during replay");
    return signTip(
      committee,
      key,
      index,
      nonce,
      known.get(anchor).round,
      checkpoint,
    );
  }
  if (req.method !== "GET") throw Error("Unsupported method");
  if (req.url === "/mempool")
    return { committeeId: committee.committeeId, ids: pendingIds() };
  if (req.url === "/inventory") return [...known.values()];
  if (req.url === "/status")
    return {
      index,
      anchors: v.anchorIds,
      ready,
      epochClosed: v.epochClosed,
      closingAnchor: firstClosingAnchor() ?? null,
      registryId: ledger.registryId,
    };
  const [, action, id, extra, tail] = req.url.split("/");
  if (
    action === "unit" &&
    tail === undefined &&
    idPattern.test(id) &&
    idPattern.test(extra) &&
    v.anchorIds.includes(id)
  ) {
    return (await snapshotFor(id)).prove(extra);
  }
  if (extra !== undefined || !idPattern.test(id)) throw Error("Unknown path");
  if (action === "mempool") return pendingTransfer(id);
  if (action === "certificate") return v.certificate(id);
  if (
    action === "closing-history" &&
    v.epochClosed &&
    id === firstClosingAnchor()
  )
    return v.orderedWires(id);
  if (action === "execution" && v.anchorIds.includes(id)) return execution(id);
  throw Error("Unknown anchor or request");
}
function execution(id) {
  if (!attestations.has(id)) {
    const result = timedAsync("execution.attest", () =>
      v.attestExecution(id, ledger.replay),
    ).catch((error) => {
      attestations.delete(id);
      throw error;
    });
    attestations.set(id, result);
  }
  return attestations.get(id);
}
const certifiedTransfer = createCertifiedTransferReader({
  config: genesis,
  committee,
  validator: v,
  snapshotFor,
  execution,
  request,
  index,
  currentAnchor: () => firstClosingAnchor() ?? v.anchorIds.at(-1),
});
const transferRpc = createTransferRpc({
  committee,
  submitGroup: (wires) => pool.submitGroup(wires),
  submitTransfer,
  pendingTransfer,
  certifiedTransfer,
  // Legacy payment IDs commit to the complete signed wire. A receipt requires
  // that wire in the ordered DAG or the epoch's verified opening history.
  // Payout IDs commit to the body and may have a different valid witness.
  mayHaveReceipt: (id, wire) =>
    ledger.hasOpeningReceipt(id) ||
    v.hasOrderedWireId(id) ||
    (committee.payoutWireBytes &&
      isPayoutHex(wire.toLowerCase(), committee.payoutWireBytes)),
});
let rpcRequests = 0;

async function syncPending(i) {
  const poll = createPoolSync({
    committee,
    limit: MAX_PENDING_TRANSFERS,
    request: (path) => request(i, path),
    pendingTransfer,
    submitTransfer,
  });
  while (!stopping && !v.epochClosed) {
    try {
      await timedAsync("gossip.pendingSync", poll);
    } catch {
      /* Keep retries independent of voting and of other peers' inventories. */
    }
    if (!stopping) await sleep(180);
  }
}
const server = createServer(
  { requestTimeout: 5000, headersTimeout: 4000 },
  async (req, res) => {
    try {
      const result = await route(req);
      res.writeHead(result === undefined ? 204 : result === null ? 404 : 200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(timed("http.encodeResponse", () => JSON.stringify(result)));
    } catch (error) {
      res.writeHead(error.httpStatus ?? 400);
      res.end();
    }
  },
);
server.maxConnections = 64;
server.listen(ports[index], "127.0.0.1");
// Each source gets its own two certificate fetches. A slow source can only
// consume its own slots. It cannot delay another poller or the voting loop.
async function syncPeer(i) {
  while (!stopping) {
    try {
      const inventory = await timedAsync("gossip.inventory", () =>
        request(i, "/inventory"),
      );
      if (
        !Array.isArray(inventory) ||
        inventory.length > ports.length * roundLimit
      )
        throw Error("Invalid inventory");
      const candidates = new Map();
      for (const row of inventory) {
        if (
          row &&
          typeof row.id === "string" &&
          idPattern.test(row.id) &&
          !known.has(row.id) &&
          Number.isInteger(row.round) &&
          row.round >= 1 &&
          row.round <= roundLimit &&
          Number.isInteger(row.author) &&
          row.author >= 0 &&
          row.author < ports.length
        )
          candidates.set(row.id, row);
      }
      // Admit preceding rounds first. Verified data from another source
      // may have filled a slot while these two requests were in flight.
      const batch = [...candidates.values()]
        .sort((a, b) => a.round - b.round)
        .slice(0, 2);
      const results = await Promise.allSettled(
        batch.map((row) =>
          timedAsync("gossip.fetchCertificate", () =>
            request(i, "/certificate/" + row.id),
          ),
        ),
      );
      results.forEach((result, pos) => {
        if (stopping || result.status !== "fulfilled") return;
        const row = batch[pos];
        if (known.has(row.id)) return;
        try {
          const cert = result.value,
            header = cert.proposal.header;
          if (
            header.round === row.round &&
            header.author === row.author &&
            vertexId(committee, header) === row.id
          )
            add(cert);
        } catch {
          /* Retry missing parents with this or a different source. */
        }
      });
    } catch {
      /* An unavailable source is retried on its own poller. */
    }
    if (!stopping) await sleep(70);
  }
}

// Finish as soon as the signed votes suffice. Cancel slow requests at quorum
// and stop at the request deadline when the available weight is insufficient.
async function collectAvailability(proposal, id) {
  const votes = [
    timed("availability.acknowledge", () => v.acknowledge(proposal)),
  ];
  const enough = () =>
    hasQuorum(
      committee,
      votes.map((vote) => vote.voter),
    );
  if (enough()) return votes;
  const done = new AbortController();
  const signal = AbortSignal.any([shutdown.signal, done.signal]);
  let finished = false;
  return new Promise((resolve) => {
    let pending = peers.length;
    for (const i of peers) {
      (async () => {
        try {
          const vote = await request(i, "/availability", proposal, signal);
          if (finished || vote.voter !== i || vote.vertexId !== id) return;
          checkSignature(committee, "available", id, i, vote.signature);
          votes.push(vote);
        } catch {
          /* Unavailable or unauthenticated peers add no weight. */
        } finally {
          pending--;
          if (!finished && (enough() || pending === 0)) {
            finished = true;
            done.abort();
            resolve(votes);
          }
        }
      })();
    }
  });
}
async function advance() {
  const rows = [...known.values()];
  for (let round = 1; round <= roundLimit; round++) {
    if (rows.some((r) => r.round === round && r.author === index)) continue;
    const prior = rows.filter((r) => r.round === round - 1);
    if (
      round > 1 &&
      !hasQuorum(
        committee,
        prior.map((r) => r.author),
      )
    )
      return;
    const parents = prior.map((r) => r.id);
    let p = v.ownProposal(round);
    if (!p) {
      const configured = config.batches?.[round] ?? [];
      const wires =
        round <= committee.activeThroughRound
          ? await timedAsync("proposal.select", () =>
              pool.batch(configured, lastProposed),
            )
          : configured;
      if (wires === null || stopping || v.epochClosed || firstClosingAnchor())
        return;
      p = timed("proposal.author", () => v.propose(round, parents, wires));
      rememberProposal(p);
    }
    const id = vertexId(committee, p.header);
    const votes = await timedAsync("availability.collectQuorum", () =>
      collectAvailability(p, id),
    );
    if (
      !stopping &&
      !v.epochClosed &&
      hasQuorum(
        committee,
        votes.map((a) => a.voter),
      )
    ) {
      const cert = timed("availability.assemble", () =>
        certifyVertex(committee, p, votes),
      );
      add(cert);
      announce(id, cert.votes);
    }
    return;
  }
}
const drained = new Promise((resolve) => server.once("close", resolve));
process.once("SIGTERM", () => {
  stopping = true;
  shutdown.abort();
  server.close();
});
const pollers = [...peers.map(syncPeer), ...peers.map(syncPending)];
while (!stopping) {
  if (!v.epochClosed) {
    const closing = firstClosingAnchor();
    if (closing) await execution(closing);
    else await advance();
  }
  ready = true;
  if (!stopping) {
    try {
      await timedAsync("schedule.roundWait", () =>
        sleep(roundIntervalMs, undefined, { signal: shutdown.signal }),
      );
    } catch (error) {
      if (!stopping) throw error;
    }
  }
}
await Promise.all(pollers);
await drained;
await poolRefresh;
pool.close();
v.close();
if (process.connected) process.disconnect();
