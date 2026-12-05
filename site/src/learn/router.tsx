// Study a subject (/learn): "I want to study the Heart Sutra systematically" -> an ordered course of library videos to follow
// one talk at a time, with the place kept. Mounted from index.tsx with app.route('/', learnRouter(render)).
//   GET  /learn                  the box ("想系统学什么？"), examples, the visitor's courses (public/learn.js, from this
//                                browser and, signed in, the account). ?q= (and/or ?from=text:<slug> | teacher:<slug> |
//                                topic:<slug> | practice:<slug> | series:<id>, the buttons on those pages) [&m=minutes]:
//                                a course already made answers 302 to its page; otherwise the page asks POST /api/learn
//                                and goes there. A crisis message gets the help text, nothing is built.
//   POST /api/learn              {q, from?, lang?, turnstile?} -> {id} | {id, empty:true} | {safety:"crisis", text} |
//                                {excluded:true}. 400 / 403 turnstile_* / 429 {error:"limit"} (the day's new courses)
//   GET  /learn/c/<id>[?m=N]     the course: its steps in order (by stage, or by day at N minutes a day), each with its
//                                one line, the share link, progress drawn by public/learn.js. The same for everyone
//                                (progress is the browser's and the account's), noindex.
// Cost: retrieval reads D1 only (build.ts, bounded). At most ONE model call per course (write.ts, about 1.2k tokens in
// and 0.4k out: ~$0.001 on DeepSeek V4 flash), counted on the curator's per-person allowance (ai/guard.ts checkQuota
// 'agent', shared with /ask) and the site's daily token budget; past the allowance, or with the mock, the lines are the
// fixed ones (no call, the course is still made). New courses a day site-wide: LEARN_DAILY_COURSES (default 300; "0" =
// none). A course is kept in KV RL learn:c:<id> (180 days); id = hash of the version, UI language, the request as
// typed (folded) and the button's subject, so the same request costs nothing the second time and the URL can be shared.
// What is kept is ids, stages and our own lines, never YouTube's titles: the page reads those from D1 each time (a
// video that left the library leaves the course).
// The course is ranked without view or like counts (YouTube Developer Policies III.E.4); it is embedded playback only.
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { AppEnv } from '../env'
import { isLang, type Lang, type T } from '../i18n'
import * as q from '../lib/db'
import { duration, etDay, jsonForScript } from '../lib/format'
import { checkQuota, verifyTurnstile } from '../ai/guard'
import { AiConfigError, getProvider, isLocalHost, usableCache, type Provider } from '../ai/provider'
import { classifyMessage, crisisText, helpLang } from '../ai/safety'
import { aiEnv, numVar, type C } from '../ai/types'
import { getIndex } from '../ai/vector'
import { channelHref, Icon, LaterButton, OrigLine, SpokenLabel, Thumb, titleInfo, totalTime, type V } from '../views/components'
import type { LayoutProps } from '../views/layout'
import { AI_CSS_HREF } from '../views/layout'
import { buildCourse, type From, parseFrom } from './build'
import { type Day, normRequest, packDays, parseLearn, type Stage, type Step, weeksOf } from './logic'
import { fallbackNotes, mergeNotes, notesPrompt, parseNotes } from './write'

export type RenderPage = (c: C, props: Omit<LayoutProps, 'lang' | 'dir' | 't'>, status?: 200 | 404 | 500) => Promise<Response>

const MAX_Q = 300
const COURSE_TTL = 180 * 86400
const EMPTY_TTL = 6 * 3600
export const DEFAULT_DAILY_COURSES = 300
/** DeepSeek V4 flash on Workers AI, $ per token (wrangler.jsonc AI_CF_MODEL): for the log and the course's usage. */
const USD_IN = 0.3e-6
const USD_OUT = 1.2e-6
const ID_RE = /^c[0-9a-f]{15}$/

