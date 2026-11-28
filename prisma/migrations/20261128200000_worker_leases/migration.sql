BEGIN;
CREATE TABLE IF NOT EXISTS "Worker" (
  "serverId" varchar(36) PRIMARY KEY,
  "startedAt" timestamptz NOT NULL DEFAULT now(),
  "lastSeenAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "Worker_lastSeenAt_idx" ON "Worker"("lastSeenAt");

-- Startup checks require all old binaries to stop before a schema upgrade.
-- A pre-upgrade owner cannot renew its lease. Preserve its claims for the
-- normal atomic departure sweep.
INSERT INTO "Worker" ("serverId", "lastSeenAt")
  SELECT owner, to_timestamp(0) FROM (
    SELECT "serverId" AS owner FROM "Peer" WHERE "serverId" IS NOT NULL
    UNION SELECT "targetServerId" FROM "PendingSignal"
  ) owners ON CONFLICT ("serverId") DO NOTHING;
COMMIT;
