DO $$ BEGIN
  IF to_regnamespace('p2party_relay') IS NULL THEN CREATE SCHEMA p2party_relay; END IF;
END $$;
CREATE TABLE IF NOT EXISTS p2party_relay.grants (
    scope text NOT NULL,
    puzzle bytea NOT NULL CONSTRAINT grants_puzzle_v2 CHECK(octet_length(puzzle) IN (32,64)),
    account bytea CONSTRAINT grants_account_v2 CHECK(octet_length(account) IN (32,64)),
    issued_at timestamptz NOT NULL,
    ends_at timestamptz NOT NULL,
    PRIMARY KEY (scope, puzzle)
);
ALTER TABLE p2party_relay.grants
    ADD COLUMN IF NOT EXISTS return_key bytea CHECK(octet_length(return_key)=64),
    ADD COLUMN IF NOT EXISTS returned_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS grants_return_key ON p2party_relay.grants(scope, return_key)
    WHERE return_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS seat_grant_expiry ON p2party_relay.grants(ends_at) WHERE account IS NULL;
CREATE INDEX IF NOT EXISTS account_grant_age ON p2party_relay.grants(issued_at) WHERE account IS NOT NULL;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='p2party_relay.grants'::regclass
               AND conname='grants_puzzle_check') THEN
        ALTER TABLE p2party_relay.grants DROP CONSTRAINT grants_puzzle_check, DROP CONSTRAINT grants_account_check,
          ADD CONSTRAINT grants_puzzle_v2 CHECK(octet_length(puzzle) IN (32,64)),
          ADD CONSTRAINT grants_account_v2 CHECK(octet_length(account) IN (32,64));
    END IF;
END $$;