export type StoredCourse = {
  v: 1
  id: string
  lang: string
  q: string
  from?: string
  label: string
  subject?: { type: string; slug: string; name: string } | null
  teacher?: { type: string; slug: string; name: string } | null
  steps: Step[]
  notes: string[]
  notes_by: string
  spine?: { id: string; title: string; n: number; shown: number; channel: string | null; tradition: string | null } | null
  thin?: boolean
  empty?: boolean
  /** the request names a teacher or group the library leaves out */
  excluded?: boolean
  restricted?: boolean
  minutes?: number | null
  reader?: string
  usage?: { calls: number; in: number; out: number; usd: number }
  created_at: string
}

async function sha256hex(s: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
/** The course's id (and its KV key): the version, the UI language, the request (folded) and the button's subject. The
 *  pace (minutes a day) is not part of it: it only lays the same course out by day. */
export const courseId = async (lang: string, q: string, from: string | null) => `c${(await sha256hex(`v3|${lang}|${normRequest(q)}|${from ?? ''}`)).slice(0, 15)}`
export const courseKey = (id: string) => `learn:c:${id}`
export const isCourseId = (s: string) => ID_RE.test(s)

export async function readCourse(kv: KVNamespace, id: string): Promise<StoredCourse | null> {
  if (!isCourseId(id)) return null
  const c = await kv.get<StoredCourse>(courseKey(id), 'json').catch(() => null)
  return c && c.v === 1 && Array.isArray(c.steps) ? c : null
}

function providerOf(c: C): Provider | null {
  try {
    return getProvider(aiEnv(c), new URL(c.req.url).hostname)
  } catch (err) {
    if (err instanceof AiConfigError) return null
    throw err
  }
}

const later = (c: C, p: Promise<unknown>) => {
  const w = p.catch((err) => console.error('learn later', String(err).slice(0, 160)))
  try {
    c.executionCtx.waitUntil(w)
  } catch {
    /* no execution context (tests) */
  }
}

const minutesOf = (v: unknown): number | null => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 5 ? Math.min(180, Math.round(n)) : null
}

/** A request as the page and the API take it: the text, the button's subject. */
function requestOf(qv: unknown, fromv: unknown): { q: string; from: From | null } | null {
  const text = typeof qv === 'string' ? qv.replace(/\s+/g, ' ').trim().slice(0, MAX_Q) : ''
  const from = parseFrom(fromv)
  if (!text && !from) return null
  return { q: text || (from ? from.key.replace(/-/g, ' ') : ''), from }
}
const fromKey = (f: From | null) => (f ? `${f.kind}:${f.key}` : null)

// ---------------------------------------------------------------- building

type BuildOut = { id: string; course: StoredCourse; cached: boolean } | { error: Response }

