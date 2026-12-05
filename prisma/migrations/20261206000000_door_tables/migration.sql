-- Door mode (signaling protocol 8, src/door/store.ts): the words-and-PIN
-- doors of one rooms, their knocks and the arrivals they admitted. Every
-- statement can run again after an interruption at any point.
--
-- All four tables are UNLOGGED: PostgreSQL writes them to no WAL, so they
-- reach no replica, no WAL archive and no physical base backup, and it
-- empties them after a crash. pg_dump DOES copy their rows unless it is run
-- with --no-unlogged-table-data, which every dump of this database must use
-- (deploy/README.md, "Database backups"). No table holds a room locator: a
-- door is keyed by HMAC-SHA-512 of the locator under a key derived from
-- DOOR_TAG_SECRET and the UTC day (src/door/tags.ts), and rows of an earlier
-- day are swept.
BEGIN;

-- One row per door that is open, or in its grace after its holder's socket
-- closed. "holderWorker" names the signaling worker whose socket holds it
-- (its SERVER_ID) and "holderHost" that worker's host; "holderSocket" the
-- holder's socket session (null in the grace). "seenAt" is renewed by the
-- holder's worker every few seconds: a row it stopped renewing (the worker
-- died) turns into a grace.
CREATE UNLOGGED TABLE IF NOT EXISTS "Door" (
  "locatorTag" bytea PRIMARY KEY CHECK (octet_length("locatorTag") = 64),
  "day" integer NOT NULL,
  "instanceId" uuid NOT NULL,
  "holderWorker" uuid NOT NULL,
  "holderHost" text NOT NULL,
  "holderSocket" uuid,
  "key" text NOT NULL,
  "since" timestamptz NOT NULL DEFAULT now(),
  "seenAt" timestamptz NOT NULL DEFAULT now(),
  "graceUntil" timestamptz,
  CHECK (("holderSocket" IS NULL) = ("graceUntil" IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS "Door_instanceId_key" ON "Door" ("instanceId");
CREATE INDEX IF NOT EXISTS "Door_holderSocket_idx" ON "Door" ("holderSocket");

-- One row per knock in progress, for a minute at most: which door instance
-- it reached and whether the holder accepted it.
CREATE UNLOGGED TABLE IF NOT EXISTS "DoorKnock" (
  "knockId" text PRIMARY KEY CHECK (length("knockId") = 22),
  "locatorTag" bytea NOT NULL,
  "instanceId" uuid NOT NULL,
  "arrivalWorker" uuid NOT NULL,
  "arrivalSocket" uuid NOT NULL,
  "state" text NOT NULL CHECK ("state" IN ('open', 'accepted')),
  "expiresAt" timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS "DoorKnock_arrivalSocket_idx" ON "DoorKnock" ("arrivalSocket");
CREATE INDEX IF NOT EXISTS "DoorKnock_instanceId_idx" ON "DoorKnock" ("instanceId");

-- An arrival the holder accepted whose knock ended with done: its socket may
-- draw on the door's relay grants while the door keeps that instance.
CREATE UNLOGGED TABLE IF NOT EXISTS "DoorAdmission" (
  "socketId" uuid NOT NULL,
  "locatorTag" bytea NOT NULL,
  "instanceId" uuid NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  PRIMARY KEY ("socketId", "locatorTag")
);
CREATE INDEX IF NOT EXISTS "DoorAdmission_instanceId_idx" ON "DoorAdmission" ("instanceId");

-- Knocks and their frames for a worker on another host, which has no
-- sibling link to the sender: a row and a NOTIFY on its door channel.
CREATE UNLOGGED TABLE IF NOT EXISTS "DoorSignal" (
  "id" bigserial PRIMARY KEY,
  "targetWorker" uuid NOT NULL,
  "sourceWorker" uuid NOT NULL,
  "payload" text NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "DoorSignal_targetWorker_idx" ON "DoorSignal" ("targetWorker", "id");

COMMIT;
