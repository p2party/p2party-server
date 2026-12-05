-- Door mode (src/door/store.ts), after the security review of 5 December:
-- shortly before UTC midnight the holder's worker registers the next day's
-- tag of each door it holds, under the same instance id, so the door is
-- never free at the turn of the day. One instance may therefore own two
-- rows, one per day. Every statement can run again after an interruption.
BEGIN;

DROP INDEX IF EXISTS "Door_instanceId_key";
CREATE UNIQUE INDEX IF NOT EXISTS "Door_instanceId_day_key" ON "Door" ("instanceId", "day");

COMMIT;
