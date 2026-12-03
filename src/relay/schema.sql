CREATE SCHEMA IF NOT EXISTS p2party_relay;
CREATE TABLE IF NOT EXISTS p2party_relay.grants (
    scope text NOT NULL,
    puzzle bytea NOT NULL CHECK(octet_length(puzzle)=32),
    account bytea CHECK(octet_length(account)=32),
    issued_at timestamptz NOT NULL,
    ends_at timestamptz NOT NULL,
    PRIMARY KEY (scope, puzzle)
);
