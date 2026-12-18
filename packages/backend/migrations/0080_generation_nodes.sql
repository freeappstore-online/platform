-- Account-owned generation workers (#1075). Credentials remain in native_devices.
CREATE TABLE generation_nodes (
  device_id TEXT PRIMARY KEY REFERENCES native_devices(id) ON DELETE CASCADE,
  policy TEXT NOT NULL,
  report TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
