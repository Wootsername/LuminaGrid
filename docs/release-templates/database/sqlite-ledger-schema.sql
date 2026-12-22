-- LuminaGrid Local SQLite Receipt & Replay Protection Ledger Schema (Reference Only)
-- Live production ledgers are NEVER committed or distributed in submission archives.

CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  sid TEXT NOT NULL UNIQUE,
  logical_node TEXT NOT NULL,
  key_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  active INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS requests (
  device_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  sid TEXT NOT NULL,
  reading_id TEXT NOT NULL,
  state TEXT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (device_id, request_id)
);

CREATE TABLE IF NOT EXISTS nonces (
  device_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, nonce)
);

CREATE TABLE IF NOT EXISTS phase60_receipts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  sid TEXT NOT NULL,
  request_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  worker TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stage10_runs (
  id TEXT PRIMARY KEY,
  started INTEGER NOT NULL,
  stopped INTEGER,
  emergency INTEGER
);

CREATE TABLE IF NOT EXISTS stage10_progress (
  seq INTEGER PRIMARY KEY REFERENCES phase60_receipts(seq),
  sent INTEGER NOT NULL DEFAULT 0,
  plan TEXT,
  proof TEXT
);

CREATE TABLE IF NOT EXISTS stage10_halts (
  run_id TEXT NOT NULL,
  sid TEXT NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY (run_id, sid)
);

CREATE TABLE IF NOT EXISTS stage10_history (
  source TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS stage10_seen (
  kind TEXT NOT NULL,
  owner TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (kind, owner, value)
);
