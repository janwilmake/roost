-- Roost cloud: accounts, circles and what each circle shares. Every `data` column holds text that the members
-- encrypted with the circle's key; the server cannot read it.
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  bot INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE circles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- role: admin | member. permission: watch | takeover.
CREATE TABLE members (
  circle_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  permission TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (circle_id, user_id)
);
CREATE INDEX members_user ON members (user_id);

CREATE TABLE invites (
  token_hash TEXT PRIMARY KEY,
  circle_id TEXT NOT NULL,
  permission TEXT NOT NULL,
  created_by TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- kind: session | topic | layout. A row with data NULL is a removal that the members still have to see.
CREATE TABLE items (
  circle_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  data TEXT,
  seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (circle_id, kind, id)
);
CREATE INDEX items_seq ON items (circle_id, seq);

CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
INSERT INTO counters (name, value) VALUES ('seq', 0);

-- state: requested (the taker asked) | ready (a snapshot waits for the taker). stale: the owner was offline.
CREATE TABLE handoffs (
  circle_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  from_user TEXT NOT NULL,
  to_user TEXT NOT NULL,
  state TEXT NOT NULL,
  offered INTEGER NOT NULL DEFAULT 0,
  stale INTEGER NOT NULL DEFAULT 0,
  requested_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (circle_id, session_id)
);

CREATE TABLE snapshots (
  circle_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  size INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (circle_id, session_id)
);

CREATE TABLE transcripts (
  circle_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (circle_id, session_id, n)
);

CREATE TABLE suggestions (
  id TEXT PRIMARY KEY,
  circle_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  from_user TEXT NOT NULL,
  to_user TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX suggestions_to ON suggestions (to_user);
