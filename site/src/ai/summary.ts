// Video summaries as base content. The labeler writes none any more, so the watch page asks GET /api/summary/:id for
// any video without a label summary in the viewer's language. A generated summary is written once and kept for good in
// D1 video_i18n (zh and en included; see putSummary in lib/db.ts), shared by everyone, and the watch page renders it
// server-side from then on, with the AI tag. No per-request de-dupe: two viewers opening the same new video at once may
// both call the model; the first write stays and both get that text. Nothing awaits another request's promise.
import * as q from '../lib/db'
import { summaryPrompt } from './prompts'
import { usableCache, type Provider } from './provider'
import { guardQuotes, plainText } from './text'

export type SummaryVideo = Pick<q.VideoCard, 'video_id' | 'title' | 'summary_en' | 'summary_zh'> & { description?: string | null; channel_name?: string | null }
export type SummarySource = 'label' | 'cached' | 'generated'

const trimDesc = (s: string | null | undefined, n: number) => (s ?? '').replace(/\n{3,}/g, '\n\n').trim().slice(0, n)

/** The label in exactly this language (zh and en only), else null. Labels are not marked as AI. */
export const labelSummary = (v: SummaryVideo, lang: string) => (lang === 'zh' ? v.summary_zh : lang === 'en' ? v.summary_en : null) ?? null

/** A summary that costs nothing: the label, or one already stored in video_i18n (generated here or translated by the
 *  titles job), with the model that wrote it. */
export async function storedSummary(db: D1Database, v: SummaryVideo, lang: string): Promise<{ summary: string; source: SummarySource; model: string | null } | null> {
  const label = labelSummary(v, lang)
  if (label) return { summary: label, source: 'label', model: null }
  const row = (await q.videoI18n(db, [v.video_id], lang).catch(() => null))?.get(v.video_id)
  return row?.summary ? { summary: row.summary, source: 'cached', model: row.model } : null
}

/** A stored row is served unless it came from the mock or the fixture and a real model is configured now. */
export const servable = (s: { source: SummarySource; model: string | null }, p: Provider | null) => s.source === 'label' || !p || usableCache(s.model, p)

/** One model call, then store. Returns what is stored (another request's text if it got there first) and the spend. */
export async function generateSummary(db: D1Database, p: Provider, v: SummaryVideo, lang: string, transcriptHead: string, now = new Date()): Promise<{ summary: string; source: SummarySource; tokens: number }> {
  const r = await p.complete(
    summaryPrompt({
      lang,
      title: v.title ?? '',
      channel: v.channel_name ?? '',
      description: trimDesc(v.description, 1200),
      labelSummary: v.summary_en ?? v.summary_zh,
      transcriptHead: transcriptHead.slice(0, 1600),
    }),
  )
  const tokens = r.inTokens + r.outTokens
  const evidence = [v.title, v.description, v.summary_en, v.summary_zh, transcriptHead].filter(Boolean).join('\n')
  const mine = guardQuotes(plainText(r.text), evidence).answer.replace(/\s*\n+\s*/g, ' ').trim().slice(0, 600)
  if (!mine) return { summary: '', source: 'generated', tokens }
  const stored = await q.putSummary(db, { video_id: v.video_id, lang, summary: mine, model: p.model }, now)
  return { summary: stored, source: stored === mine ? 'generated' : 'cached', tokens }
}
