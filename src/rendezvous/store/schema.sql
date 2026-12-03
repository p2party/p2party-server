CREATE TABLE IF NOT EXISTS p2party_store.chain (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  origin text NOT NULL,
  generation date NOT NULL,
  descriptor_hash bytea NOT NULL CHECK(octet_length(descriptor_hash) = 32),
  seed_fingerprint bytea NOT NULL UNIQUE CHECK(octet_length(seed_fingerprint) = 64),
  profile_hash text NOT NULL,
  start_window numeric(20,0) NOT NULL CHECK(start_window BETWEEN 0 AND 18446744073709551615),
  source_digest bytea CHECK(octet_length(source_digest) = 64),
  UNIQUE(origin,generation)
);
CREATE TABLE IF NOT EXISTS p2party_store.window (
  chain bigint REFERENCES p2party_store.chain ON DELETE CASCADE,
  win numeric(20,0) CHECK(win BETWEEN 0 AND 18446744073709551615),
  finalized boolean NOT NULL,
  state bytea NOT NULL,
  PRIMARY KEY(chain,win)
);
CREATE TABLE IF NOT EXISTS p2party_store.open_slot (
  chain bigint, win numeric(20,0), slot text, hash bytea NOT NULL CHECK(octet_length(hash)=32), object bytea NOT NULL,
  PRIMARY KEY(chain,win,slot), FOREIGN KEY(chain,win) REFERENCES p2party_store.window ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS p2party_store.chunk_response (
  chain bigint, win numeric(20,0), size_class integer, chunk_index numeric(20,0), body bytea NOT NULL,
  PRIMARY KEY(chain,win,size_class,chunk_index), FOREIGN KEY(chain,win) REFERENCES p2party_store.window ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS p2party_store.checkpoint_response (
  chain bigint, win numeric(20,0), descriptor_hash bytea NOT NULL, body bytea NOT NULL,
  PRIMARY KEY(chain,win), FOREIGN KEY(chain,win) REFERENCES p2party_store.window ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS p2party_store.witness_window (
  chain bigint REFERENCES p2party_store.chain ON DELETE CASCADE, win numeric(20,0) CHECK(win BETWEEN 0 AND 18446744073709551615), records integer NOT NULL CHECK(records >= 0), PRIMARY KEY(chain,win)
);
CREATE TABLE IF NOT EXISTS p2party_store.witness (
  chain bigint, win numeric(20,0), arrival bigint GENERATED ALWAYS AS IDENTITY, record bytea NOT NULL,
  PRIMARY KEY(chain,win,record), FOREIGN KEY(chain,win) REFERENCES p2party_store.witness_window ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS p2party_store_witness_order ON p2party_store.witness(chain,win,arrival);
CREATE TABLE IF NOT EXISTS p2party_store.witness_quota (
  chain bigint, win numeric(20,0), quota_key bytea CHECK(octet_length(quota_key)=32), records integer NOT NULL CHECK(records > 0),
  PRIMARY KEY(chain,win,quota_key), FOREIGN KEY(chain,win) REFERENCES p2party_store.witness_window ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS p2party_store.import_meta (
  chain bigint REFERENCES p2party_store.chain ON DELETE CASCADE,
  key text, value text NOT NULL, PRIMARY KEY(chain,key)
);
