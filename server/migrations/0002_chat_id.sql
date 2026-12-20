-- Shareable Chat IDs: a random code (e.g. K7Q2-9DXM) separate from the private username.
-- Users can change it at any time, and can turn off requests by ID.
ALTER TABLE users ADD COLUMN chat_id TEXT;
ALTER TABLE users ADD COLUMN allow_id_requests INTEGER NOT NULL DEFAULT 1;
CREATE UNIQUE INDEX IF NOT EXISTS users_chat_id ON users(chat_id);