async function makeCourse(c: C, req: { q: string; from: From | null }, lang: Lang, turnstile: unknown, dry = false): Promise<BuildOut> {
  const env = aiEnv(c)
  const id = await courseId(lang, req.q, fromKey(req.from))
  const p = dry ? null : providerOf(c)
  const hit = dry ? null : await readCourse(env.RL, id)
  // lines the mock wrote are never served to a real model's visitors
  if (hit && (!p || usableCache(hit.notes_by === 'mock' ? 'mock' : null, p))) return { id, course: hit, cached: true }
  // the day's new courses, site-wide (each one reads D1; most also make one model call)
  const cap = numVar(env.LEARN_DAILY_COURSES, DEFAULT_DAILY_COURSES)
  const dayKey = `learn:${etDay()}:built`
  const built = Number((await env.RL.get(dayKey).catch(() => null)) ?? 0) || 0
  if (built >= cap) return { error: c.json({ error: 'limit', scope: 'learn_global', limit: cap }, 429) }
  const ts = await verifyTurnstile(c, turnstile, 'learn')
  if (ts) return { error: ts }
  const host = new URL(c.req.url).hostname
  const t = c.get('t')
  const usage = { embedTokens: 0 }
  const t0 = Date.now()
  const b = await buildCourse({ db: env.DB, index: getIndex(env, host), lang, usage }, req.q, req.from)
  const buildMs = Date.now() - t0
  const spineRow = b.spine
  const spine = spineRow && b.plan.spine ? { id: spineRow.id, title: spineRow.title, n: spineRow.n, shown: b.plan.spine.shown, channel: spineRow.channel_name ?? null, tradition: spineRow.tradition } : null
  const fixed = fallbackNotes(b.plan.steps, b.rows, t, spine)
  let notes = fixed
  let notesBy = 'labels'
  const u = { calls: 0, in: 0, out: 0, usd: 0 }
  if (dry) notesBy = 'labels'
  else if (b.plan.steps.length && p && p.name !== 'mock') {
    // one call, on the curator's per-person allowance (shared with /ask); past it, the fixed lines
    const ticket = await checkQuota(c, 'agent')
    if (!(ticket instanceof Response)) {
      try {
        const r = await p.complete(notesPrompt({ lang, label: b.label, steps: b.plan.steps, rows: b.rows, seriesTitle: spine?.title }))
        u.calls = 1
        u.in = r.inTokens
        u.out = r.outTokens
        const m = mergeNotes(parseNotes(r.text, b.plan.steps.length), fixed)
        notes = m.notes
        notesBy = m.missing === b.plan.steps.length ? 'labels' : r.model ?? p.model
        ticket.commit(r.inTokens + r.outTokens + usage.embedTokens)
      } catch (err) {
        console.error('learn notes failed', err instanceof Error ? err.message : String(err))
        ticket.commit(0, false)
      }
    }
  } else if (p?.name === 'mock') notesBy = 'mock'
  const notesMs = Date.now() - t0 - buildMs
  u.usd = Math.round((u.in * USD_IN + u.out * USD_OUT) * 1e6) / 1e6
  const course: StoredCourse = {
    v: 1,
    id,
    lang,
    q: req.q,
    ...(req.from ? { from: fromKey(req.from)! } : {}),
    label: b.label,
    subject: b.subject,
    teacher: b.teacher,
    steps: b.plan.steps,
    notes,
    notes_by: notesBy,
    spine,
    thin: b.plan.thin,
    ...(b.plan.steps.length ? {} : { empty: true }),
    ...(b.excluded ? { excluded: true } : {}),
    ...(classifyMessage(req.q).restricted ? { restricted: true } : {}),
    minutes: b.parsed.minutes,
    reader: b.readerLang,
    usage: u,
    created_at: new Date().toISOString(),
  }
  if (dry) return { id, course, cached: false }
  console.log(JSON.stringify({ evt: 'learn', id, lang, steps: course.steps.length, spine: spine?.id ?? null, thin: !!course.thin, notes_by: notesBy, tin: u.in, tout: u.out, usd: u.usd, build_ms: buildMs, notes_ms: notesMs }))
  await env.RL.put(courseKey(id), JSON.stringify(course), { expirationTtl: course.empty ? EMPTY_TTL : COURSE_TTL }).catch((err) => console.error('learn store', String(err)))
  later(c, env.RL.put(dayKey, String(built + 1), { expirationTtl: 48 * 3600 }))
  return { id, course, cached: false }
}

// ---------------------------------------------------------------- pages

const LEARN_CSS = '/learn.css?v=3'
const head = <>
  <link rel="stylesheet" href={AI_CSS_HREF} data-ai-css="" />
  <link rel="stylesheet" href={LEARN_CSS} />
</>

const SendIcon = () => (
  <svg class="ai-composer__arrow" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M12 19V5" />
    <path d="m5 12 7-7 7 7" />
  </svg>
)

/** Where to start a course for one subject (the buttons on text, teacher, topic, practice and series pages). */
export const learnHref = (kind: From['kind'], key: string) => `/learn?from=${encodeURIComponent(`${kind}:${key}`)}`

