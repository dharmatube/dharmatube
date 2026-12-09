// /search: a composed results page. Sections in this order, each only when it has content:
//   answer      a question: the AI answer, mounted by public/search.js (window.DTAnswer from /ai.js) after the results
//               are painted; keywords: 2–3 "Ask" chips (links to /ask, opened in place by search.js); fewer than 3
//               videos: the first chip is drawn as the main offer (never opened without a tap)
//   entity      the teacher, text, subject or practice the whole query names: its names, videos, traditions, its page
//   videos      src/search/logic.arrangeResults ordered them
//   channels · related names · late semantic results ("More matches", search.js)
// Phones read it in that order in one column; from 1200 px the entity card, channels and related names stand in a side
// column (app.css .sr).
// Sort and filters (search/logic.ts SearchMode, ?sort= ?date= ?len=; ?type= the content type), plain links, so they work
// without JavaScript: Relevance | Newest at the end of the search bar's row, then one row of upload-date and length
// chips, then one row of content types (a tap on the active one removes it).
import { type Channel, type Entity, SEARCH_FILTER_CAP, type TaxStats, TRADITIONS, type VideoCard } from '../lib/db'
import { NAV_TRADITIONS } from '../lib/taxonomy'
import { VIDEO_TYPES } from '../lib/ctype'
import { schoolsOf, spokenName } from '../lib/format'
import type { RelatedEntity } from '../search/data'
import { hasFilter, SEARCH_DATES, SEARCH_LENS, type SearchFilters, type SearchLen, type SearchMode, searchHref } from '../search/logic'
import {
  AiSpark,
  AskRow,
  ChannelRow,
  Empty,
  EntityChips,
  entityHref,
  Icon,
  NameFlow,
  nameOf,
  PageHead,
  Pager,
  ScrollArrow,
  Section,
  Segmented,
  TaxonomyChips,
  TraditionCounts,
  type V,
  VideoGrid,
} from './components'

export type SearchView = SearchFilters & {
  q: string
  page: number
  limit: number
  base: string
  /** sort and filters (the default: relevance, any time, any length) */
  mode: SearchMode
  /** set when the mode knows whether a next page exists (otherwise: a full page has one) */
  hasNext?: boolean
  /** a filtered search ranked only its best matches and page 1 is not full: say so */
  partial?: boolean
  videos: VideoCard[]
  channels: Channel[]
  entity: Entity | null
  about: { traditions: { tradition: string; count: number }[] } | null
  topics: RelatedEntity[]
  /** the query reads as a question: the answer is mounted at once */
  question: boolean
  /** "Ask" chips (questions in the UI language) for a keyword query */
  asks: string[]
  /** no talk matches any term and the query names nothing: say so, show no stand-ins (finding F11) */
  nothing: boolean
  /** fewer than 3 videos: the first chip is drawn as the main offer (it still waits for a tap) */
  thin: boolean
  /** the vector branch timed out: search.js asks /api/search/semantic for "More matches" */
  late: boolean
  /** spoken languages for the filter (the exporter's counts) */
  languages: { lang: string }[]
  /** an empty query: the most-taught texts and the taxonomy, to start from */
  texts: Entity[]
  stats: TaxStats
  types?: Record<string, number> | null
}

/** A UI string with the viewer's query in it, the query isolated (<bdi>): a Latin query ending in "?" stays whole inside
 *  a sentence in another script. */
const WithQ = ({ t, k, q, vars }: { t: V['t']; k: string; q: string; vars?: Record<string, string | number> }) => {
  const [before, ...after] = t(k, { ...vars, q: '\u0000' }).split('\u0000')
  return (
    <>
      {before}
      <bdi>{q}</bdi>
      {after.join('')}
    </>
  )
}

/** Every empty result offers the question to /ask (walkthrough 11-28: a sentence that found nothing was a dead end). */
const AskThis = ({ q, t }: { q: string; t: V['t'] }) => (
  <a class="btn btn--primary sr-empty__ask" href={`/ask?q=${encodeURIComponent(q)}`}>
    <AiSpark size={16} />
    {t('search.ask_this')}
  </a>
)

