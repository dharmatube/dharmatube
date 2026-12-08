-- Passes and invitations (src/passes/): more AI answers a day for a signed-in person, from a code the site's operator hands out
-- (a gift to friends and family, or one code for a monastery or organisation and its members) or from an invitation (a
-- friend who joins through someone's link: both get a few days). Nothing is sold. The numbers (answers a day, days,
-- caps) are in src/passes/tiers.ts, not here.
-- Every query goes by a primary key or an index (src/passes/db.ts; EXPLAIN QUERY PLAN of each in
-- src/passes/passes.test.mjs). Times are milliseconds since 1970.

-- Codes the operator creates (POST /admin/passes, site/scripts/passes.mjs). code = the normalized form: upper case, no
-- dashes ("DT-K7QM-3XRP" is DTK7QM3XRP; a vanity code such as an organisation's short name is kept as given, upper
-- case). kind 'friend' | 'org'. org_name: shown to its members ("from <name>") and in the admin list; null for a gift.
-- days: how long a pass from it lasts from the day it is used. max_redemptions: accounts that may hold a pass from it
-- (counted from passes, below). expires_at: the code cannot be used after it (null = no end). revoked_at: the code is
-- ended; its passes end with it.
CREATE TABLE pass_codes (
  code TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  label TEXT,
  org_name TEXT,
  days INTEGER NOT NULL,
  max_redemptions INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER
) WITHOUT ROWID;

-- The passes a person holds, one row per person and source. source = the code (pass_codes.code) or 'ref' (the trial
-- days from invitations, which stack on one row). tier 'trial' | 'friend' | 'org'. The highest live tier applies.
CREATE TABLE passes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  tier TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, source)
) WITHOUT ROWID;
-- a code's members: how many hold a pass from it (the cap at redemption, the admin list), revoke and extend
CREATE INDEX passes_source ON passes(source, user_id);
-- the daily digest: passes live now, by tier, and codes used yesterday (index ranges, never a scan)
CREATE INDEX passes_ends ON passes(ends_at);
CREATE INDEX passes_created ON passes(created_at);

-- Each person's own invitation: one code per account, made the first time the account page asks for it. joined = friends
-- who joined through it and were counted (capped in tiers.ts; it never goes down, so a friend's account deleted and made
-- again does not count twice).
CREATE TABLE invites (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code TEXT NOT NULL UNIQUE,
  joined INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;

-- Who joined through whose invitation: account IDs only, one row per invited account (it can be invited once).
CREATE TABLE referrals (
  invitee_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  inviter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX referrals_inviter ON referrals(inviter_id, invitee_id);

-- Use per code per ET day, as totals with nothing about who asked: n = answers given on a pass from that source,
-- tokens = their tokens. source as in passes ('ref' = every invitation pass together). For the admin list and the
-- digest; what an organisation may be told is its member count and these totals.
CREATE TABLE pass_usage (
  source TEXT NOT NULL,
  day TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (source, day)
) WITHOUT ROWID;
