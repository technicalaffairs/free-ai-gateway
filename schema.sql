-- Bala Code | Free AI Gateway: database schema
-- Run once in the Cloudflare D1 console (D1 > your database > Console), paste everything and press Execute.
-- (The Worker also creates the project/media tables by itself if they are missing, so running all of it is safe.)

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  provider TEXT,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages (session, id);

CREATE TABLE IF NOT EXISTS usage (
  day TEXT NOT NULL,
  provider TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, provider)
);

CREATE TABLE IF NOT EXISTS cooldown (
  provider TEXT PRIMARY KEY,
  until INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT, created INTEGER, updated INTEGER);
CREATE TABLE IF NOT EXISTS blobs (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, mid INTEGER, data TEXT, ts INTEGER);
CREATE TABLE IF NOT EXISTS summaries (project TEXT PRIMARY KEY, text TEXT, upto INTEGER, ts INTEGER);
CREATE INDEX IF NOT EXISTS blobs_mid ON blobs (mid);
CREATE INDEX IF NOT EXISTS blobs_project ON blobs (project);
CREATE TABLE IF NOT EXISTS media (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, mid INTEGER, key TEXT, type TEXT, ts INTEGER);
CREATE INDEX IF NOT EXISTS media_mid ON media (mid);
CREATE INDEX IF NOT EXISTS media_project ON media (project);
