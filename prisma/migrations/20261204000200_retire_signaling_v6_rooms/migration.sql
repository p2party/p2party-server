-- A running v6 client could reopen a named room without the authenticated
-- strongest message suite. Drain its workers before opening the v7 namespace.
BEGIN;
DELETE FROM "PendingSignal" WHERE "protocolVersion" < 7;
DELETE FROM "Room" WHERE "protocolVersion" < 7;
ALTER TABLE "Room" ALTER COLUMN "protocolVersion" SET DEFAULT 7;
ALTER TABLE "PendingSignal" ALTER COLUMN "protocolVersion" SET DEFAULT 7;
COMMIT;
