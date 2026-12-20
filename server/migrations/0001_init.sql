-- Blind Chat database. Deliberately tiny: no passwords, emails, phones, birth dates or messages.
CREATE TABLE IF NOT EXISTS users (
  username   TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,          -- Ed25519 public login key (base64)
  created_at INTEGER NOT NULL,       -- unix seconds
  banned     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS reports (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  reporter   TEXT NOT NULL,
  reported   TEXT NOT NULL,
  mode       TEXT NOT NULL,
  reason     TEXT NOT NULL,
  note       TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  reviewed   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS reports_reported ON reports(reported, created_at);
CREATE TABLE IF NOT EXISTS blocks (
  blocker    TEXT NOT NULL,
  blocked    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (blocker, blocked)
);
-- Sign-up rate limit: keyed by a keyed hash of the IP and the hour. Rows older than 2 hours are deleted.
CREATE TABLE IF NOT EXISTS signup_limits (
  bucket     TEXT PRIMARY KEY,
  count      INTEGER NOT NULL,
  hour       INTEGER NOT NULL
);
