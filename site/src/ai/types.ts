import type { Context } from 'hono'
import type { AppEnv, Bindings } from '../env'

/** Workers AI binding, typed loosely (we only call run). Present only if wrangler.jsonc declares "ai" (production default). */
export type AiBinding = { run(model: string, input: unknown): Promise<unknown> }

/** Vars/secrets the AI layer reads, on top of the site Bindings. All optional; defaults live in code. */
export type AiBindings = Bindings & {
  AI?: AiBinding
  /** Vectorize index dharmatube-videos-q256 (qwen3-embedding-0.6b cut to 256 dims, cosine; embed-model.ts). Missing (wrangler dev) -> FTS retrieval. */
  VEC?: Vectorize
  AI_VECTOR?: string // auto (default: use VEC when bound and not mock/localhost) | off (FTS only, kill switch)
  ADMIN_TOKEN?: string // secret for POST /admin/embed (unset -> the route is 404)
  AI_EMBED_DAILY_MAX?: string // videos embedded per ET day, all runs together (default 600000)
  AI_EMBED_CRON_N?: string // videos per cron run (default 2000, the per-run maximum; cron every 5 min)
  AI_EMBED_LAYERS?: string // channel layers to embed, comma list of core,major,listed,watch; "" = all (default)
  SEARCH_VECTOR_DAILY_MAX?: string // /search query embeddings per ET day (cache misses only; default 5000; 0 = /search stays keyword-only)
  SEARCH_VECTOR_MIN_SCORE?: string // vector hits under this exact cosine similarity are dropped (embed-model.ts PROFILES.q256.floor)
  SEARCH_VECTOR_APPROX_MIN_SCORE?: string // the same floor on Vectorize's approximate scores, when the exact stage misses its budget
  AI_MOCK_DELAY_MS?: string // dev only: the mock waits this long per call and streams its reply in pieces
  AI_VECTOR_EXACT_MS?: string // vec-score.ts: the exact stage's budget in ms (default 1000); "0" = approximate scores only
  AI_LIMIT_AGENT_IP?: string
  AI_LIMIT_AGENT_GLOBAL?: string
  AI_PROVIDER?: string // auto | workers-ai | openai | mock (auto: localhost -> mock, key -> openai, AI binding -> workers-ai)
  AI_BASE_URL?: string // OpenAI-compatible base, e.g. https://api.deepseek.com
  AI_API_KEY?: string // secret (wrangler secret put AI_API_KEY); never logged
  AI_MODEL?: string // e.g. deepseek-chat
  AI_CF_MODEL?: string // Workers AI model, default @cf/deepseek-ai/deepseek-v4.1-flash-1017
  AI_CF_FALLBACK_MODEL?: string // used once if the primary fails; default @cf/qwen/qwen3.8-27b, "" disables
  AI_CF_FALLBACK_MODELS?: string // comma list tried in order after the primary; when set it replaces AI_CF_FALLBACK_MODEL
  AI_TIMEOUT_MS?: string
  AI_REASONING?: string // "none" (default): Workers AI DeepSeek models answer without thinking (reasoning_effort); "" lets them think
  AI_LIMIT_TRANSLATE_IP?: string
  AI_LIMIT_TRANSLATE_GLOBAL?: string
  AI_LIMIT_ASK_VIDEO_IP?: string
  AI_LIMIT_ASK_VIDEO_GLOBAL?: string
  AI_LIMIT_ASK_IP?: string
  AI_LIMIT_ASK_GLOBAL?: string
  AI_LIMIT_SUMMARY_IP?: string
  AI_LIMIT_SUMMARY_GLOBAL?: string
  AI_DAILY_TOKEN_BUDGET?: string
  AI_TRANSLATE_DAILY_TOKEN_BUDGET?: string // subtitle translation's own daily token fence when set; unset/"" = inside AI_DAILY_TOKEN_BUDGET (default)
  AI_SUMMARY_DAILY_TOKEN_BUDGET?: string // generated summaries' own daily token fence (default 5000000), outside AI_DAILY_TOKEN_BUDGET
  AI_LIMIT_TITLES_IP?: string // /api/i18n/titles batches that reach the model, per IP per ET day (default 120)
  AI_LIMIT_TITLES_GLOBAL?: string // same, site-wide (default 4000)
  AI_TITLES_BUDGET_SHARE?: string // fraction of AI_DAILY_TOKEN_BUDGET titles may use (default 0.25)
  // outside sources (sources/): the live web through DeepSeek's own API (sources/web.ts)
  DEEPSEEK_API_KEY?: string // secret; unset = web search off in production (mock on localhost). NOT AI_API_KEY (that moves every AI task to openai-compat)
  WEB_ENABLED?: string // "1" (default) | "0" = web search off everywhere (kill switch)
  WEB_DAILY_CALLS?: string // billed web searches + page reads per ET day (default 200: ~70–100 web answers; tool fees $0.75 per 1,000); "0" = off
  WEB_MODEL?: string // DeepSeek model for web answers (default deepseek-flash)
}

export type C = Context<AppEnv>
export const aiEnv = (c: C) => c.env as AiBindings

export function numVar(v: string | undefined, def: number): number {
  if (v == null || v.trim() === '') return def
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : def
}
