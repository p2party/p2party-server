-- Signaling routes use the first 16 bytes of the SHA-512 v2 domain, with
-- the existing UUID version/variant bits. Foreign keys to Peer cascade;
-- queued routing targets without a foreign key are updated in the same statement.
-- An unrecognized identity encoding is left undisturbed.
WITH "hashed" AS (
    SELECT
        "id" AS "oldId",
        substring(
            sha512(
                convert_to('p2party/signaling/peer-id/v2', 'UTF8')
                || decode('00', 'hex')
                || decode("publicKey", 'hex')
            )
            FROM 1 FOR 16
        ) AS "digest"
    FROM "Peer"
    WHERE "publicKey" ~ '^([0-9a-f]{64}|0[12][0-9a-f]{128})$'
), "changed" AS (
    SELECT "oldId", "newId"
    FROM (
        SELECT
            "oldId",
            encode(
                set_byte(
                    set_byte("digest", 6, (get_byte("digest", 6) & 15) | 64),
                    8,
                    (get_byte("digest", 8) & 63) | 128
                ),
                'hex'
            )::uuid AS "newId"
        FROM "hashed"
    ) AS "derived"
    WHERE "oldId" <> "newId"
), "readdressed" AS (
    UPDATE "PendingSignal" AS "signal"
    SET "targetPeerId" = "changed"."newId"
    FROM "changed"
    WHERE "signal"."targetPeerId" = "changed"."oldId"
    RETURNING "signal"."id"
)
UPDATE "Peer"
SET "id" = "changed"."newId"
FROM "changed"
WHERE "Peer"."id" = "changed"."oldId";
