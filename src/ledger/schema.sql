CREATE SCHEMA IF NOT EXISTS p2party_ledger;
CREATE TABLE IF NOT EXISTS p2party_ledger.chain (
  singleton boolean PRIMARY KEY CHECK (singleton),
  chain_id bytea NOT NULL CHECK (octet_length(chain_id)=32),
  genesis_hash bytea NOT NULL CHECK (octet_length(genesis_hash)=32),
  height bigint NOT NULL CHECK (height>=0)
);
CREATE TABLE IF NOT EXISTS p2party_ledger.units (
  id bytea PRIMARY KEY CHECK (octet_length(id)=64),
  weight numeric(20,0) NOT NULL CHECK (weight > 0 AND weight <= 9223372036854775808),
  suite smallint NOT NULL CONSTRAINT units_known_suite_v2 CHECK (suite IN (1,2,3,4)),
  commitment bytea UNIQUE NOT NULL CHECK (octet_length(commitment)=64),
  read_handle bytea NOT NULL CHECK (octet_length(read_handle)=20),
  created bigint NOT NULL CHECK (created>=0),
  spent bigint CHECK (spent>created)
);
CREATE TABLE IF NOT EXISTS p2party_ledger.transfers (
  height bigint PRIMARY KEY CHECK (height>0),
  id bytea UNIQUE NOT NULL CHECK (octet_length(id)=64),
  input_id bytea UNIQUE NOT NULL REFERENCES p2party_ledger.units(id),
  output_id bytea UNIQUE NOT NULL REFERENCES p2party_ledger.units(id),
  wire bytea NOT NULL CONSTRAINT transfers_known_size_v2 CHECK (octet_length(wire) IN (5505,16516,7463,30100))
);

-- An existing version-one database has PostgreSQL's generated constraint
-- names. Replace them once, inside initialize()'s locked transaction.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='p2party_ledger.units'::regclass AND conname='units_suite_check') THEN
    ALTER TABLE p2party_ledger.units DROP CONSTRAINT units_suite_check,
      ADD CONSTRAINT units_known_suite_v2 CHECK (suite IN (1,2,3,4));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='p2party_ledger.transfers'::regclass AND conname='transfers_wire_check') THEN
    ALTER TABLE p2party_ledger.transfers DROP CONSTRAINT transfers_wire_check,
      ADD CONSTRAINT transfers_known_size_v2 CHECK (octet_length(wire) IN (5505,16516,7463,30100));
  END IF;
END $$;

-- Existing validator databases receive a transactional application-side Keccak backfill.
ALTER TABLE p2party_ledger.units ADD COLUMN IF NOT EXISTS read_handle bytea
  CHECK (octet_length(read_handle)=20);
CREATE INDEX IF NOT EXISTS units_read_handle ON p2party_ledger.units (read_handle);

-- The height is persisted so a worker still running the old binary cannot
-- append a legacy spend past activation during a rolling deployment.
CREATE TABLE IF NOT EXISTS p2party_ledger.protocol_upgrade (
  singleton boolean PRIMARY KEY CHECK (singleton),
  height bigint NOT NULL CHECK (height>0),
  rules bytea NOT NULL CHECK (octet_length(rules)=64)
);
ALTER TABLE p2party_ledger.protocol_upgrade ADD COLUMN IF NOT EXISTS direct_spend_height bigint
  CHECK (direct_spend_height >= height);
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_constraint WHERE conrelid='p2party_ledger.transfers'::regclass AND conname='transfers_known_size_v2') THEN
    ALTER TABLE p2party_ledger.transfers DROP CONSTRAINT transfers_known_size_v2,
      ADD CONSTRAINT transfers_known_wire CHECK (
        (get_byte(wire,0)=1 AND octet_length(wire) IN (5505,16516,7463,30100))
        OR (get_byte(wire,0)=80 AND octet_length(wire) BETWEEN 212 AND 32768));
  END IF;
END $$;
CREATE OR REPLACE FUNCTION p2party_ledger.check_transfer_version() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (get_byte(NEW.wire,0)=80) <> EXISTS (SELECT FROM p2party_ledger.protocol_upgrade WHERE singleton AND height<=NEW.height) THEN
    RAISE EXCEPTION 'Wrong transfer format at this height' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER enforce_transfer_version BEFORE INSERT ON p2party_ledger.transfers
  FOR EACH ROW EXECUTE FUNCTION p2party_ledger.check_transfer_version();

ALTER TABLE p2party_ledger.protocol_upgrade ADD COLUMN IF NOT EXISTS payout_height bigint CHECK (payout_height >= height);
CREATE OR REPLACE FUNCTION p2party_ledger.check_payout_height() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF substring(NEW.wire from 1 for 4)=decode('504c0301','hex') AND NOT EXISTS
    (SELECT FROM p2party_ledger.protocol_upgrade WHERE singleton AND payout_height<=NEW.height) THEN
    RAISE EXCEPTION 'Payouts are disabled at this height' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER enforce_payout_height BEFORE INSERT ON p2party_ledger.transfers
  FOR EACH ROW EXECUTE FUNCTION p2party_ledger.check_payout_height();

CREATE TABLE IF NOT EXISTS p2party_ledger.suite_retirements (
  suite smallint PRIMARY KEY CHECK (suite IN (1,2,3,4)),
  receive_from bigint NOT NULL CHECK (receive_from > 0),
  spend_from bigint CHECK (spend_from >= receive_from)
);
