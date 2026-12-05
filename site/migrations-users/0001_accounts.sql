-- Accounts (src/account/): a database of its own (binding USERS, `wrangler d1 create dharmatube-users`), apart from the
-- content database (DB), which holds the library, runs one query at a time and has little headroom. Nothing here is
-- YouTube API data: an account holds the person's address, their sessions, and their own lists (video ids, the keys of
-- what they follow, positions they reached), never titles, descriptions or thumbnails.
-- Every query goes by a primary key or a unique index (src/account/db.ts, auth.ts; EXPLAIN QUERY PLAN of each in
-- src/account/account.test.mjs). Times are milliseconds since 1970.

-- One row per person. The address is stored lower-cased; the id is random (it says nothing about order or count).
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  locale TEXT
);

-- Signed-in browsers. Only the SHA-256 of the cookie's random id is stored, never the id itself.
CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
-- all sessions of one person (sign-out everywhere, account deletion, expired ones at sign-in) by the index's prefix
CREATE UNIQUE INDEX sessions_user ON sessions(user_id, id_hash);

-- The synced lists, one row per person and kind: later, history, signals, follows, lang, prefs (src/account/sync.ts).
-- data = the kind's JSON as the browser keeps it (checked and capped); last write wins per kind.
CREATE TABLE user_state (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind)
) WITHOUT ROWID;

-- Progress through a learning path (/learn, not built yet): one row per person, path and step. path = the path's slug,
-- item = the step (a video id, or a lesson's own id); state = 'started' | 'done'; pos = seconds reached in the step's
-- video. Here now so that /learn can attach progress to the account without a migration that rewrites anything.
CREATE TABLE learn_progress (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  item TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'started',
  pos REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, path, item)
) WITHOUT ROWID;

-- Sign-in codes and limits: every try and every count is one atomic statement on the one primary (src/account/auth.ts).
-- One live code per address. h / k = HMAC of the code / of the link token (AUTH_SECRET, salt s, the address); the code
-- itself is never stored. A try is counted (tries + 1, only while tries < 5 and exp is ahead) before any comparison; the
-- right code is used by deleting the row, and a sign-in happens only when that delete removed it.
CREATE TABLE auth_codes (
  email_hash TEXT PRIMARY KEY,
  h TEXT NOT NULL,
  k TEXT NOT NULL,
  s TEXT NOT NULL,
  lang TEXT,
  exp INTEGER NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
-- the cron deletes expired codes in small batches (src/account/auth.ts sweepAuth)
CREATE INDEX auth_codes_exp ON auth_codes(exp);

-- Counters with a fixed window: one row per subject, counted by an upsert that returns the new count. key = what is counted
-- and for whom (code requests per address per hour and per day, per IP per hour; verify tries per IP per hour; new accounts
-- per IP per day; list saves per account per minute; sign-in mails per day); win = the window's number; exp = its end.
CREATE TABLE auth_limits (
  key TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  win INTEGER NOT NULL,
  exp INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX auth_limits_exp ON auth_limits(exp);
