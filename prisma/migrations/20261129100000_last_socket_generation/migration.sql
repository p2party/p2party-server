-- The generation of an identity's last socket, kept after its routing claim
-- is released, so that removing an idle identity's memberships later can
-- name that socket in the room's departure frame (src/utils/roomRetention.ts
-- expireIdleMemberships). One statement, and it adds the column only if it
-- is missing, so the migration runs again cleanly after a failure.
ALTER TABLE "Peer" ADD COLUMN IF NOT EXISTS "lastSocketGeneration" VARCHAR(36);
