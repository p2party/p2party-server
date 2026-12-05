-- Signaling protocol 7 is retired (the site's cutover, research/plans/
-- 2026-12-02/08-one-room.md, stage 5): its room mesh, identity rows,
-- routing queue, worker leases and fleet counters go with it. Protocol 8
-- keeps its doors in the UNLOGGED tables of 20261206000000_door_tables and
-- nothing else. Every statement can run again after an interruption.
BEGIN;

DROP TABLE IF EXISTS "_PeerRooms";
DROP TABLE IF EXISTS "Room";
DROP TABLE IF EXISTS "PendingSignal";
DROP TABLE IF EXISTS "Challenge";
DROP TABLE IF EXISTS "IdentityCount";
DROP TABLE IF EXISTS "CreationWindow";
DROP TABLE IF EXISTS "Worker";
DROP TABLE IF EXISTS "Peer";
DROP FUNCTION IF EXISTS p2party_identity_count_insert();
DROP FUNCTION IF EXISTS p2party_identity_count_delete();
DROP FUNCTION IF EXISTS p2party_identity_count_truncate();

COMMIT;