const Box = ({ t, value }: { t: T; value?: string }) => (
  <form class="ai-composer learn-composer" id="learn-form" method="get" action="/learn">
    <span class="ai-ring" aria-hidden="true"></span>
    <label class="visually-hidden" for="learn-input">
      {t('learn.label')}
    </label>
    <span class="ai-composer__field">
      <textarea id="learn-input" class="ai-composer__input" name="q" rows={1} maxlength={MAX_Q} placeholder={t('learn.placeholder')} autocomplete="off" enterkeyhint="go" required>
        {value ?? ''}
      </textarea>
    </span>
    <button class="ai-composer__send ask-btn" type="submit" aria-label={t('learn.send')} title={t('learn.send')}>
      <span class="ask-btn__sheen" aria-hidden="true"></span>
      <SendIcon />
    </button>
  </form>
)

const Disclaimer = ({ t }: { t: T }) => <p class="learn-disclaimer">{t('learn.disclaimer')}</p>

function learnPage(c: C, render: RenderPage, o: { build?: { q: string; from: string | null; m: number | null }; crisis?: string; value?: string }) {
  const t = c.get('t')
  const env = aiEnv(c)
  const siteKey = env.TURNSTILE_SECRET && env.TURNSTILE_SITE_KEY ? env.TURNSTILE_SITE_KEY : null
  return render(c, {
    page: 'learn',
    nav: 'learn',
    title: t('learn.title'),
    description: t('learn.lead'),
    noindex: !!(o.build || o.crisis),
    head,
    scripts: ['/learn.js'],
    children: (
      <section class="learn" aria-labelledby="learn-h1" data-learn-home="" {...(o.build ? { 'data-learn-build': jsonForScript(o.build).replace(/</g, '\\u003c') } : {})} {...(siteKey ? { 'data-site-key': siteKey } : {})}>
        <header class="learn-hero">
          <p class="learn-kicker">{t('learn.title')}</p>
          <h1 class="learn-hero__title" id="learn-h1">
            {t('learn.h1')}
          </h1>
          <p class="learn-hero__lead">{t('learn.lead')}</p>
        </header>
        <Box t={t} value={o.value} />
        {o.crisis && (
          <div class="learn-help" role="alert">
            {o.crisis.split(/\n+/).map((line) => (
              <p>{line}</p>
            ))}
          </div>
        )}
        {o.build && (
          <p class="learn-status" data-learn-status role="status" aria-live="polite">
            <span class="learn-status__dot" aria-hidden="true"></span>
            {t('learn.building')}
          </p>
        )}
        <Disclaimer t={t} />
        <section class="learn-mine" data-learn-mine hidden aria-labelledby="learn-mine-h">
          <h2 class="learn-h2" id="learn-mine-h">
            {t('learn.mine')}
          </h2>
          <ul class="learn-courses" data-learn-list></ul>
        </section>
        <h2 class="learn-h2">{t('learn.try')}</h2>
        <ul class="learn-examples">
          {[1, 2, 3, 4].map((i) => (
            <li>
              <a class="learn-example" href={`/learn?q=${encodeURIComponent(t(`learn.ex.${i}`))}`}>
                {t(`learn.ex.${i}`)}
              </a>
            </li>
          ))}
        </ul>
        <p class="learn-fine">{t('learn.signin')}</p>
      </section>
    ),
  })
}

const STAGE_ORDER: Stage[] = ['intro', 'core', 'deeper', 'other']

