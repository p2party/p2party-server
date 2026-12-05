import pg from "pg";

import databaseDeadlines from "../db/deadlines.json";
import { postgresConnection } from "../db/ssl";
import { pgPool } from "../db/pool";
import { SERVER_ID } from "../serverId";
import { SiblingMesh } from "../siblings";
import { describeError } from "../utils/logError";
import { createIntervalReport } from "../utils/logCounters";
import { DoorClock, DOOR_CLOCK_SYNC_MS } from "./clock";
import { DoorRegistry, type DoorWorkerMessage } from "./registry";
import { DoorStore } from "./store";
import { DoorTags, doorTagSecret } from "./tags";

/**
 * This process's door mode: the store on the shared pool, the tag key from
 * DOOR_TAG_SECRET, the registry, and how it reaches other workers:
 *
 * - a sibling on this host, over the Unix-socket link (siblings.ts), in
 *   order and without the database;
 * - any other worker, on this host while its link is down or on another
 *   host, through a "DoorSignal" row and a NOTIFY on its own channel
 *   `door_<SERVER_ID>`, committed asynchronously (UNLOGGED table, no WAL).
 */

export const doorStore = new DoorStore(pgPool);
/** PostgreSQL's clock, which every worker's door days follow (clock.ts). */
const doorClock = new DoorClock(doorStore);
// Read at the first tag, which comes after startDoors checked it; index.ts
// refuses to start the signaling role without it.
export const doorRegistry = new DoorRegistry(
  SERVER_ID,
  doorStore,
  new DoorTags(() => doorTagSecret()),
  doorClock.now,
);
/** Reads of PostgreSQL's clock that failed: the last offset stays. */
const reportClockSync = createIntervalReport("door clock reads failed");
const syncClock = () =>
  doorClock.sync().catch((error: unknown) => {
    reportClockSync(describeError(error));
  });

const CHANNEL = `door_${SERVER_ID}`;
const SAFETY_POLL_MS = 2_000;
const RETRY_MIN_MS = 100;
const RETRY_MAX_MS = 3_000;

/**
 * The links to the other workers of this host: SIGNALING_SIBLING_DIR, which
 * the first of SIGNALING_WORKERS sets for the ones it starts
 * (signalingWorkers.ts).
 */
const startSiblingLinks = (): SiblingMesh | undefined => {
  const dir = process.env.SIGNALING_SIBLING_DIR;
  if (!dir) return undefined;
  const mesh = new SiblingMesh(dir, SERVER_ID, {
    message: (from, message) => {
      doorRegistry.receive(from, message);
    },
    lost: (from) => {
      doorRegistry.siblingLost(from);
    },
  });
  mesh.start();
  return mesh;
};

/**
 * Start door mode: the sibling links, routing and the heartbeat; resolves
 * once this worker listens on its channel. Returns the stop function.
 */
export const startDoors = async (): Promise<() => Promise<void>> => {
  const mesh = startSiblingLinks();
  // No fallback: without DOOR_TAG_SECRET door mode does not start (tags.ts).
  doorTagSecret();
  // One chain of inserts per target worker: each commits before the next
  // starts, so the target drains them in the order they were sent (a frame
  // never overtakes its knock).
  const chains = new Map<string, Promise<void>>();
  doorRegistry.attach({
    send: (worker, message) => {
      if (mesh?.send(worker, message)) return;
      const payload = JSON.stringify(message);
      const chain = (chains.get(worker) ?? Promise.resolve())
        .then(() => doorStore.signal(worker, SERVER_ID, payload))
        .catch(() => {
          // The knock ends at its timer, as with a lost sibling frame.
        });
      chains.set(worker, chain);
      void chain.finally(() => {
        if (chains.get(worker) === chain) chains.delete(worker);
      });
    },
  });

  let draining: Promise<void> | undefined;
  let again = false;
  const drain = (): Promise<void> => {
    if (draining) {
      again = true;
      return draining;
    }
    draining = (async () => {
      do {
        again = false;
        try {
          for (const row of await doorStore.drain(SERVER_ID))
            doorRegistry.receive(
              row.sourceWorker,
              JSON.parse(row.payload) as DoorWorkerMessage,
            );
        } catch {
          // The safety poll drains again.
        }
      } while (again);
    })().finally(() => {
      draining = undefined;
    });
    return draining;
  };

  const connection = postgresConnection(process.env.DATABASE_URL ?? "");
  let stopped = false;
  let client: pg.Client | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = RETRY_MIN_MS;
  const open = async (): Promise<void> => {
    const next = new pg.Client({
      connectionString: connection.connectionString,
      ssl: connection.ssl,
      keepAlive: true,
      connectionTimeoutMillis: databaseDeadlines.listenMs,
      application_name: "p2party-doors",
    });
    const lost = () => {
      if (client !== next || stopped) return;
      client = undefined;
      reconnect();
    };
    next.on("error", lost);
    next.on("end", lost);
    next.on("notification", () => void drain());
    client = next;
    await next.connect();
    await next.query(`LISTEN "${CHANNEL}"`);
    delay = RETRY_MIN_MS;
    void drain();
  };
  const reconnect = () => {
    if (stopped || retry) return;
    const wait = Math.ceil(delay * (0.5 + Math.random() / 2));
    delay = Math.min(RETRY_MAX_MS, delay * 2);
    retry = setTimeout(() => {
      retry = undefined;
      void open().catch((error: unknown) => {
        console.warn("p2party: door channel unavailable", describeError(error));
        client = undefined;
        reconnect();
      });
    }, wait);
    retry.unref();
  };
  await open();
  const poll = setInterval(() => void drain(), SAFETY_POLL_MS);
  poll.unref();
  // The door's days follow PostgreSQL's clock from the first door on.
  await syncClock();
  const clock = setInterval(() => void syncClock(), DOOR_CLOCK_SYNC_MS);
  clock.unref();
  doorRegistry.start();

  return async () => {
    stopped = true;
    clearInterval(poll);
    clearInterval(clock);
    if (retry) clearTimeout(retry);
    doorRegistry.stop();
    mesh?.stop();
    await client?.end().catch(() => undefined);
  };
};