const Answer = ({ q, question, asks, thin, t }: Pick<SearchView, 'q' | 'question' | 'asks' | 'thin'> & Pick<V, 't'>) => {
  const ask = `/ask?q=${encodeURIComponent(q)}`
  if (question)
    return (
      <section class="sr-answer" id="search-answer" data-mode="auto" data-q={q} aria-label={t('search.answer')}>
        <div class="sr-answer__panel" data-answer-panel>
          <div class="answer-wait" aria-hidden="true">
            <span class="answer-wait__kicker">
              <AiSpark size={16} />
              {t('search.answer')}
            </span>
            <i></i>
            <i></i>
            <i></i>
          </div>
        </div>
        <p class="sr-answer__line" data-answer-line hidden>
          <span data-answer-msg>{t('search.answer_off')}</span>{' '}
          <a href={ask}>{t('search.ask_open')}</a>
        </p>
      </section>
    )
  if (!asks.length) return null
  return (
    <section class="sr-answer" id="search-answer" data-mode={thin ? 'thin' : 'chips'} data-q={q} aria-label={t('search.answer')}>
      <AskRow asks={asks} t={t} inline />
      <div class="sr-answer__panel" data-answer-panel hidden></div>
      <p class="sr-answer__line" data-answer-line hidden>
        <span data-answer-msg>{t('search.answer_off')}</span>{' '}
        <a href={ask} data-answer-open>
          {t('search.ask_open')}
        </a>
      </p>
    </section>
  )
}

/** The entity the whole query names: its kind, its name in the viewer's language and its other names, how many videos,
 *  how they spread across traditions, and its page. */
const EntityCard = ({ e, about, lang, t }: V & { e: Entity; about: SearchView['about'] }) => {
  const href = entityHref(e)
  const n = nameOf(e, lang)
  return (
    <section class="ent-card" aria-labelledby="ent-card-title">
      <p class="ent-card__kicker">{t(`entity.${e.type}`)}</p>
      <h2 class="ent-card__name" id="ent-card-title" dir="auto">
        <a href={href} lang={n.lang}>
          {n.text}
        </a>
      </h2>
      <NameFlow e={e} lang={lang} t={t} limit={6} size="s" />
      <p class="ent-card__meta">
        <span>{t('entity.videos', { n: e.count.toLocaleString(lang) })}</span>
      </p>
      {about && about.traditions.length > 1 && <TraditionCounts rows={about.traditions} t={t} lang={lang} base={href} />}
      <a class="btn btn--small ent-card__open" href={href}>
        {t('search.entity_open', { name: n.text })}
        <Icon.chevRight />
      </a>
    </section>
  )
}

/** Results before the entity card on phones and tablets. */
const FIRST_RESULTS = 3

const LEN_KEY: Record<Exclude<SearchLen, 'any'>, string> = { under4: 'search.len_under4', '4-20': 'search.len_4_20', over20: 'search.len_over20' }

const filtersOf = (p: SearchView): SearchFilters => ({ tradition: p.tradition, school: p.school, spoken: p.spoken, handle: p.handle, type: p.type })
/** A link to this search with one thing changed (page 1). */
const modeLink = (p: SearchView, n: Partial<SearchMode>, f: Partial<SearchFilters> = {}) => searchHref({ q: p.q, ...filtersOf(p), ...f }, { ...p.mode, ...n })

/** Relevance | Newest, at the end of the search bar's row (beside the filter fields; on phones beside "Filters"). */
const SortSwitch = ({ p }: { p: V & SearchView }) => (
  <div class="sr-sort">
    <Segmented
      items={[
        { href: modeLink(p, { sort: 'relevance' }), label: p.t('search.sort_relevance'), active: p.mode.sort === 'relevance' },
        { href: modeLink(p, { sort: 'new' }), label: p.t('search.sort_new'), active: p.mode.sort === 'new' },
      ]}
    />
  </div>
)

/** One filter chip: a link; the active one carries a close mark and removes itself. */
const Chip = ({ on, href, label, t }: { on: boolean; href: string; label: string; t: V['t'] }) => (
  <a class={on ? 'chip is-active' : 'chip'} href={href} rel="nofollow" aria-current={on ? 'true' : undefined} aria-label={on ? t('search.filter_remove', { name: label }) : undefined}>
    {label}
    {on && <Icon.close />}
  </a>
)