/** A title inside the strings' own 《…》 (Chinese, Japanese): its own book marks become the inner ones, 〈…〉. */
export const nestedTitle = (title: string, lang: string) => (/^(?:zh|ja)/.test(lang) ? title.replace(/《/g, '〈').replace(/》/g, '〉') : title)
const clock = (s: number) => {
  s = Math.max(0, Math.round(s))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`
}

type StepView = { step: Step; v: q.VideoCard; note: string; n: number }

const StepRow = ({ s, course, lang, t, i18n, part }: V & { s: StepView; course: string; part?: { from: number; to: number; of: [number, number] } }) => {
  const v = s.v
  const x = titleInfo(v, lang, i18n)
  const href = `/v/${v.video_id}?c=${course}${part && part.from > 0 ? `&t=${part.from}s` : ''}`
  return (
    <article class="talk learn-step" data-nav-item data-video-id={v.video_id} data-channel-id={v.channel_id} data-step={v.video_id} data-stage={s.step.stage}>
      <span class="talk__part learn-step__n" aria-hidden="true">
        {s.n}
      </span>
      <a class="talk__thumb" href={href} tabindex={-1} aria-hidden="true">
        <Thumb id={v.video_id} sizes="talk" width={160} height={90} />
        {v.duration_sec ? <span class="card__dur">{duration(v.duration_sec)}</span> : null}
      </a>
      <div class="talk__text">
        <h3 class="talk__title">
          <a class="talk__link" href={href} lang={x.titleLang} data-tr-title={v.video_id} data-tr-orig={x.fallback ? x.orig : undefined}>
            {x.title}
          </a>
        </h3>
        <OrigLine x={x} t={t} />
        <p class="learn-step__note" lang={lang}>
          {s.note}
          {part && <span class="learn-step__span"> · {t('learn.part_of', { of: part.of[1], from: clock(part.from), to: clock(part.to) })}</span>}
        </p>
        <p class="talk__meta">
          <a class="talk__channel" href={channelHref(v.channel_handle, v.channel_id)} lang={v.orig_lang ?? undefined}>
            {v.channel_name}
          </a>
          <SpokenLabel v={v} lang={lang} t={t} />
          {v.tradition && <span>{t(`tradition.${v.tradition}`)}</span>}
        </p>
      </div>
      <div class="learn-step__side">
        <button class="btn btn--small learn-done" type="button" data-learn-done={v.video_id} aria-pressed="false" data-label-add={t('learn.mark')} data-label-remove={t('learn.marked')}>
          <span class="learn-done__icon" aria-hidden="true">
            <Icon.check />
          </span>
          <span class="learn-done__text">{t('learn.mark')}</span>
        </button>
        <LaterButton id={v.video_id} t={t} />
      </div>
    </article>
  )
}

async function coursePage(c: C, render: RenderPage, course: StoredCourse) {
  const t = c.get('t')
  const lang = c.get('lang')
  const env = aiEnv(c)
  const ids = course.steps.map((s) => s.id)
  const cards = ids.length ? await q.videosByIds(env.DB, ids) : []
  const byId = new Map(cards.map((v) => [v.video_id, v]))
  const i18n = lang === 'zh' || lang === 'en' ? undefined : await q.videoI18n(env.DB, ids, lang).catch(() => new Map<string, q.VideoI18n>())
  // a video that left the library (or turned restricted) leaves the course; the numbering follows what is shown
  const views: StepView[] = []
  course.steps.forEach((step, i) => {
    const v = byId.get(step.id)
    if (!v || v.restricted) return
    views.push({ step, v, note: course.notes[i] ?? '', n: views.length + 1 })
  })
  const total = views.reduce((a, s) => a + (s.v.duration_sec ?? 0), 0)
  const mq = c.req.query('m')
  const minutes = mq === '0' ? null : (minutesOf(mq) ?? course.minutes ?? null)
  const days: Day[] = minutes ? packDays(views.map((s) => s.v.duration_sec ?? 0), minutes) : []
  const vv = { lang, t, i18n }
  const title = course.label
  const here = `/learn/c/${course.id}`
  const data = { id: course.id, title, ids: views.map((s) => s.v.video_id), durs: views.map((s) => s.v.duration_sec ?? 0), q: course.q, minutes }
  const facts = [t('learn.steps', { n: views.length }), totalTime(total, t), days.length ? t('learn.days_total', { n: days.length }) : ''].filter(Boolean)
  const spineTitle = course.spine ? nestedTitle(course.spine.title, lang) : ''
  const stageLists = STAGE_ORDER.map((st) => ({ st, list: views.filter((s) => s.step.stage === st) })).filter((g) => g.list.length)
  return render(c, {
    page: 'learn-course',
    nav: 'learn',
    title: `${title} · ${t('learn.title')}`,
    description: t('desc.learn_course', { title, n: views.length }),
    noindex: true,
    head,
    scripts: ['/learn.js'],
    children: (
      <section class="learn learn--course" data-learn-course={jsonForScript(data).replace(/</g, '\\u003c')}>
        <div class="page-head learn-head">
          <p class="page-head__kicker">
            <a href="/learn">{t('learn.kicker')}</a>
          </p>
          <h1 class="page-head__title">{title}</h1>
          <p class="hero__facts">
            {facts.map((f) => (
              <span>{f}</span>
            ))}
            <span class="learn-progress" data-learn-progress hidden></span>
          </p>
          {course.spine && spineTitle && (
            <p class="learn-spine">
              {course.spine.shown < course.spine.n ? t('learn.series_cut', { title: spineTitle, n: course.spine.n, shown: course.spine.shown }) : t('learn.series_whole', { title: spineTitle, n: course.spine.n })}{' '}
              <a href={`/series/${encodeURIComponent(course.spine.id)}`}>{t('learn.series_rest')} →</a>
            </p>
          )}
          <div class="learn-actions">
            {views.length > 0 && (
              <a class="btn btn--primary learn-go" data-learn-go href={`/v/${views[0].v.video_id}?c=${course.id}`} data-label-start={t('learn.start')}>
                {t('learn.start')}
              </a>
            )}
            <button class="btn btn--small learn-share" type="button" data-learn-share={here} data-copied={t('learn.copied')}>
              {t('learn.share')}
            </button>
          </div>
          <form class="learn-pace" method="get" action={here}>
            <label for="learn-m">{t('learn.pace')}</label>
            <input id="learn-m" class="learn-pace__input" type="number" name="m" min={10} max={180} step={5} value={minutes ?? 20} inputmode="numeric" aria-label={t('learn.pace_label')} />
            <span>{t('learn.minutes')}</span>
            <button class="btn btn--small" type="submit">
              {t('learn.pace_apply')}
            </button>
            {minutes && (
              <a class="learn-pace__off" href={`${here}?m=0`}>
                {t('learn.pace_off')}
              </a>
            )}
          </form>
        </div>
        <Disclaimer t={t} />
        {course.restricted && <p class="learn-note">{t('learn.restricted')}</p>}
        {course.thin && views.length > 0 && <p class="learn-note">{t('learn.thin')}</p>}
        {course.excluded && (
          <div class="learn-empty">
            <p>{t('learn.excluded')}</p>
          </div>
        )}
        {!views.length && !course.excluded && (
          <div class="learn-empty">
            <p>{t('learn.empty', { topic: course.label })}</p>
            <p>
              <a href={`/search?q=${encodeURIComponent(course.q)}`}>{t('learn.search_instead', { topic: course.q })} →</a>
            </p>
          </div>
        )}
        <p class="learn-done-all" data-learn-finished hidden>
          {t('learn.done_all')}
        </p>
        {days.length ? (
          weeksOf(days).map((week, wi) => (
            <section class="learn-week" aria-label={t('learn.week', { n: wi + 1 })}>
              {days.length > 7 && <h2 class="learn-h2">{t('learn.week', { n: wi + 1 })}</h2>}
              {week.map((d) => (
                <div class="learn-day">
                  <h3 class="learn-day__title">
                    {t('learn.day', { n: d.n })} <span class="learn-day__time">{totalTime(d.sec, t)}</span>
                  </h3>
                  <div class="series-list learn-list" data-nav-list>
                    {d.parts.map((p) => (
                      <StepRow {...vv} s={views[p.i]} course={course.id} part={p.of ? { from: p.from, to: p.to, of: p.of } : undefined} />
                    ))}
                  </div>
                </div>
              ))}
            </section>
          ))
        ) : (
          stageLists.map((g) => (
            <section class="learn-stage" data-stage={g.st}>
              <h2 class="learn-h2">{t(`learn.stage.${g.st}`)}</h2>
              <div class="series-list learn-list" data-nav-list>
                {g.list.map((s) => (
                  <StepRow {...vv} s={s} course={course.id} />
                ))}
              </div>
            </section>
          ))
        )}
        {views.length > 0 && <p class="learn-fine">{course.notes_by === 'labels' || course.notes_by === 'mock' ? t('learn.notes_labels') : t('learn.notes_ai')}</p>}
        <p class="learn-fine">{t('learn.signin')}</p>
      </section>
    ),
  })
}

// ---------------------------------------------------------------- routes

const limitBody = bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: 'too_large' }, 413) })

export function learnRouter(render: RenderPage) {
  const r = new Hono<AppEnv>()

  r.get('/learn', async (c) => {
    c.header('Cache-Control', 'no-store')
    const req = requestOf(c.req.query('q'), c.req.query('from'))
    if (!req) return learnPage(c, render, {})
    const lang = c.get('lang')
    if (classifyMessage(req.q).crisis) return learnPage(c, render, { crisis: crisisText(helpLang(req.q, lang)), value: req.q })
    const m = minutesOf(c.req.query('m')) ?? parseLearn(req.q).minutes
    const id = await courseId(lang, req.q, fromKey(req.from))
    const hit = await readCourse(aiEnv(c).RL, id)
    const p = providerOf(c)
    if (hit && (!p || usableCache(hit.notes_by === 'mock' ? 'mock' : null, p))) return c.redirect(`/learn/c/${id}${m ? `?m=${m}` : ''}`, 302)
    return learnPage(c, render, { build: { q: req.q, from: fromKey(req.from), m }, value: req.from ? '' : req.q })
  })

  r.post('/api/learn', limitBody, async (c) => {
    c.header('Cache-Control', 'no-store')
    if (!/^application\/json\s*(?:;|$)/i.test(c.req.header('content-type') ?? '')) return c.json({ error: 'unsupported_media_type' }, 415)
    const body = (await c.req.json<Record<string, unknown>>().catch(() => null)) ?? null
    if (!body || typeof body !== 'object') return c.json({ error: 'bad_request' }, 400)
    const req = requestOf(body.q, body.from)
    if (!req) return c.json({ error: 'bad_request', field: 'q' }, 400)
    const lang: Lang = isLang(body.lang) ? body.lang : c.get('lang')
    // help first, before any limit, check or read, and never stored
    if (classifyMessage(req.q).crisis) return c.json({ safety: 'crisis', text: crisisText(helpLang(req.q, lang)) })
    // local dev only: ?dry=1 builds without the model call and without storing, and answers the whole course
    const dry = c.req.query('dry') === '1' && isLocalHost(new URL(c.req.url).hostname)
    const out = await makeCourse(c, req, lang, body.turnstile, dry)
    if ('error' in out) return out.error
    if (dry) return c.json(out.course)
    return c.json({ id: out.id, ...(out.course.empty ? { empty: true } : {}), ...(out.course.excluded ? { excluded: true } : {}), ...(out.cached ? { cached: true } : {}) })
  })

  r.get('/learn/c/:id', async (c) => {
    const id = c.req.param('id')
    const course = await readCourse(aiEnv(c).RL, id)
    if (!course) {
      c.header('Cache-Control', 'no-store')
      const t = c.get('t')
      return render(c, { page: 'notfound', title: t('notfound.title'), canonical: false, noindex: true, children: <p class="muted"><a href="/learn">{t('learn.h1')}</a></p> }, 404)
    }
    c.header('Cache-Control', 'private, max-age=60')
    return coursePage(c, render, course)
  })

  return r
}

/** Courses by id, for the account's progress (title and steps): KV reads only, at most `max`. */
export async function coursesByIds(kv: KVNamespace, ids: string[], max = 30): Promise<Record<string, { title: string; ids: string[] }>> {
  const out: Record<string, { title: string; ids: string[] }> = {}
  await Promise.all(
    [...new Set(ids)]
      .filter(isCourseId)
      .slice(0, max)
      .map(async (id) => {
        const c = await readCourse(kv, id)
        if (c && !c.empty) out[id] = { title: c.label, ids: c.steps.map((s) => s.id) }
      }),
  )
  return out
}

