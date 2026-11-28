BEGIN;
ALTER TABLE "PendingSignal" ADD COLUMN IF NOT EXISTS sequence bigint;
CREATE SEQUENCE IF NOT EXISTS "PendingSignal_sequence_seq" OWNED BY "PendingSignal".sequence;
-- Preserve the age order of rows already waiting at cutover.
WITH ordered AS (
 SELECT id,row_number() OVER (ORDER BY "createdAt",id) AS n FROM "PendingSignal"
)
UPDATE "PendingSignal" p SET sequence=ordered.n FROM ordered WHERE ordered.id=p.id AND p.sequence IS NULL;
SELECT setval('"PendingSignal_sequence_seq"',coalesce(max(sequence),0)+1,false) FROM "PendingSignal";
ALTER TABLE "PendingSignal" ALTER COLUMN sequence SET DEFAULT nextval('"PendingSignal_sequence_seq"'),
  ALTER COLUMN sequence SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "PendingSignal_targetServerId_sequence_key" ON "PendingSignal"("targetServerId",sequence);
COMMIT;