/** Upload date and length chips in one row (scrolling when it does not fit; a tap on the active chip removes it). */
const FilterChips = ({ p }: { p: V & SearchView }) => {
  const { t, mode: m } = p
  return (
    <nav class="scroller sr-bar" aria-label={t('search.refine')} data-scroll>
      <ScrollArrow dir={-1} t={t} />
      <div class="sr-bar__track" data-scroll-track>
        {SEARCH_DATES.map((d) => (
          <Chip on={m.date === d} href={modeLink(p, { date: m.date === d ? 'any' : d })} label={t(`search.date_${d}`)} t={t} />
        ))}
        <span class="sr-bar__sep" aria-hidden="true"></span>
        {SEARCH_LENS.map((l) => (
          <Chip on={m.len === l} href={modeLink(p, { len: m.len === l ? 'any' : l })} label={t(LEN_KEY[l])} t={t} />
        ))}
      </div>
      <ScrollArrow dir={1} t={t} />
    </nav>
  )
}

/** The per-video content types in the same chip row pattern: every type, the active one removes itself. */
const TypeChips = ({ p }: { p: V & SearchView }) => {
  const { t } = p
  return (
    <nav class="scroller sr-bar sr-bar--type" aria-label={t('type.filter')} data-scroll>
      <ScrollArrow dir={-1} t={t} />
      <div class="sr-bar__track" data-scroll-track>
        {VIDEO_TYPES.map((x) => (
          <Chip on={p.type === x} href={modeLink(p, {}, { type: p.type === x ? undefined : x })} label={t(`ctp.${x}`)} t={t} />
        ))}
      </div>
      <ScrollArrow dir={1} t={t} />
    </nav>
  )
}

/** The sort, filters and type as hidden fields: the filter forms keep them. `own`: the upload date and length are the
 *  form's own fields (the phone sheet), not carried. */
const ModeFields = ({ m, type, own }: { m: SearchMode; type?: string; own?: boolean }) => (
  <>
    {m.sort !== 'relevance' && <input type="hidden" name="sort" value={m.sort} />}
    {!own && m.date !== 'any' && <input type="hidden" name="date" value={m.date} />}
    {!own && m.len !== 'any' && <input type="hidden" name="len" value={m.len} />}
    {type && <input type="hidden" name="type" value={type} />}
  </>
)

/** Upload date and length as choices in the phone's Filters sheet (finding F10: on phones the chip row moved the first
 *  result off the first screen). Radio chips: they work without JavaScript, and "any" is the first choice. */
const SheetChoices = ({ name, legend, value, options }: { name: string; legend: string; value: string; options: [string, string][] }) => (
  <fieldset class="sheet-form__choices">
    <legend class="sheet-form__label">{legend}</legend>
    <div class="sheet-form__chips">
      {options.map(([v, label]) => (
        <label class="chip sheet-form__chip">
          <input type="radio" name={name} value={v} checked={value === v} />
          <span>{label}</span>
        </label>
      ))}
    </div>
  </fieldset>
)

