CREATE TABLE IF NOT EXISTS p2party_rendezvous.receivers (
  commitment bytea PRIMARY KEY CHECK (octet_length(commitment)=64),
  suite smallint NOT NULL
);
CREATE TABLE IF NOT EXISTS p2party_rendezvous.bookings (
  id bytea PRIMARY KEY CHECK(octet_length(id) IN (32,64)),
  price smallint NOT NULL CHECK(price IN (0,1)),
  recipient bytea UNIQUE REFERENCES p2party_rendezvous.receivers(commitment),
  booked_at timestamptz NOT NULL DEFAULT now(),
  admitted_at timestamptz,
  used boolean NOT NULL DEFAULT false,
  CHECK ((price=0)=(recipient IS NULL))
);
ALTER TABLE p2party_rendezvous.bookings ADD COLUMN IF NOT EXISTS group_claim bytea CHECK(octet_length(group_claim) IN (32,64));
ALTER TABLE p2party_rendezvous.bookings ADD COLUMN IF NOT EXISTS group_done boolean NOT NULL DEFAULT false;
ALTER TABLE p2party_rendezvous.bookings ADD COLUMN IF NOT EXISTS split_role text
  CHECK (split_role IS NULL OR (split_role IN ('primary','secondary') AND price=0 AND group_claim IS NOT NULL));
CREATE INDEX IF NOT EXISTS sponsored_bookings_age ON p2party_rendezvous.bookings(booked_at) WHERE price=0;
DROP INDEX IF EXISTS p2party_rendezvous.split_bookings_age;
CREATE INDEX IF NOT EXISTS bookings_quoted ON p2party_rendezvous.bookings(booked_at) WHERE price>0;
CREATE TABLE IF NOT EXISTS p2party_rendezvous.seats (
  id bytea PRIMARY KEY,
  booking bytea NOT NULL REFERENCES p2party_rendezvous.bookings(id),
  start_by timestamptz NOT NULL,
  ends_at timestamptz,
  CHECK(octet_length(id) IN (32,64))
);
ALTER TABLE p2party_rendezvous.seats ADD COLUMN IF NOT EXISTS ready_at timestamptz;
CREATE INDEX IF NOT EXISTS seats_start_by ON p2party_rendezvous.seats(start_by);
CREATE TABLE IF NOT EXISTS p2party_rendezvous.tickets (
  id bytea PRIMARY KEY CHECK(octet_length(id) IN (32,64)),
  seat bytea NOT NULL REFERENCES p2party_rendezvous.seats(id) ON DELETE CASCADE,
  store smallint NOT NULL CHECK(store IN (0,1)),
  remaining integer NOT NULL CHECK(remaining>=0),
  requests integer NOT NULL CHECK(requests>=0),
  UNIQUE (seat,store)
);
CREATE TABLE IF NOT EXISTS p2party_rendezvous.admission_key (
  singleton boolean PRIMARY KEY CHECK (singleton),
  secret bytea NOT NULL CHECK(octet_length(secret)=64)
);

-- Each host has its own public cursor, even when two hosts share a database.
-- Expiring the last row in a feed must never reset the cursor.
CREATE TABLE IF NOT EXISTS p2party_rendezvous.text_v1_head (
  store text PRIMARY KEY,
  position bigint NOT NULL CHECK(position > 0),
  records integer NOT NULL DEFAULT 0 CHECK(records BETWEEN 0 AND 16384),
  bytes integer NOT NULL DEFAULT 0 CHECK(bytes BETWEEN 0 AND 134217728)
);
CREATE TABLE IF NOT EXISTS p2party_rendezvous.text_v1 (
  store text NOT NULL,
  position bigint NOT NULL CHECK(position > 0),
  expires_at timestamptz NOT NULL,
  body bytea NOT NULL CHECK(octet_length(body) BETWEEN 29 AND 524288),
  PRIMARY KEY(store,position)
);
CREATE UNIQUE INDEX IF NOT EXISTS text_v1_duplicates ON p2party_rendezvous.text_v1(store,sha512(body));
CREATE INDEX IF NOT EXISTS text_v1_expiry ON p2party_rendezvous.text_v1(expires_at);
CREATE INDEX IF NOT EXISTS text_v1_commitment ON p2party_rendezvous.text_v1(store,substring(body,1,32));

-- Acknowledgments can arrive in any order, so they need their own cursor.
ALTER TABLE p2party_rendezvous.text_v1_head
  ADD COLUMN IF NOT EXISTS cleared bigint NOT NULL DEFAULT 0 CHECK(cleared >= 0);
CREATE TABLE IF NOT EXISTS p2party_rendezvous.text_v1_cleared (
  store text NOT NULL,
  position bigint NOT NULL CHECK(position > 0),
  expires_at timestamptz NOT NULL,
  commitment bytea NOT NULL CHECK(octet_length(commitment)=32),
  PRIMARY KEY(store,position),
  UNIQUE(store,commitment)
);
CREATE INDEX IF NOT EXISTS text_v1_cleared_expiry ON p2party_rendezvous.text_v1_cleared(expires_at);

-- The original one-minute write budget survives delivery. No message handle.
CREATE TABLE IF NOT EXISTS p2party_rendezvous.text_v1_recent (
  store text NOT NULL,
  expires_at timestamptz NOT NULL,
  bytes integer NOT NULL CHECK(bytes BETWEEN 29 AND 524288)
);
CREATE INDEX IF NOT EXISTS text_v1_recent_expiry ON p2party_rendezvous.text_v1_recent(expires_at);

-- Historical 32-byte rows retain their database references. Only 64-byte
-- identifiers can be looked up by active workers.
DO $$
DECLARE rule record;
BEGIN
  FOR rule IN SELECT * FROM (VALUES
    ('bookings','id','bookings_id_check'),
    ('bookings','group_claim','bookings_group_claim_check'),
    ('seats','id','seats_id_check'),
    ('tickets','id','tickets_id_check')
  ) AS fields(relation,field,old_constraint) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=format('p2party_rendezvous.%I',rule.relation)::regclass AND conname=rule.old_constraint || '_versions') THEN
      EXECUTE format('ALTER TABLE p2party_rendezvous.%I DROP CONSTRAINT IF EXISTS %I, ADD CONSTRAINT %I CHECK(octet_length(%I) IN (32,64))',rule.relation,rule.old_constraint,rule.old_constraint || '_versions',rule.field);
    END IF;
  END LOOP;
END $$;

-- A relay belonging to this introduction operator can verify the supplied seat.
-- FOR SHARE serializes grant redemption with seat expiry in the same transaction.
CREATE OR REPLACE FUNCTION p2party_rendezvous.active_primary_relay_seat(candidate bytea)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM p2party_rendezvous.seats AS seat
    JOIN p2party_rendezvous.bookings AS booking ON booking.id=seat.booking
    WHERE seat.id=candidate AND seat.ends_at>clock_timestamp()
      AND booking.split_role IS DISTINCT FROM 'secondary' FOR SHARE OF seat
  );
$$;
REVOKE ALL ON FUNCTION p2party_rendezvous.active_primary_relay_seat(bytea) FROM PUBLIC;
