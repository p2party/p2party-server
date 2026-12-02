-- The SDK encodes an Ed25519 public key as 32 bytes and a PQ identity as
-- its one-byte signing suite followed by a 32-byte public-key commitment.
-- Re-key using the original domain and preserve all associated routing and
-- membership records. This is also the idempotent startup repair statement.
-- Leave unknown identity encodings untouched.
WITH "hashed" AS (
    SELECT
        "id" AS "oldId",
        substring(
            sha256(
                convert_to('p2party/signaling/peer-id/v1', 'UTF8')
                || decode('00', 'hex')
                || decode("publicKey", 'hex')
            )
            FROM 1 FOR 16
        ) AS "digest"
    FROM "Peer"
    WHERE "publicKey" ~ '^(0[12])?[0-9a-f]{64}$'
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
