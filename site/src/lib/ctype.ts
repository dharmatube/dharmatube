// The content-type line: what one video is (videos.content_type, docs/LABELS.md), as a browse line (/c/<type>) and as a
// ?type= filter on the list pages. Pure helpers only (no D1), so the tests can run them directly.

/** The 13 per-video types, in the order the site lists them: talks, then practice, then liturgy, then everything else. */
export const VIDEO_TYPES = [
  'teaching',
  'commentary',
  'qa',
  'guided-meditation',
  'retreat',
  'chanting',
  'ritual',
  'lecture',
  'interview',
  'story',
  'documentary',
  'news',
  'other',
] as const
export type VideoType = (typeof VIDEO_TYPES)[number]
export const isVideoType = (v: unknown): v is VideoType => typeof v === 'string' && (VIDEO_TYPES as readonly string[]).includes(v)

/**
 * The old channel-level content pages (/c/<content>, lib/format CONTENTS) and the per-video type each now opens (301).
 * By meaning first, checked against what the videos of those channels are labelled (11-22, 1.6M videos):
 * meditation channels' own label is guided-meditation 19% (q&a 21%), canon -> commentary 45%, academic -> lecture 28%,
 * science -> lecture 12%, media -> news 6% (the most specific one; teaching 50%), talk -> interview 32%, chant -> chanting
 * 84%, art & pilgrimage -> documentary (the films the name means; the labels say teaching 33%, other 23%), beginners &
 * children -> story 11% (jataka tales), end-of-life care -> teaching 65%. teaching keeps its URL.
 */
export const CONTENT_TO_TYPE: Readonly<Record<string, VideoType>> = {
  teaching: 'teaching',
  meditation: 'guided-meditation',
  canon: 'commentary',
  academic: 'lecture',
  science: 'lecture',
  media: 'news',
  talk: 'interview',
  chant: 'chanting',
  art: 'documentary',
  beginner: 'story',
  care: 'teaching',
}
/** Where an old content slug goes now, or null when it is not one. */
export const typeFromContent = (slug: string): VideoType | null => (Object.hasOwn(CONTENT_TO_TYPE, slug) ? CONTENT_TO_TYPE[slug] : null)

/**
 * A list page's URL with one query parameter set (or removed when `value` is empty). Every other parameter stays, in
 * its order, except `page` (a new filter starts at page 1) and `lang` (it only switches the interface language, once).
 * `current` is a path with its query string ("/tradition/mahayana?page=3&spoken=en").
 */
export function withParam(current: string, key: string, value: string | null | undefined): string {
  const u = new URL(current, 'http://x')
  u.searchParams.delete('page')
  u.searchParams.delete('lang')
  if (value) u.searchParams.set(key, value)
  else u.searchParams.delete(key)
  const s = u.searchParams.toString()
  return s ? `${u.pathname}?${s}` : u.pathname
}

/** A KV page-data key for a filtered list: the unfiltered key stays as it was, a filtered one gets its own suffix. */
export const ctKey = (key: string, type: string | null | undefined) => (type ? `${key}:ct=${type}` : key)

/**
 * The most rows a type-filtered list reads from the index that drives it: the window the deepest unfiltered page
 * already reads (db.ts WINDOW_MAX), so a filter never costs more than paging did.
 */
export const TYPE_SCAN_CAP = 20000

/**
 * Which index range drives a type-filtered list: `own` (the page's own: tradition, school, spoken language, channel)
 * or `type` (idx_videos_type_rank). Sizes are video counts (meta, channels, the cron's per-type counts); an unknown
 * type count never picks the type side. Either side reads at most TYPE_SCAN_CAP rows of its range, best first.
 * The smaller range drives: reading N rows of one range finds about N x (the other's share) matches, so the side whose
 * partner is larger finds more. Measured on every tradition and school x type where neither range fits under the cap
 * (230 pairs, 11-22): this rule left page 1 short in 2 and wrong in 3 of 230; always the page's own side, 19 and 19
 * (ceremonies, chanting and "other" sit low in a tradition's ranking, so its best 20,000 hold few of them).
 * - A range that fits under the cap is read whole: the list is complete and exact.
 * - `own` past the cap: the true top of the list, ending early when the type is sparse there.
 * - `type` past the cap on a list in another order (rank_trad on tradition and school pages): the type's best 20,000 by
 *   rank_score, put in rank_trad order. Exact down to 100 points above the 20,000th score (the largest layer boost),
 *   which in the measurement held the whole first page in 227 of 230 pairs.
 */
export function scanPlan(o: { own: number | null | undefined; type: number | null | undefined }): 'own' | 'type' {
  if (o.type == null || !Number.isFinite(o.type)) return 'own'
  const own = o.own == null || !Number.isFinite(o.own) ? Infinity : o.own
  return o.type < own ? 'type' : 'own'
}

/**
 * Which range drives a list of one spoken language within a tradition or school (/language/<code>?tradition=, the
 * curator's beginner talks per tradition): no index holds both, so one range is read, at most TYPE_SCAN_CAP rows, and
 * the other filter applies to those rows (db.ts scanCandSql). The smaller one drives, as in scanPlan: `lang` is
 * idx_videos_lang_rank (sorted by rank_trad after the read), `own` the tradition's or school's rank_trad range (in order,
 * stopping early). Sizes are video counts (meta language_stats / tradition_stats); an unknown language size: `own`.
 */
export const spokenScanPlan = (o: { own: number | null | undefined; spoken: number | null | undefined }): 'own' | 'lang' =>
  scanPlan({ own: o.own, type: o.spoken }) === 'type' ? 'lang' : 'own'
