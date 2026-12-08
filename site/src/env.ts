import type { Lang, T } from './i18n'

export type Bindings = {
  DB: D1Database
  SUBS: R2Bucket
  RL: KVNamespace
  /** Page data shared by every visitor (home shelves, large entities, lists, searches), served stale-while-revalidate
   *  (src/lib/kv-swr.ts, pageData() in src/index.tsx). Data only, never HTML. Missing -> every page reads D1 directly. */
  PAGE_DATA?: KVNamespace
  ASSETS: Fetcher
  PAGE_DATA_KV?: string // on (default) | off: read D1 directly, as before (kill switch, and the byte-for-byte check) | all: also keep small entities (test aid)
  DB_READ_REPLICAS?: string // "1": requests read D1 through a session, so a read replica can answer (ai/worker.ts). Needs read replication enabled on the database
  TURNSTILE_SITE_KEY?: string
  TURNSTILE_SECRET?: string // secret; unset locally => verification skipped
  CONTACT_EMAIL?: string // shown on /privacy and /terms (YouTube API Services policies); unset => no address is promised
  OPERATOR_IDENTITY?: string // who runs the site, shown on /privacy and /terms when set (owner supplies it); unset => not shown
  REPO_URL?: string // the public source repository, https (lib/repo.ts): footer, /about, /agents, llms.txt, security.txt; "" = not public, nothing shown
  SITE_ORIGIN?: string // the site's one address ("https://dharmatube.tv"): every absolute URL comes from it (lib/origin.ts); GET/HEAD of pages on any other host answer 301 there (lib/https.ts); "" = off
  // per-visitor limits on what misses the edge cache (src/lib/rate.ts): the Workers Rate Limiting binding and its vars
  RATE?: import('./lib/rate').RateBinding
  RATE_SEARCH_PER_MIN?: string // new searches per visitor per minute (default 60); "0" = not limited
  RATE_HEAVY_PER_MIN?: string // /api/foryou, filtered list and entity pages (default 60)
  RATE_PAGES_PER_MIN?: string // everything else that misses the edge cache (default 180)
  RATE_BOT_PER_MIN?: string // uncached pages a minute for one named crawler, all its addresses together (default 20)
  RATE_BEACON_PER_MIN?: string // POST /api/b beacons per visitor per minute (default 30; over it dropped with 204)
  BEHAVIOR_LOG?: string // on (default) | off: the anonymous usage statistics (lib/behavior.ts); off = /api/b drops, pages load no beacon
  SITE_D1_UNITS_PER_MIN?: string // site-wide budget for requests that reach D1 (src/lib/guard.ts; default 240, "0" = none)
  AI_PER_IP_DAILY?: string
  AI_GLOBAL_DAILY?: string
  // the AI's entrances (ai/entry.ts): "1" on, "preview" = only in a browser that opened a page with ?ai_preview=1, "0" or unset off
  AI_COMPANION?: string // the watch page's ready questions about the talk (the strip that replaces "Ask about this video")
  AI_FLOAT?: string // the round Ask button on every page but /ask, with questions about where the visitor is
  // accounts (src/account/): their own D1 database, the mail binding, the HMAC key and the switch
  USERS?: D1Database // binding USERS (migrations-users/); missing = no accounts at all
  MAIL?: SendEmail // Cloudflare Email Service send binding (wrangler.jsonc send_email); missing = no sign-in mail
  MAIL_FROM?: string // the sender, on the onboarded domain (default noreply@dharmatube.tv)
  AUTH_SECRET?: string // secret, 32+ random bytes: keys the HMAC of sign-in codes (wrangler secret put AUTH_SECRET)
  ACCOUNTS_OPEN?: string // "1" = accounts are shown to visitors (needs USERS); anything else = no entry anywhere
  AUTH_MAIL_DAILY_MAX?: string // sign-in mails a UTC day for the whole site (default 2000)
  LEARN_DAILY_COURSES?: string // new /learn courses a day, site-wide (default 300; learn/router.tsx)
  AI_SIGNED_IN_FACTOR?: string // a signed-in person's daily AI limits = the per-visitor ones times this (default 2; ai/guard.ts)
  // passes and invitations (src/passes/): the switch and the pass holders' own daily token budget
  PASSES_OPEN?: string // "1" on, "preview" = only for a browser that opened a page with ?pass_preview=1, anything else off
  PASS_DAILY_TOKEN_BUDGET?: string // tokens a day for everyone on a pass together (default 3000000; passes/tiers.ts)
  // agent access (src/access/): the MCP server at /mcp, the JSON API at /api/v1 and the /agents page
  AGENT_ACCESS?: string // "1" = on; anything else (default "0") = those addresses answer as before (404) and /llms.txt is the file
  AGENT_LIMIT_IP_DAY?: string // tool calls per IP (IPv6 per /64) per ET day (default 500; access/limits.ts)
  AGENT_LIMIT_IP_MINUTE?: string // tool calls per IP per minute (default 20)
  AGENT_LIMIT_GLOBAL_DAY?: string // tool calls a day for everyone together (default 10000)
  AGENT_PATHS_DAY?: string // new study plans (learning_path) built from D1 a day for everyone together (default 200; "0" = none)
}

export type Variables = {
  lang: Lang
  dir: 'ltr' | 'rtl'
  t: T
  /** Admits this request's D1 work now (src/lib/guard.ts): for a route that must know before it starts. Set for every
   *  request the per-visitor limits count. */
  admit?: () => Promise<void>
  /** The signed-in person of this request, read once (account/session.ts currentAccount); null = nobody. */
  account?: import('./account/session').Account | null
}

export type AppEnv = { Bindings: Bindings; Variables: Variables }
