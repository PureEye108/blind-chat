-- Security hardening.
-- Session counter: "log out everywhere" raises it and cancels every older token.
ALTER TABLE users ADD COLUMN sess_epoch INTEGER NOT NULL DEFAULT 0;
-- Rate limits and used login challenges. `key` is a keyed hash: no IP address,
-- username or challenge is stored. Rows are deleted after `exp` (unix seconds).
CREATE TABLE IF NOT EXISTS rate_limits (
  key   TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  exp   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_limits_exp ON rate_limits(exp);
