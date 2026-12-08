// Worker entry (wrangler.jsonc "main"): the Hono app for requests + the cron for the home page's data and the embedding job.
// index.tsx stays a plain Hono app (default export); this file only adds `scheduled` and the read-replica session.
// Cron: "*/5 * * * *" in wrangler.jsonc (commented out until it is enabled). Each run counts the videos
// per content type once per export (index.tsx refreshTypeCounts, a KV read otherwise), stores the home page's data in KV
// (index.tsx refreshHome) and embeds up to AI_EMBED_CRON_N videos (default 2000) under the daily cap
// AI_EMBED_DAILY_MAX; without the VEC and AI bindings the embedding part logs "unconfigured" and returns without any call.
// At minute 0 of each hour the run also checks the site's health and alerts the owner (lib/health.ts, lib/notify.ts);
// With INGEST_ENABLED "1" each run is also one pass of the daily ingest (src/ingest/ingest.ts; docs/RUNBOOK.md#ingest).
// every request flushes the overload minutes it saw (lib/busy.ts: at most one KV write per minute per isolate).
// Local test: npx wrangler dev --test-scheduled, then curl "http://127.0.0.1:8787/__scheduled?cron=*/5+*+*+*+*"
import app, { refreshHome, refreshTypeCounts } from '../index'
import { flushBusy } from '../lib/busy'
import { appRenderer, hourlyHealth, setAppFetch, siteOrigin, type HealthEnv } from '../lib/health'
import { sitemapStep } from '../lib/sitemap'
import { scheduledIngest, type IngestEnv } from '../ingest/ingest'
import { scheduledEmbed } from './embed'
import { sweepAuth } from '../account/auth'
import { pruneBehavior, pruneDue } from '../lib/behavior'
import { accessOn } from '../access/switch'
import { repoUrl } from '../lib/repo'
import type { AiBindings } from './types'

/**
 * D1 read replication (DB_READ_REPLICAS "1"; the database must have read replication enabled). Without a session every
 * query goes to the primary, one instance that runs one query at a time. With one, reads go to the nearest replica
 * (one per region, each with its own capacity) and writes are still forwarded to the primary. A replica can be a
 * moment behind the primary: fine for pages. Admin routes and the cron keep the primary (they read what they just
 * wrote). The session is made per request and never kept.
 */
export function forRequest(req: Request, env: AiBindings): AiBindings {
  if ((env.DB_READ_REPLICAS ?? '').trim() !== '1') return env
  const db = env.DB as D1Database & { withSession?: (constraint?: string) => unknown }
  if (typeof db.withSession !== 'function' || new URL(req.url).pathname.startsWith('/admin/')) return env
  return { ...env, DB: db.withSession('first-unconstrained') as unknown as D1Database }
}

/**
 * The embedding job, only when a video waits for its vector. The backfill is done (11-26: 1,601,955 vectors, 0
 * pending), yet every run cost 3 KV reads, 2 KV writes (its lock) and a walk of all 3,704 channels (selectTodo),
 * 288 times a day (finding B10). The partial index idx_videos_embed_todo holds exactly the videos with embedded_at
 * NULL, so one probe of it (LIMIT 1: an empty index reads no row) says whether there is anything to do. A new video
 * arrives with embedded_at NULL (pipeline/export_d1.py, a future ingest), lands in that index and is picked up by the
 * next run as before. A failed probe runs the job anyway (it has its own lock and caps).
 */
export async function embedIfPending(env: AiBindings, run: (env: AiBindings) => Promise<void> = scheduledEmbed): Promise<'ran' | 'idle'> {
  const pending = await env.DB.prepare(`SELECT 1 AS x FROM videos INDEXED BY idx_videos_embed_todo WHERE embedded_at IS NULL LIMIT 1`)
    .first()
    .catch(() => 'unknown')
  if (!pending) return 'idle'
  await run(env)
  return 'ran'
}

// The health check renders a page with the app itself, as a visitor's request would reach it (lib/health.ts).
setAppFetch(async (req, env, ctx) => app.fetch(req, forRequest(req, env), ctx))

export default {
  fetch: async (req: Request, env: AiBindings, ctx: ExecutionContext) => {
    // /llms.txt reaches the Worker first (wrangler.jsonc assets.run_worker_first) only so that the agent access and the
    // source link (REPO_URL, lib/repo.ts) can add themselves while they are on (access/llms.ts); with both off, the static
    // file answers exactly as it did without the Worker
    if (!accessOn(env) && !repoUrl(env) && new URL(req.url).pathname === '/llms.txt') return env.ASSETS.fetch(req)
    try {
      return await app.fetch(req, forRequest(req, env), ctx)
    } finally {
      flushBusy(env.RL, (p) => ctx.waitUntil(p)) // overload minutes seen by this request, at most one KV write a minute (lib/busy.ts)
    }
  },
  scheduled: (ctrl: ScheduledController, env: AiBindings, ctx: ExecutionContext) => {
    // the per-type counts, then the home page's data (which shows them), computed here so that no visitor's request has
    // to; then one bounded step of the sitemap (lib/sitemap.ts: one query of at most 5,000 rows, nothing once today's
    // sitemap is published), after the others so that its read never queues beside them
    const msg = (err: unknown) => (err instanceof Error ? err.message : String(err))
    ctx.waitUntil(
      refreshTypeCounts(env)
        .catch((err) => console.error('type counts', msg(err)))
        .then(() => refreshHome(env))
        .catch((err) => console.error('home refresh', msg(err)))
        .then(() => sitemapStep(env))
        .then((r) => r.state !== 'fresh' && console.log('sitemap', JSON.stringify(r)))
        .catch((err) => console.error('sitemap', msg(err))),
    )
    ctx.waitUntil(embedIfPending(env).catch((err) => console.error('scheduled', err instanceof Error ? err.message : String(err))))
    // the daily ingest (ingest/ingest.ts): off unless INGEST_ENABLED is "1" (then it returns before any query or fetch);
    // its own KV lock, caps and phases; failures land in D1 ingest_state for the hourly health check
    ctx.waitUntil(scheduledIngest(env as IngestEnv).catch((err) => console.error('ingest', msg(err))))
    // accounts: expired sign-in codes and counters (account/auth.ts sweepAuth, by their exp index; nothing without USERS)
    if (env.USERS) ctx.waitUntil(sweepAuth(env.USERS).catch((err) => console.error('auth sweep', msg(err))))
    // usage statistics older than 13 months (lib/behavior.ts), once a day at 04:00 New York time; each table by its key
    if (env.USERS && pruneDue(ctrl.scheduledTime)) ctx.waitUntil(pruneBehavior(env.USERS).catch((err) => console.error('stats prune', msg(err))))
    // the health check, at minute 0 of each hour (lib/health.ts; every probe has its own timeout, nothing here throws)
    if (new Date(ctrl.scheduledTime).getUTCMinutes() < 5) ctx.waitUntil(hourlyHealth(env as HealthEnv, { render: appRenderer(env, ctx), origin: siteOrigin(env) }))
  },
}
