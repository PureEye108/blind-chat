-- Encrypted contact list. The blob is sealed on the user's device with a key made from
-- their password; the server can't read it.
CREATE TABLE IF NOT EXISTS vaults (
  username   TEXT PRIMARY KEY,
  blob       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
