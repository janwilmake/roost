-- The Roost connector for claude.ai (src/mcp.js): OAuth clients, sign-ins, tokens, and the tile updates that wait
-- for the Mac. Request ids, codes and tokens are stored as SHA-256 hashes.
CREATE TABLE mcp_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- A sign-in: user_id is set when someone approves it in Roost, code_hash when the browser comes back for the code.
CREATE TABLE mcp_requests (
  id_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  state TEXT,
  challenge TEXT NOT NULL,
  user_id TEXT,
  code_hash TEXT UNIQUE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX mcp_requests_expires ON mcp_requests (expires_at);

-- kind: access | refresh.
CREATE TABLE mcp_tokens (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX mcp_tokens_expires ON mcp_tokens (expires_at);

-- The latest update of a session's tile, field by field, until the Mac picks it up; 24 hours at most. NULL: not
-- set. '' in photo, color or notes: remove it. Not end-to-end encrypted.
CREATE TABLE mcp_tiles (
  user_id TEXT NOT NULL,
  session TEXT NOT NULL,
  title TEXT,
  emoji TEXT,
  photo TEXT,
  color TEXT,
  notes TEXT,
  seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, session)
);
CREATE INDEX mcp_tiles_updated ON mcp_tiles (updated_at);
INSERT INTO counters (name, value) VALUES ('tiles', 0);
