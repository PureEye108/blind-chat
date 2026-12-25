-- Guests: people who chat without an account. A row lives only while the guest
-- session is open (at most 12 hours) and is deleted when they leave.
CREATE TABLE IF NOT EXISTS guests (
  name TEXT PRIMARY KEY,          -- "~" + the name they picked or were given
  ip_key TEXT NOT NULL,           -- keyed hash of the network address, never the address
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS guests_created ON guests(created_at);
-- A reported guest's network can't start a new guest session for a while.
CREATE TABLE IF NOT EXISTS guest_bans (
  ip_key TEXT PRIMARY KEY,
  until INTEGER NOT NULL
);