export const SearchPage = (p: V & SearchView) => {
  const { t, lang, q, i18n } = p
  // the phone's Filters button counts what its sheet holds: the selects, and upload date and length (no chip row there)
  const nFilters = (p.school ? 1 : 0) + (p.handle ? 1 : 0) + (p.tradition ? 1 : 0) + (p.spoken ? 1 : 0) + (p.mode.date !== 'any' ? 1 : 0) + (p.mode.len !== 'any' ? 1 : 0)
  const SchoolSelect = ({ id }: { id: string }) => (
    <select class="input" id={id} name="school" aria-label={t('search.all_schools')}>
      <option value="">{t('search.all_schools')}</option>
      {NAV_TRADITIONS.map((trad) => (
        <optgroup label={t(`tradition.${trad}`)}>
          {schoolsOf(trad).map((x) => (
            <option value={x} selected={x === p.school}>
              {t(`school.${x}`)}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  )
  const TraditionSelect = ({ id }: { id: string }) => (
    <select class="input" id={id} name="tradition" aria-label={t('search.all_traditions')}>
      <option value="">{t('search.all_traditions')}</option>
      {TRADITIONS.map((x) => (
        <option value={x} selected={x === p.tradition}>
          {t(`tradition.${x}`)}
        </option>
      ))}
    </select>
  )
  const SpokenSelect = ({ id }: { id: string }) => (
    <select class="input" id={id} name="spoken" aria-label={t('search.all_spoken')}>
      <option value="">{t('search.all_spoken')}</option>
      {p.languages.map((x) => (
        <option value={x.lang} selected={x.lang === p.spoken}>
          {spokenName(x.lang, lang, t)}
        </option>
      ))}
    </select>
  )
  // two columns on wide screens only when there is something to put beside the results
  const side = p.page === 1 && !!(p.entity || p.channels.length > 0 || p.topics.length > 0)
  const anyFilter = hasFilter(p.mode) || !!p.type
  // data-bh-*: which result was opened after a search, and its place in the whole list (public/beacon.js)
  const offset = (p.page - 1) * p.limit
  return (
    <div class="search-page">
      <PageHead title={q ? <WithQ t={t} k="search.results_for" q={q} /> : t('search.title')} />
      {/* the header field is the search box on every page; this form only carries q + the filters */}
      <form class="search-bar" action="/search" method="get" role="search">
        <input type="hidden" name="q" value={q} />
        <ModeFields m={p.mode} type={p.type} />
        <span class="search-bar__filters">
          <TraditionSelect id="search-tradition" />
          <SpokenSelect id="search-spoken" />
          <SchoolSelect id="search-school" />
          <input class="input" type="text" name="channel" value={p.handle ?? ''} placeholder="@handle" aria-label={t('search.channel')} autocomplete="off" />
          <button class="btn" type="submit">
            {t('nav.search')}
          </button>
        </span>
        <button class={nFilters ? 'btn search-bar__sheet-btn is-on' : 'btn search-bar__sheet-btn'} type="button" data-sheet-open="filter-sheet" aria-haspopup="dialog">
          <Icon.sliders />
          {t('search.filters')}
          {nFilters > 0 && <span class="count-badge">{nFilters}</span>}
        </button>
        {q && <SortSwitch p={p} />}
      </form>
      <dialog id="filter-sheet" class="sheet glass glass--sheet" aria-labelledby="filter-sheet-title">
        <div class="sheet__head">
          <span class="sheet__grabber" aria-hidden="true"></span>
          <h2 class="sheet__title" id="filter-sheet-title">
            {t('search.filters')}
          </h2>
          <form method="dialog">
            <button class="icon-btn sheet__close" type="submit" aria-label={t('nav.close')}>
              <Icon.close />
            </button>
          </form>
        </div>
        <form class="sheet-form" action="/search" method="get">
          <input type="hidden" name="q" value={q} />
          <ModeFields m={p.mode} type={p.type} own={!!q} />
          {q && (
            <>
              <SheetChoices name="date" legend={t('search.date_label')} value={p.mode.date} options={[['any', t('search.date_any')], ...SEARCH_DATES.map((d): [string, string] => [d, t(`search.date_${d}`)])]} />
              <SheetChoices name="len" legend={t('search.len_label')} value={p.mode.len} options={[['any', t('search.len_any')], ...SEARCH_LENS.map((l): [string, string] => [l, t(LEN_KEY[l])])]} />
            </>
          )}
          <label class="sheet-form__label" for="sheet-tradition">
            {t('search.all_traditions')}
          </label>
          <TraditionSelect id="sheet-tradition" />
          <label class="sheet-form__label" for="sheet-spoken">
            {t('search.all_spoken')}
          </label>
          <SpokenSelect id="sheet-spoken" />
          <label class="sheet-form__label" for="sheet-school">
            {t('search.all_schools')}
          </label>
          <SchoolSelect id="sheet-school" />
          <label class="sheet-form__label" for="sheet-channel">
            {t('search.channel')}
          </label>
          <input class="input" id="sheet-channel" type="text" name="channel" value={p.handle ?? ''} placeholder="@handle" autocomplete="off" />
          <div class="sheet-form__actions">
            <a class="btn" href={q ? `/search?q=${encodeURIComponent(q)}` : '/search'}>
              {t('search.reset')}
            </a>
            <button class="btn btn--primary" type="submit">
              {t('search.apply')}
            </button>
          </div>
        </form>
      </dialog>
      {q && <FilterChips p={p} />}
      {q && <TypeChips p={p} />}
      {!q && p.texts.length > 0 && (
        <Section title={t('nav.texts')} lede={t('search.prompt')} href="/texts" more={t('home.more')}>
          <EntityChips entities={p.texts} lang={lang} t={t} showType={false} />
        </Section>
      )}
      {!q && (
        <Section title={t('home.browse')} href="/browse" more={t('home.more')}>
          <TaxonomyChips stats={p.stats} types={p.types} lang={lang} t={t} />
        </Section>
      )}
      {q && (
        <div class={side ? 'sr sr--side' : 'sr'}>
          <div class="sr-main">
            {p.page === 1 && !p.nothing && <Answer q={q} question={p.question} asks={p.asks} thin={p.thin} t={t} />}
            {p.partial && p.videos.length > 0 && <p class="sr-note">{t('search.filter_partial', { n: SEARCH_FILTER_CAP.toLocaleString(lang) })}</p>}
            {/* The results in two parts: the first three, then the rest. Below 1200 px the entity card stands between them
                (app.css order), so a phone sees the first talk on its first screen (finding F10); wider, the card is in the
                side column and the two parts read as one list. */}
            {p.videos.length > 0 && (
              <section class="sr-videos sr-videos--first" aria-labelledby="sr-videos-title" data-bh-src="search" data-bh-key={q} data-bh-offset={offset}>
                {/* the results' heading, for the outline (the cards' titles are h3) */}
                <h2 class="visually-hidden" id="sr-videos-title">
                  {t('search.videos')}
                </h2>
                <VideoGrid videos={p.videos.slice(0, FIRST_RESULTS)} lang={lang} t={t} i18n={i18n} list lead />
              </section>
            )}
            {p.videos.length > FIRST_RESULTS && (
              <div class="sr-videos sr-videos--rest" data-bh-src="search" data-bh-key={q} data-bh-offset={offset + FIRST_RESULTS}>
                <VideoGrid videos={p.videos.slice(FIRST_RESULTS)} lang={lang} t={t} i18n={i18n} list />
              </div>
            )}
            {!p.videos.length && anyFilter ? (
              <div class="sr-empty sr-empty--filter">
                <Empty>
                  <WithQ t={t} k="search.filter_empty" q={q} />
                  {p.partial && <> {t('search.filter_partial', { n: SEARCH_FILTER_CAP.toLocaleString(lang) })}</>}
                </Empty>
                <a class="btn sr-empty__clear" href={searchHref({ q, ...filtersOf(p), type: undefined }, { ...p.mode, date: 'any', len: 'any' })}>
                  {t('search.filter_clear')}
                </a>
                <AskThis q={q} t={t} />
              </div>
            ) : (
              !p.videos.length && (
                <div class="sr-empty">
                  <Empty title={<WithQ t={t} k="search.empty" q={q} />} help={p.nothing ? t('search.nothing_help') : undefined} />
                  <AskThis q={q} t={t} />
                </div>
              )
            )}
            {p.late && (
              <section
                class="sr-late"
                id="search-late"
                data-q={q}
                data-tradition={p.tradition ?? ''}
                data-school={p.school ?? ''}
                data-spoken={p.spoken ?? ''}
                data-handle={p.handle ?? ''}
                data-type={p.type ?? ''}
                aria-labelledby="search-late-title"
                hidden
              >
                <h2 class="section__title" id="search-late-title">
                  {t('search.more_matches')}
                </h2>
                <p class="section__lede">{t('search.more_matches_lede')}</p>
                <div data-late-list data-bh-src="search" data-bh-key={q} data-bh-offset={offset + p.videos.length}></div>
              </section>
            )}
            <div class="sr-pager">
              <Pager base={p.base} page={p.page} hasNext={p.hasNext ?? p.videos.length === p.limit} t={t} />
            </div>
          </div>
          {p.page === 1 && (
            <div class="sr-side">
              {p.entity && <EntityCard e={p.entity} about={p.about} lang={lang} t={t} />}
              {p.channels.length > 0 && (
                <section class="sr-channels" aria-labelledby="sr-channels-title">
                  <h2 class="sr-side__title" id="sr-channels-title">
                    {t('search.channels')}
                  </h2>
                  <div class="channel-list channel-list--inline">
                    {p.channels.slice(0, 5).map((ch) => (
                      <ChannelRow ch={ch} lang={lang} t={t} />
                    ))}
                  </div>
                </section>
              )}
              {p.topics.length > 0 && (
                <section class="sr-topics" aria-labelledby="sr-topics-title">
                  <h2 class="sr-side__title" id="sr-topics-title">
                    {t('search.topics')}
                  </h2>
                  <EntityChips entities={p.topics} lang={lang} t={t} />
                </section>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
