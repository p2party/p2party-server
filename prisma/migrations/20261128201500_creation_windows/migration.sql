CREATE TABLE "CreationWindow" (
  kind varchar(16) NOT NULL,
  minute timestamptz NOT NULL,
  count integer NOT NULL CHECK (count > 0),
  PRIMARY KEY (kind, minute)
);
