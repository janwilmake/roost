-- The Roost connector for claude.ai (src/mcp.js): OAuth clients, sign-ins, tokens, and the tile updates that wait
-- for the Mac. Request ids, approval secrets, codes and tokens are stored as SHA-256 hashes.
-- used_at: when the client first got a token. A client that got none in 24 hours is dropped.
CREATE TABLE mcp_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX mcp_clients_created ON mcp_clients (created_at);

-- A sign-in: user_id and secret_hash are set when someone approves it in Roost, code_hash when the browser comes
-- back with the secret for the code, redeemed_at when the app uses the code (the row goes once its tokens exist).
-- browser_hash: the cookie of the browser that started it, which continue requires.
CREATE TABLE mcp_requests (
  id_hash TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  state TEXT,
  challenge TEXT NOT NULL,
  user_id TEXT,
  secret_hash TEXT,
  code_hash TEXT UNIQUE,
  redeemed_at INTEGER,
  expires_at INTEGER NOT NULL
);
CREATE INDEX mcp_requests_expires ON mcp_requests (expires_at);
CREATE INDEX mcp_requests_user ON mcp_requests (user_id);

-- kind: access | refresh. family: the sign-in the token comes from; a reused refresh token ends the whole family,
-- and every refresh token of a family expires 90 days after its sign-in. used_at: when a refresh token was used;
-- within 60 seconds after that it works once more (grace_used).
CREATE TABLE mcp_tokens (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  family TEXT NOT NULL,
  used_at INTEGER,
  grace_used INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE INDEX mcp_tokens_expires ON mcp_tokens (expires_at);
CREATE INDEX mcp_tokens_user ON mcp_tokens (user_id);
CREATE INDEX mcp_tokens_family ON mcp_tokens (family);

-- The latest update of a session's tile, field by field, until the Mac picks it up; 24 hours and 500 rows per user
-- at most. Each field holds its value as JSON: NULL is not set, 'null' removes it. Not end-to-end encrypted.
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
CREATE INDEX mcp_tiles_user_seq ON mcp_tiles (user_id, seq);
INSERT INTO counters (name, value) VALUES ('tiles', 0);
