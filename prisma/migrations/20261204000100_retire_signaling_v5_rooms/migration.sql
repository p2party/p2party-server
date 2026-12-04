-- All signaling workers are drained before this transaction. Stamp future rows
-- so rerunning an interrupted migration never deletes a v6 room or a v6 frame.
BEGIN;
ALTER TABLE "Room" ADD COLUMN IF NOT EXISTS "protocolVersion" SMALLINT;
ALTER TABLE "PendingSignal" ADD COLUMN IF NOT EXISTS "protocolVersion" SMALLINT;
DELETE FROM "PendingSignal" WHERE "protocolVersion" IS NULL;
DELETE FROM "Room" WHERE "protocolVersion" IS NULL;
ALTER TABLE "Room" ALTER COLUMN "protocolVersion" SET DEFAULT 6, ALTER COLUMN "protocolVersion" SET NOT NULL;
ALTER TABLE "PendingSignal" ALTER COLUMN "protocolVersion" SET DEFAULT 6, ALTER COLUMN "protocolVersion" SET NOT NULL;
COMMIT;
