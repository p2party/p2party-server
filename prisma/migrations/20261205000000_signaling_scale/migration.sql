-- Two fleet counters without a hot row (src/db/identityCount.ts and
-- src/db/creationWindow.ts). Each statement can run again after an
-- interruption at any point.
BEGIN;

-- The number of identity rows, kept exact by statement triggers on "Peer"
-- and spread over 64 rows: each connection adds to and subtracts from its
-- own row, so concurrent creations never wait on one another here. Only the
-- sum is meaningful; a row may go negative.
CREATE TABLE IF NOT EXISTS "IdentityCount" (
  shard smallint PRIMARY KEY CHECK (shard >= 0 AND shard < 64),
  count bigint NOT NULL
);
INSERT INTO "IdentityCount" (shard, count)
  SELECT s, 0 FROM generate_series(0, 63) AS s
  ON CONFLICT (shard) DO NOTHING;
LOCK TABLE "Peer" IN SHARE ROW EXCLUSIVE MODE;
UPDATE "IdentityCount" SET count = CASE WHEN shard = 0 THEN (SELECT count(*) FROM "Peer") ELSE 0 END;

CREATE OR REPLACE FUNCTION p2party_identity_count_insert() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE n bigint; BEGIN SELECT count(*) INTO n FROM inserted; IF n > 0 THEN UPDATE "IdentityCount" SET count = count + n WHERE shard = pg_backend_pid() % 64; END IF; RETURN NULL; END $$;
CREATE OR REPLACE FUNCTION p2party_identity_count_delete() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE n bigint; BEGIN SELECT count(*) INTO n FROM deleted; IF n > 0 THEN UPDATE "IdentityCount" SET count = count - n WHERE shard = pg_backend_pid() % 64; END IF; RETURN NULL; END $$;
CREATE OR REPLACE FUNCTION p2party_identity_count_truncate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE "IdentityCount" SET count = 0; RETURN NULL; END $$;

DROP TRIGGER IF EXISTS "Peer_identity_count_insert" ON "Peer";
CREATE TRIGGER "Peer_identity_count_insert" AFTER INSERT ON "Peer"
  REFERENCING NEW TABLE AS inserted
  FOR EACH STATEMENT EXECUTE FUNCTION p2party_identity_count_insert();
DROP TRIGGER IF EXISTS "Peer_identity_count_delete" ON "Peer";
CREATE TRIGGER "Peer_identity_count_delete" AFTER DELETE ON "Peer"
  REFERENCING OLD TABLE AS deleted
  FOR EACH STATEMENT EXECUTE FUNCTION p2party_identity_count_delete();
DROP TRIGGER IF EXISTS "Peer_identity_count_truncate" ON "Peer";
CREATE TRIGGER "Peer_identity_count_truncate" AFTER TRUNCATE ON "Peer"
  FOR EACH STATEMENT EXECUTE FUNCTION p2party_identity_count_truncate();

-- Each minute's creation counter is split into shards with a cap each that
-- add up to the limit, so creations in one minute no longer queue on one row.
ALTER TABLE "CreationWindow" ADD COLUMN IF NOT EXISTS shard smallint NOT NULL DEFAULT 0;
ALTER TABLE "CreationWindow" ALTER COLUMN shard DROP DEFAULT;
ALTER TABLE "CreationWindow" DROP CONSTRAINT IF EXISTS "CreationWindow_pkey";
ALTER TABLE "CreationWindow" ADD CONSTRAINT "CreationWindow_pkey" PRIMARY KEY (kind, minute, shard);

COMMIT;
