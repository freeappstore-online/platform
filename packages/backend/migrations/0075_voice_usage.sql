-- First-party spoken replies: quota/lease metadata only, never text or audio.
CREATE TABLE IF NOT EXISTS voice_usage (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  characters INTEGER NOT NULL,
  calls INTEGER NOT NULL,
  minute INTEGER NOT NULL,
  minute_calls INTEGER NOT NULL,
  active_id TEXT,
  active_until INTEGER NOT NULL DEFAULT 0
);
