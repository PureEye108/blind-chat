-- Offline messages (opt-in). The server stores only sealed bytes it can't open.
ALTER TABLE users ADD COLUMN mailbox_on INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN mailbox_days INTEGER NOT NULL DEFAULT 7;
ALTER TABLE users ADD COLUMN mailbox_daily INTEGER NOT NULL DEFAULT 50;
ALTER TABLE users ADD COLUMN mailbox_pub TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS mail (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  to_user    TEXT NOT NULL,
  from_user  TEXT NOT NULL,
  blob       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mail_to ON mail(to_user, created_at);
CREATE INDEX IF NOT EXISTS mail_exp ON mail(expires_at);
