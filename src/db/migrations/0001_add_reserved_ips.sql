CREATE TABLE reserved_ips (
  id TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL,
  region TEXT NOT NULL,
  ip TEXT NOT NULL,
  label TEXT,
  attached_to TEXT,
  status TEXT NOT NULL,
  project TEXT,
  environment TEXT,
  created_at INTEGER DEFAULT (strftime('%s','now')),
  allocated_at INTEGER,
  released_at INTEGER,
  manual_registration INTEGER DEFAULT 0,
  metadata TEXT
); 