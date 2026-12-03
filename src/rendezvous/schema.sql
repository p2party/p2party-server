CREATE TABLE IF NOT EXISTS p2party_rendezvous.receivers (
  commitment bytea PRIMARY KEY CHECK (octet_length(commitment)=64),
  suite smallint NOT NULL
);
CREATE TABLE IF NOT EXISTS p2party_rendezvous.bookings (
  id bytea PRIMARY KEY CHECK(octet_length(id)=32),
  price smallint NOT NULL CHECK(price IN (0,1)),
  recipient bytea UNIQUE REFERENCES p2party_rendezvous.receivers(commitment),
  booked_at timestamptz NOT NULL DEFAULT now(),
  admitted_at timestamptz,
  used boolean NOT NULL DEFAULT false,
  CHECK ((price=0)=(recipient IS NULL))
);
ALTER TABLE p2party_rendezvous.bookings ADD COLUMN IF NOT EXISTS group_claim bytea CHECK(octet_length(group_claim)=32);
ALTER TABLE p2party_rendezvous.bookings ADD COLUMN IF NOT EXISTS group_done boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS bookings_quoted ON p2party_rendezvous.bookings(booked_at) WHERE price>0;
CREATE TABLE IF NOT EXISTS p2party_rendezvous.seats (
  id bytea PRIMARY KEY,
  booking bytea NOT NULL REFERENCES p2party_rendezvous.bookings(id),
  start_by timestamptz NOT NULL,
  ends_at timestamptz,
  CHECK(octet_length(id)=32)
);
ALTER TABLE p2party_rendezvous.seats ADD COLUMN IF NOT EXISTS ready_at timestamptz;
CREATE INDEX IF NOT EXISTS seats_start_by ON p2party_rendezvous.seats(start_by);
CREATE TABLE IF NOT EXISTS p2party_rendezvous.tickets (
  id bytea PRIMARY KEY CHECK(octet_length(id)=32),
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
