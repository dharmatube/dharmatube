import { SITE_NAME } from '../lib/brand'
import { raw } from 'hono/html'
import type { Child } from 'hono/jsx'
import { LANGS, type Lang, type T } from '../i18n'
import { type Channel, type Entity, type Series, type TaxStats, type TraditionGroup, type TraditionPage as TraditionData, type VideoCard, type VideoFull } from '../lib/db'
import { withParam } from '../lib/ctype'
import { transcriptKeys } from '../lib/reader-first'
import { TRADITIONS } from '../lib/taxonomy'
import { AUTONYM, CHANNEL_MAX_PAGE, compact, duration, jsonForScript, SCHOOLS, schoolsOf, shortDate, spokenName, youtubeCc, youtubeHl } from '../lib/format'
import type { Ready } from '../ai/entry'
import {
  AiSpark,
  Avatar,
  categoryLabel,
  ChannelRow,
  channelHref,
  ChipsBar,
  Empty,
  OrigLine,
  EntityChips,
  entityHref,
  EntityRow,
  FilterRow,
  glossOf,
  Icon,
  FollowButton,
  LaterButton,
  NameTiles,
  OriginalName,
  nameOf,
  PageHead,
  Pager,
  Scroller,
  Section,
  Segmented,
  SeriesCard,
  SubjectColumn,
  TalkRow,
  Thumb,
  schoolLabel,
  TaxonomyChips,
  TaxPills,
  titleInfo,
  totalTime,
  TypeFilter,
  TypeLine,
  type V,
  VideoGrid,
} from './components'
import { KeyList, MoreRows } from './layout'
import { claimKey } from '../lib/claims'
import { type HomeNames, NAMES_MIN } from '../lib/home-names'

const n0 = (n: number, lang: Lang) => n.toLocaleString(lang)

// ------------------------------------------------------------------ home

/** A curated home shelf (index.tsx builds them from db.HOME_SECTIONS; key = i18n home.sec.<key>). */
export type HomeShelf = { key: string; href: string; videos: VideoCard[]; lede?: boolean }
export type Subject = { e: Entity; rows: { tradition: string; count: number }[] }

/** The name shelves in page order (lib/home-names.ts): picture tiles from `names`; the teacher and subject pills of
 *  the stored lists where a value from before has none. "More" opens the shelf's index page. */
const NAME_SHELVES = [
  { key: 'texts', title: 'nav.texts', href: '/texts' },
  { key: 'teachers', title: 'nav.teachers', href: '/teachers' },
  { key: 'topics', title: 'nav.topics', href: '/topics' },
] as const

// The home page, in FashionTube's order (2026-12-04): the chips, one line about the site, then pictures at once. Live
// first when anything is live or upcoming, then the essentials, the curated shelves, the courses and the latest
// uploads; the texts, teachers and subjects as picture shelves after them (each "More" to its index page); the whole
// library last. The cross-tradition comparison (counts per tradition) lives on /texts and each text's own page.
export const HomePage = (
  p: V & {
    essentials: VideoCard[]
    live: VideoCard[]
    shelves: HomeShelf[]
    latest: VideoCard[]
    series: Series[]
    teachers: Entity[]
    topics: Entity[]
    /** the name shelves (lib/home-names.ts); missing in values stored before 2026-12-04: the pills stand in */
    names?: HomeNames
    stats: TaxStats
    types?: Record<string, number> | null
    nChannels: number
  },
) => {
  const { t, lang, i18n } = p
  const any = p.essentials.length > 0 || p.live.length > 0 || p.latest.length > 0 || p.shelves.some((s) => s.videos.length)
  // the page's first grid loads its first row at once (its first picture first)
  const leadLive = p.live.length > 0
  const pills: Record<string, Entity[]> = { teachers: p.teachers, topics: p.topics }
  return (
    <div class="home">
      <h1 class="visually-hidden">{SITE_NAME}</h1>
      <ChipsBar active="all" t={t} />
      <p class="home__intro">
        <a href="/about">{t(claimKey('home.intro'))}</a>
      </p>
      {/* Continue watching: this browser's own history (state.js), so it is filled in by public/continue.js after load and
          stays hidden when there is nothing to go back to. The page itself is the same for everyone. */}
      <section class="section continue" id="sec-continue" data-continue hidden>
        <div class="section__head">
          <div>
            <h2 class="section__title">{t('continue.title')}</h2>
          </div>
          <a class="section__more" href="/history">
            {t('continue.all')}
          </a>
        </div>
        <div class="video-grid video-grid--shelf" data-continue-list data-nav-list></div>
      </section>
      {/* Study a subject: the courses this browser (or the account) is following, filled in by public/learn-state.js */}
      <section class="section learn-shelf" id="sec-learn" data-learn-continue hidden>
        <div class="section__head">
          <div>
            <h2 class="section__title">{t('learn.continue')}</h2>
          </div>
          <a class="section__more" href="/learn">
            {t('learn.mine')}
          </a>
        </div>
        <ul class="learn-shelf__list" data-learn-continue-list></ul>
      </section>
      {any ? (
        <>
          {p.live.length > 0 && (
            <Section title={t('home.sec.live')} lede={t('home.sec.live_lede')} href="/live" more={t('home.more')} id="sec-live">
              <VideoGrid videos={p.live.slice(0, 3)} lang={lang} t={t} i18n={i18n} shelf lead />
            </Section>
          )}
          {p.essentials.length > 0 && (
            <Section title={t('home.sec.essentials')} lede={t('home.sec.essentials_lede')} id="sec-essentials">
              <VideoGrid videos={p.essentials} lang={lang} t={t} i18n={i18n} shelf lead={leadLive ? undefined : true} />
            </Section>
          )}
          {p.shelves
            .filter((s) => s.videos.length)
            .map((s) => (
              <Section title={t(`home.sec.${s.key}`)} href={s.href} more={t('home.more')} id={`sec-${s.key}`}>
                <VideoGrid videos={s.videos} lang={lang} t={t} i18n={i18n} shelf />
              </Section>
            ))}
          {p.series.length > 0 && (
            <Section title={t('home.series')} id="sec-series">
              <Scroller t={t} cls="shelf--series">
                {p.series.map((s) => (
                  <SeriesCard s={s} lang={lang} t={t} />
                ))}
              </Scroller>
            </Section>
          )}
          {p.latest.length > 0 && (
            <Section title={t('home.sec.latest')} id="sec-latest">
              <VideoGrid videos={p.latest} lang={lang} t={t} i18n={i18n} />
            </Section>
          )}
        </>
      ) : (
        <Empty>{t('home.empty')}</Empty>
      )}
      {NAME_SHELVES.map(({ key, title, href }) => {
        const tiles = p.names?.[key] ?? []
        if (tiles.length >= NAMES_MIN)
          return (
            <Section title={t(title)} href={href} more={t('home.more')} id={`names-${key}`}>
              <NameTiles names={tiles} lang={lang} t={t} />
            </Section>
          )
        const list = pills[key] ?? []
        return (
          list.length > 0 && (
            <Section title={t(title)} href={href} more={t('home.more')}>
              <EntityChips entities={list} lang={lang} t={t} showType={false} />
            </Section>
          )
        )
      })}
      <Section title={t('home.browse')} lede={t('site.tagline', { n: n0(p.nChannels, lang) })} href="/browse" more={t('home.more')} id="browse">
        <TaxonomyChips stats={p.stats} types={p.types} lang={lang} t={t} />
      </Section>
    </div>
  )
}

// ------------------------------------------------------------------ browse (schools and content types; the phone "More" tab)

export const BrowsePage = (p: V & { stats: TaxStats; types?: Record<string, number> | null; accounts?: boolean }) => {
  const { t, lang } = p
  return (
    <div class="browse-page">
      <PageHead title={t('browse.title')} meta={t('browse.lede')} />
      <div class="browse-page__more">
        <MoreRows t={t} lang={lang} accounts={p.accounts} />
      </div>
      <Section title={t('home.browse')}>
        <TaxonomyChips stats={p.stats} types={p.types} lang={lang} t={t} />
      </Section>
    </div>
  )
}

// ------------------------------------------------------------------ live

export const LivePage = (p: V & { live: VideoCard[]; upcoming: VideoCard[]; archive: VideoCard[] }) => {
  const { t, lang, i18n } = p
  return (
    <div class="live-page">
      <ChipsBar active="live" t={t} />
      <PageHead title={t('live.title')} meta={t('live.lede')} />
      <Section title={t('live.now')} id="live-now">
        {p.live.length ? <VideoGrid videos={p.live} lang={lang} t={t} i18n={i18n} /> : <Empty compact icon={Icon.live}>{t('live.empty_now')}</Empty>}
      </Section>
      <Section title={t('live.upcoming')} id="live-upcoming">
        {p.upcoming.length ? <VideoGrid videos={p.upcoming} lang={lang} t={t} i18n={i18n} /> : <Empty compact icon={Icon.live}>{t('live.empty_upcoming')}</Empty>}
      </Section>
      <Section title={t('live.archive')} id="live-archive">
        {p.archive.length ? <VideoGrid videos={p.archive} lang={lang} t={t} i18n={i18n} /> : <Empty compact icon={Icon.live}>{t('live.empty_archive')}</Empty>}
      </Section>
    </div>
  )
}

// ------------------------------------------------------------------ school (/s/<slug>) and content type (/c/<type>)

const SCHOOL_ORDER = Object.keys(SCHOOLS)
const schoolOrder = (s: string | null) => (s ? SCHOOL_ORDER.indexOf(s) : SCHOOL_ORDER.length)

/** "Nothing of this type here yet", with the way back to every type. */
const TypeEmpty = ({ t, clear }: { t: T; clear: string }) => (
  <Empty
    title={t('type.none')}
    action={
      <a class="btn" href={clear}>
        {t('type.none_action')}
      </a>
    }
  />
)

export const TaxPage = (
  p: V & { slug: string; view: 'videos' | 'channels'; videos: VideoCard[]; channels: Channel[]; stats: TaxStats; page: number; limit: number; type?: string; current: string },
) => {
  const { t, lang, slug, i18n, type } = p
  const href = (x: string) => (type ? `/s/${x}?type=${encodeURIComponent(type)}` : `/s/${x}`)
  const tradition = SCHOOLS[slug]
  const counts = p.stats.school
  // the other schools of this tradition (keeping the type filter); empty ones are left out
  const siblings = schoolsOf(tradition).filter((x) => x === slug || counts[x])
  return (
    <div class="tax-page">
      <ChipsBar active={`tradition:${tradition}`} t={t} />
      <PageHead
        kicker={<a href={`/tradition/${tradition}`}>{t(`tradition.${tradition}`)}</a>}
        title={t(`school.${slug}`)}
        meta={t('tax.n_channels', { n: n0(counts[slug]?.channels ?? 0, lang) })}
      >
        <Segmented
          items={[
            { href: href(slug), label: t('tax.videos'), active: p.view === 'videos' },
            { href: `/s/${slug}?view=channels`, label: t('tax.channels'), active: p.view === 'channels' },
          ]}
        />
      </PageHead>
      {siblings.length > 1 && (
        <div class="chips tax-page__siblings">
          {siblings.map((x) => (
            <a class={x === slug ? 'chip is-active' : 'chip'} href={p.view === 'channels' ? `/s/${x}?view=channels` : href(x)} aria-current={x === slug ? 'page' : undefined}>
              {t(`school.${x}`)}
            </a>
          ))}
        </div>
      )}
      {p.view === 'videos' && <TypeFilter t={t} current={p.current} active={type} />}
      {p.view === 'videos' ? (
        p.videos.length ? (
          <VideoGrid videos={p.videos} lang={lang} t={t} i18n={i18n} />
        ) : type ? (
          <TypeEmpty t={t} clear={withParam(p.current, 'type', null)} />
        ) : (
          <Empty>{t('home.empty')}</Empty>
        )
      ) : (
        <div class="channel-list" data-nav-list>
          {p.channels.map((ch) => (
            <ChannelRow ch={ch} lang={lang} t={t} />
          ))}
        </div>
      )}
      <Pager base={withParam(p.current, 'page', null)} page={p.page} hasNext={(p.view === 'videos' ? p.videos.length : p.channels.length) === p.limit} t={t} />
    </div>
  )
}

/** /c/<type>: one content type across every tradition, best first, with the line's switcher and the cron's counts. */
export const TypePage = (p: V & { slug: string; videos: VideoCard[]; counts?: Record<string, number> | null; page: number; limit: number }) => {
  const { t, lang, slug, i18n, counts } = p
  const n = counts?.[slug]
  return (
    <div class="tax-page type-page">
      <ChipsBar active="browse" t={t} />
      <PageHead kicker={<a href="/browse#types">{t('browse.contents')}</a>} title={t(`ctp.${slug}`)} meta={n != null ? t('browse.n_videos', { n: n0(n, lang) }) : undefined} />
      <TypeLine t={t} lang={lang} active={slug} counts={counts} />
      {p.videos.length ? <VideoGrid videos={p.videos} lang={lang} t={t} i18n={i18n} /> : <Empty>{t('home.empty')}</Empty>}
      <Pager base={`/c/${slug}`} page={p.page} hasNext={p.videos.length === p.limit} t={t} />
    </div>
  )
}

// ------------------------------------------------------------------ channel

export const ChannelPage = (p: V & { ch: Channel; videos: VideoCard[]; series: Series[]; page: number; limit: number; type?: string; current: string }) => {
  const { t, lang, ch, i18n } = p
  const yt = ch.handle ? `https://www.youtube.com/${ch.handle}` : `https://www.youtube.com/channel/${ch.channel_id}`
  const stats = [
    ch.handle,
    ch.subscribers != null ? t('channel.subscribers', { n: compact(ch.subscribers, lang) }) : null,
    // the library's own count (channels.site_videos, as the link preview and the meta description say), not YouTube's
    // total for the channel (FashionTube dc025dd: a header said 279 where the library holds 103)
    ch.site_videos > 0 ? t('channel.videos', { n: compact(ch.site_videos, lang) }) : null,
  ].filter(Boolean)
  return (
    // data-bh-*: which talk was opened from this page, and its place (public/beacon.js; lib/behavior.ts)
    <div class="channel-page" data-bh-src="entity" data-bh-key={`channel:${ch.channel_id}`} data-bh-offset={(p.page - 1) * p.limit}>
      <div class="channel-head">
        <Avatar name={ch.name} src={ch.api_thumbnail} size={96} />
        <div class="channel-head__body">
          <h1 class="channel-head__name page-head__title" lang={ch.language ?? undefined}>
            {ch.name}
          </h1>
          <p class="channel-head__stats">
            {stats.map((s) => (
              <span>{s}</span>
            ))}
          </p>
          <div class="channel-head__meta">
            {ch.tradition && <a href={`/tradition/${ch.tradition}`}>{t(`tradition.${ch.tradition}`)}</a>}
            <TaxPills ch={ch} t={t} />
            {categoryLabel(ch.category, t) && categoryLabel(ch.category, t) !== schoolLabel(ch.school, t) && <span>{categoryLabel(ch.category, t)}</span>}
            {ch.kind === 'archive' && <span>{t('channel.unofficial')}</span>}
            {ch.language && (
              <a href={`/language/${ch.language.split('-')[0]}`}>{spokenName(ch.language.split('-')[0], lang, t)}</a>
            )}
          </div>
          {lang === 'zh' && ch.why && (
            <p class="channel-head__why">
              <span class="muted">{t('channel.why')}：</span>
              {ch.why}
            </p>
          )}
          <div class="channel-head__actions">
            <a class="btn btn--primary" href={yt} target="_blank" rel="noopener">
              {t('channel.on_youtube')}
              <Icon.external />
            </a>
          </div>
        </div>
      </div>
      {p.series.length > 0 && p.page === 1 && (
        <Section title={t('home.series')}>
          <Scroller t={t} cls="shelf--series">
            {p.series.map((s) => (
              <SeriesCard s={s} lang={lang} t={t} />
            ))}
          </Scroller>
        </Section>
      )}
      <h2 class="section__title channel-page__tab">{t('search.videos')}</h2>
      {ch.site_videos > 0 && <TypeFilter t={t} current={p.current} active={p.type} />}
      {p.videos.length ? (
        <VideoGrid videos={p.videos} lang={lang} t={t} i18n={i18n} />
      ) : p.type ? (
        <TypeEmpty t={t} clear={withParam(p.current, 'type', null)} />
      ) : (
        <Empty>{t('channel.empty')}</Empty>
      )}
      <Pager base={withParam(p.current, 'page', null)} page={p.page} hasNext={p.videos.length === p.limit} t={t} max={CHANNEL_MAX_PAGE} />
    </div>
  )
}

// ------------------------------------------------------------------ the hero pages: /text /topic /practice /teacher

const entityBase = (e: Entity) => entityHref(e)
const withQuery = (base: string, params: Record<string, string | undefined>) => {
  const u = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v) u.set(k, v)
  const s = u.toString()
  return s ? `${base}?${s}` : base
}

/** The first talk of a tradition, larger: it sets the tone for the list below it. */
const LeadTalk = ({ v, lang, t, i18n }: V & { v: VideoCard }) => {
  const x = titleInfo(v, lang, i18n)
  const href = `/v/${v.video_id}`
  return (
    <article class="lead" data-nav-item data-video-id={v.video_id} data-channel-id={v.channel_id}>
      <a class="lead__thumb" href={href} tabindex={-1} aria-hidden="true">
        <Thumb id={v.video_id} sizes="lead" />
        {v.duration_sec ? <span class="card__dur">{duration(v.duration_sec)}</span> : null}
      </a>
      <div class="lead__text">
        <h4 class="lead__title">
          <a href={href} lang={x.titleLang} data-tr-title={v.video_id} data-tr-orig={x.fallback ? x.orig : undefined}>
            {x.title}
          </a>
        </h4>
        <OrigLine x={x} t={t} />
        <p class="talk__meta">
          <a class="talk__channel" href={channelHref(v.channel_handle, v.channel_id)} lang={v.orig_lang ?? undefined}>
            {v.channel_name}
          </a>
          {v.orig_lang && <span class="spoken">{t('video.spoken', { lang: spokenName(v.orig_lang, lang, t) })}</span>}
          {v.content_type && v.content_type !== 'other' && <span>{t(`ct.${v.content_type}`)}</span>}
          {v.restricted ? <span class="flag">{t('video.restricted_flag')}</span> : null}
        </p>
        {x.summary && x.summaryLang === lang && (
          <p class="lead__summary" lang={x.summaryLang}>
            {x.summary}
          </p>
        )}
      </div>
    </article>
  )
}

/** One tradition on a hero page: its name in the margin, its talks beside it. */
const Movement = ({ g, base, spoken, type, lang, t, i18n }: V & { g: TraditionGroup; base: string; spoken?: string; type?: string }) => {
  const [lead, ...rest] = g.videos
  return (
    <section class="movement" id={`t-${g.tradition}`}>
      <header class="movement__head">
        <h3 class="movement__name">
          <a href={`/tradition/${g.tradition}`}>{t(`tradition.${g.tradition}`)}</a>
        </h3>
        <p class="movement__count">{t('entity.videos', { n: n0(g.total, lang) })}</p>
        {g.total > g.videos.length && (
          <a class="movement__all" href={withQuery(base, { tradition: g.tradition, spoken, type })}>
            {t('entity.see_all')}
          </a>
        )}
      </header>
      <div class="movement__body" data-nav-list>
        {lead && <LeadTalk v={lead} lang={lang} t={t} i18n={i18n} />}
        {rest.length > 0 && (
          <div class="movement__rows">
            {rest.map((v) => (
              <TalkRow v={v} lang={lang} t={t} i18n={i18n} />
            ))}
          </div>
        )}
      </div>
    </section>
  )
}

export type SpokenCount = { lang: string; n: number }
export type CoEntity = Entity & { shared: number }

export const EntityPage = (
  p: V & {
    e: Entity
    gloss: { text: string; lang: string } | null
    groups: TraditionGroup[]
    spoken: SpokenCount[]
    spokenActive?: string
    traditionActive?: string
    typeActive?: string
    /** content types among this entity's videos (the spoken-language read's window), for the filter row */
    types?: string[]
    current: string
    list?: VideoCard[] // ?tradition= : one tradition, every talk, paged
    page: number
    limit: number
    co: CoEntity[]
  },
) => {
  const { t, lang, i18n, e, gloss, groups, spoken, spokenActive, traditionActive, typeActive } = p
  const type = typeActive
  const base = entityBase(e)
  const name = nameOf(e, lang)
  const coOf = (type: string) => p.co.filter((x) => x.type === type)
  const nTraditions = e.n_traditions
  const isTeacher = e.type === 'teacher'
  const coTypes = isTeacher ? ['text', 'topic', 'practice'] : e.type === 'text' ? ['teacher', 'topic', 'practice'] : ['text', 'teacher', 'topic', 'practice']
  const shown = groups.reduce((a, g) => a + g.total, 0)
  return (
    <div class="hero-page" data-type={e.type} data-bh-src="entity" data-bh-key={`${e.type}:${e.slug}`} data-bh-offset={(p.page - 1) * p.limit}>
      <header class="hero">
        <p class="hero__kind">
          <a href={e.type === 'practice' ? '/topics#practices' : `/${e.type === 'teacher' ? 'teachers' : e.type === 'text' ? 'texts' : 'topics'}`}>{t(`entity.${e.type}`)}</a>
          {isTeacher && e.tradition && <a href={`/tradition/${e.tradition}`}>{t(`tradition.${e.tradition}`)}</a>}
          {isTeacher && categoryLabel(e.school, t) && <span>{categoryLabel(e.school, t)}</span>}
          {isTeacher && e.years && <span>{e.years}</span>}
        </p>
        <h1 class="hero__name" lang={name.lang}>
          {name.text}
        </h1>
        <OriginalName e={e} lang={lang} t={t} size="l" />
        {gloss && (
          <p class="hero__gloss" lang={gloss.lang}>
            {gloss.text}
          </p>
        )}
        <p class="hero__facts">
          <span>{t('entity.videos', { n: n0(e.count, lang) })}</span>
          {nTraditions > 1 && <span>{t('entity.n_traditions', { n: nTraditions })}</span>}
          {spoken.length > 1 && <span>{t('entity.n_languages', { n: spoken.length })}</span>}
        </p>
        <p class="hero__follow">
          {isTeacher && <FollowButton k={`teacher:${e.slug}`} t={t} />}
          {/* Study a subject: this subject as a course (src/learn/router.tsx) */}
          <a class="btn btn--small learn-cta" href={`/learn?from=${encodeURIComponent(`${e.type}:${e.slug}`)}`}>
            <Icon.learn />
            <span>{isTeacher ? t('learn.cta_teacher') : t('learn.cta')}</span>
          </a>
        </p>
      </header>

      <section class="hero__study">
        <h2 class="hero__study-title">{isTeacher ? t('entity.talks') : t('entity.by_tradition')}</h2>
        {!traditionActive && groups.length > 1 && (
          <nav class="jump" aria-label={t('entity.by_tradition')}>
            {groups.map((g) => (
              <a class="jump__item" href={`#t-${g.tradition}`}>
                <span>{t(`tradition.${g.tradition}`)}</span>
                <span class="jump__n">{n0(g.total, lang)}</span>
              </a>
            ))}
          </nav>
        )}
        {spoken.length > 1 && (
          <FilterRow
            t={t}
            label={t('entity.spoken_filter')}
            items={[
              { href: withQuery(base, { tradition: traditionActive, type }), label: t('entity.spoken_all'), active: !spokenActive },
              ...spoken.map((s) => ({
                href: withQuery(base, { spoken: s.lang, tradition: traditionActive, type }),
                label: spokenName(s.lang, lang, t),
                count: s.n,
                active: spokenActive === s.lang,
              })),
            ]}
          />
        )}
        {(type || (p.types?.length ?? 0) > 1) && <TypeFilter t={t} current={p.current} active={type} types={p.types} />}

        {traditionActive ? (
          <>
            <div class="movement movement--list" id={`t-${traditionActive}`}>
              <header class="movement__head">
                <h3 class="movement__name">{t(`tradition.${traditionActive}`)}</h3>
                <a class="movement__all" href={withQuery(base, { spoken: spokenActive, type })}>
                  {t('entity.back_all')}
                </a>
              </header>
              <div class="movement__body" data-nav-list>
                <div class="movement__rows">
                  {(p.list ?? []).map((v) => (
                    <TalkRow v={v} lang={lang} t={t} i18n={i18n} />
                  ))}
                </div>
                {!(p.list ?? []).length &&
                  (type ? (
                    <TypeEmpty t={t} clear={withQuery(base, { tradition: traditionActive, spoken: spokenActive })} />
                  ) : (
                    <Empty
                      icon={Icon.globe}
                      title={spokenActive ? t('entity.none_filtered') : t('home.empty')}
                      action={
                        spokenActive && (
                          <a class="btn" href={withQuery(base, { tradition: traditionActive })}>
                            {t('entity.none_filtered_action')}
                          </a>
                        )
                      }
                    />
                  ))}
                <Pager base={withQuery(base, { tradition: traditionActive, spoken: spokenActive, type })} page={p.page} hasNext={(p.list ?? []).length === p.limit} t={t} />
              </div>
            </div>
          </>
        ) : groups.length ? (
          <>
            {(spokenActive || type) && (
              <p class="hero__filtered">
                {type
                  ? t(spokenActive ? 'type.filtered_spoken' : 'type.filtered', { n: n0(shown, lang), type: t(`ctp.${type}`), lang: spokenActive ? spokenName(spokenActive, lang, t) : '' })
                  : t('entity.filtered', { n: n0(shown, lang), lang: spokenName(spokenActive!, lang, t) })}
              </p>
            )}
            {groups.map((g) => (
              <Movement g={g} base={base} spoken={spokenActive} type={type} lang={lang} t={t} i18n={i18n} />
            ))}
          </>
        ) : type ? (
          <TypeEmpty t={t} clear={withQuery(base, { spoken: spokenActive })} />
        ) : (
          <Empty
            icon={spokenActive ? Icon.globe : undefined}
            title={spokenActive ? t('entity.none_filtered') : t('home.empty')}
            action={
              spokenActive && (
                <a class="btn" href={base}>
                  {t('entity.none_filtered_action')}
                </a>
              )
            }
          />
        )}
      </section>

      {!traditionActive &&
        coTypes
          .filter((type) => coOf(type).length)
          .map((type) => (
            <Section title={t(isTeacher ? `entity.co_teacher.${type}` : `entity.co.${type}`)} cls="hero__co">
              <EntityChips entities={coOf(type)} lang={lang} t={t} showType={false} />
            </Section>
          ))}
      {e.note && lang === 'zh' && (
        <details class="hero__note">
          <summary>{t('entity.note')}</summary>
          <p>{e.note}</p>
        </details>
      )}
    </div>
  )
}

// ------------------------------------------------------------------ index pages: /texts /teachers /topics

const IndexList = ({ entities, lang, t, gloss }: { entities: Entity[]; lang: Lang; t: T; gloss?: boolean }) => (
  <ul class="erows" data-nav-list>
    {entities.map((e) => (
      <EntityRow e={e} lang={lang} t={t} gloss={gloss} />
    ))}
  </ul>
)

const TRADITION_ORDER: readonly string[] = TRADITIONS
/** Groups by the entity's own tradition. "Across traditions" (pan) is a tradition of its own; an entity with none
 *  recorded (NULL, or a value the site does not know) goes to a neutral last group, never to pan. */
const OTHER_ORIGIN = 'other'
const byOrigin = (list: Entity[]) => {
  const m = new Map<string, Entity[]>()
  for (const e of list) {
    const k = e.tradition && TRADITION_ORDER.includes(e.tradition) ? e.tradition : OTHER_ORIGIN
    m.set(k, [...(m.get(k) ?? []), e])
  }
  return [...TRADITION_ORDER, OTHER_ORIGIN].filter((k) => m.has(k)).map((k) => ({ tradition: k, entities: m.get(k)! }))
}
const originTitle = (k: string, t: T) => (k === OTHER_ORIGIN ? t('index.other') : t(`tradition.${k}`))

export const TextsPage = (p: V & { subjects: Subject[]; texts: Entity[] }) => {
  const { t, lang } = p
  return (
    <div class="index-page">
      <PageHead title={t('nav.texts')} meta={t('texts.lede')} />
      {p.subjects.length > 0 && (
        <Section title={t('texts.cross')} cls="section--subjects">
          <Scroller t={t} cls="shelf--subjects">
            {p.subjects.map((s) => (
              <SubjectColumn e={s.e} rows={s.rows} lang={lang} t={t} />
            ))}
          </Scroller>
        </Section>
      )}
      {byOrigin(p.texts).map((g) => (
        <Section title={originTitle(g.tradition, t)} id={`origin-${g.tradition}`}>
          <IndexList entities={g.entities} lang={lang} t={t} />
        </Section>
      ))}
      {!p.texts.length && <Empty>{t('home.empty')}</Empty>}
    </div>
  )
}

export const TeachersPage = (p: V & { teachers: Entity[] }) => {
  const { t, lang } = p
  return (
    <div class="index-page">
      <PageHead title={t('nav.teachers')} meta={t('teachers.lede')} />
      {byOrigin(p.teachers).map((g) => (
        <Section title={originTitle(g.tradition, t)} id={`origin-${g.tradition}`}>
          <IndexList entities={g.entities} lang={lang} t={t} />
        </Section>
      ))}
      {!p.teachers.length && <Empty>{t('home.empty')}</Empty>}
    </div>
  )
}

export const TopicsPage = (p: V & { topics: Entity[]; practices: Entity[] }) => {
  const { t, lang } = p
  return (
    <div class="index-page">
      <PageHead title={t('nav.topics')} meta={t('topics.lede')} />
      {p.practices.length > 0 && (
        <Section title={t('topics.practices')} id="practices">
          <IndexList entities={p.practices} lang={lang} t={t} gloss />
        </Section>
      )}
      {p.topics.length > 0 && (
        <Section title={t('topics.subjects')} id="subjects">
          <IndexList entities={p.topics} lang={lang} t={t} gloss />
        </Section>
      )}
      {!p.topics.length && !p.practices.length && <Empty>{t('home.empty')}</Empty>}
    </div>
  )
}

// ------------------------------------------------------------------ tradition

export const TraditionPageView = (
  p: V & { tradition: string; data: TraditionData; stat?: { videos: number; channels: number }; page: number; limit: number; type?: string; current: string },
) => {
  const { t, lang, i18n, tradition, data, page, type } = p
  // a filtered view is the list alone: the shelves under it are the same as on the unfiltered page
  const first = page === 1 && !type
  return (
    <div class="tradition-page">
      <ChipsBar active={`tradition:${tradition}`} t={t} />
      <PageHead title={t(`tradition.${tradition}.long`)} meta={t(`tradition.${tradition}.lede`)}>
        {p.stat && (
          <p class="hero__facts">
            <span>{t('entity.videos', { n: n0(p.stat.videos, lang) })}</span>
            <span>{t('tax.n_channels', { n: n0(p.stat.channels, lang) })}</span>
          </p>
        )}
        <p class="hero__follow">
          <FollowButton k={`tradition:${tradition}`} t={t} />
        </p>
      </PageHead>
      {first && data.schools.length > 0 && (
        <div class="chips tradition-page__schools">
          {[...data.schools]
            .sort((a, b) => schoolOrder(a.school) - schoolOrder(b.school))
            .map((x) =>
              x.school ? (
                <a class="chip" href={`/s/${x.school}`}>
                  {t(`school.${x.school}`)}
                  <span class="chip__count">{x.channels}</span>
                </a>
              ) : (
                <span class="chip chip--static">
                  {t('school.general')}
                  <span class="chip__count">{x.channels}</span>
                </span>
              ),
            )}
        </div>
      )}
      <TypeFilter t={t} current={p.current} active={type} />
      <Section title={page === 1 ? t('tradition.best') : t('tradition.best_page', { page })}>
        {data.videos.length ? (
          <VideoGrid videos={data.videos} lang={lang} t={t} i18n={i18n} />
        ) : type ? (
          <TypeEmpty t={t} clear={withParam(p.current, 'type', null)} />
        ) : (
          <Empty>{t('home.empty')}</Empty>
        )}
        <Pager base={withParam(p.current, 'page', null)} page={page} hasNext={data.videos.length === p.limit} t={t} />
      </Section>
      {first && data.texts.length > 0 && (
        <Section title={t('nav.texts')} href="/texts" more={t('home.more')}>
          <EntityChips entities={data.texts} lang={lang} t={t} showType={false} />
        </Section>
      )}
      {first && data.teachers.length > 0 && (
        <Section title={t('nav.teachers')} href="/teachers" more={t('home.more')}>
          <EntityChips entities={data.teachers} lang={lang} t={t} showType={false} />
        </Section>
      )}
      {first && data.series.length > 0 && (
        <Section title={t('home.series')}>
          <Scroller t={t} cls="shelf--series">
            {data.series.map((s) => (
              <SeriesCard s={s} lang={lang} t={t} />
            ))}
          </Scroller>
        </Section>
      )}
      {first && data.practices.length > 0 && (
        <Section title={t('topics.practices')} href="/topics#practices" more={t('home.more')}>
          <EntityChips entities={data.practices} lang={lang} t={t} showType={false} />
        </Section>
      )}
      {first && data.topics.length > 0 && (
        <Section title={t('topics.subjects')} href="/topics" more={t('home.more')}>
          <EntityChips entities={data.topics} lang={lang} t={t} showType={false} />
        </Section>
      )}
      {first && data.channels.length > 0 && (
        <Section title={t('tax.channels')}>
          <div class="channel-list" data-nav-list>
            {data.channels.map((ch) => (
              <ChannelRow ch={ch} lang={lang} t={t} />
            ))}
          </div>
        </Section>
      )}
    </div>
  )
}

// ------------------------------------------------------------------ languages

export const LanguagesPage = (p: V & { stats: { lang: string; videos: number; channels: number }[] }) => {
  const { t, lang } = p
  return (
    <div class="languages-page">
      <PageHead title={t('nav.languages')} meta={t('languages.lede')} />
      {p.stats.length ? (
        <ul class="lang-list" data-nav-list>
          {p.stats.map((s) => {
            // the language's own name, then its name in the UI language when that is different (once, not twice)
            const name = spokenName(s.lang, lang, t)
            const own = AUTONYM[s.lang]
            return (
            <li data-nav-item>
              <a class="lang-row" href={`/language/${encodeURIComponent(s.lang)}`}>
                <span class="lang-row__own" lang={own ? s.lang : undefined}>
                  {own ?? name}
                </span>
                {own && own !== name && <span class="lang-row__name">{name}</span>}
                <span class="lang-row__counts">
                  <span>{t('entity.videos', { n: n0(s.videos, lang) })}</span>
                  <span>{t('tax.n_channels', { n: n0(s.channels, lang) })}</span>
                </span>
              </a>
            </li>
            )
          })}
        </ul>
      ) : (
        <Empty>{t('home.empty')}</Empty>
      )}
    </div>
  )
}

export const LanguagePage = (
  p: V & { code: string; stat?: { videos: number; channels: number }; videos: VideoCard[]; channels: Channel[]; series: Series[]; tradition?: string; type?: string; current: string; page: number; limit: number },
) => {
  const { t, lang, i18n, code, tradition, type } = p
  const base = `/language/${encodeURIComponent(code)}`
  const own = AUTONYM[code]
  const name = spokenName(code, lang, t)
  return (
    <div class="language-page">
      <PageHead title={own ?? name} titleLang={own ? code : undefined} kicker={<a href="/languages">{t('nav.languages')}</a>} meta={own && own !== name ? name : undefined}>
        {p.stat && (
          <p class="hero__facts">
            <span>{t('entity.videos', { n: n0(p.stat.videos, lang) })}</span>
            <span>{t('tax.n_channels', { n: n0(p.stat.channels, lang) })}</span>
          </p>
        )}
      </PageHead>
      <FilterRow
        t={t}
        label={t('nav.traditions')}
        items={[
          { href: withParam(p.current, 'tradition', null), label: t('nav.all'), active: !tradition },
          ...TRADITIONS.map((x) => ({ href: withParam(p.current, 'tradition', x), label: t(`tradition.${x}`), active: tradition === x })),
        ]}
      />
      <TypeFilter t={t} current={p.current} active={type} />
      <Section title={t('tradition.best')}>
        {p.videos.length ? (
          <VideoGrid videos={p.videos} lang={lang} t={t} i18n={i18n} />
        ) : type ? (
          <TypeEmpty t={t} clear={withParam(p.current, 'type', null)} />
        ) : (
          <Empty>{t('entity.none_filtered')}</Empty>
        )}
        <Pager base={withParam(p.current, 'page', null)} page={p.page} hasNext={p.videos.length === p.limit} t={t} />
      </Section>
      {p.page === 1 && p.series.length > 0 && (
        <Section title={t('home.series')}>
          <Scroller t={t} cls="shelf--series">
            {p.series.map((s) => (
              <SeriesCard s={s} lang={lang} t={t} />
            ))}
          </Scroller>
        </Section>
      )}
      {p.page === 1 && p.channels.length > 0 && (
        <Section title={t('tax.channels')}>
          <div class="channel-list" data-nav-list>
            {p.channels.map((ch) => (
              <ChannelRow ch={ch} lang={lang} t={t} />
            ))}
          </div>
        </Section>
      )}
    </div>
  )
}

// ------------------------------------------------------------------ series

export const SeriesPage = (p: V & { s: Series; videos: VideoCard[]; page: number; limit: number }) => {
  const { t, lang, i18n, s } = p
  const start = p.videos[0]
  return (
    <div class="series-page" data-bh-src="entity" data-bh-key={`series:${s.series_id}`} data-bh-offset={(p.page - 1) * p.limit}>
      <PageHead
        kicker={
          <a href={channelHref(s.channel_handle, s.channel_id)} lang={s.orig_lang ?? undefined}>
            {s.channel_name}
          </a>
        }
        title={s.title}
        titleLang={s.orig_lang ?? undefined}
      >
        <p class="hero__facts">
          <span>{t('series.n_parts', { n: s.n_videos })}</span>
          {s.total_sec ? <span>{totalTime(s.total_sec, t)}</span> : null}
          {s.orig_lang && <span>{t('video.spoken', { lang: spokenName(s.orig_lang, lang, t) })}</span>}
          {s.tradition && <a href={`/tradition/${s.tradition}`}>{t(`tradition.${s.tradition}`)}</a>}
        </p>
        <p class="series-page__start">
          {start && p.page === 1 && (
            <a class="btn btn--primary" href={`/v/${start.video_id}`}>
              {t('series.start')}
            </a>
          )}
          <FollowButton k={`series:${s.series_id}`} t={t} />
          <a class="btn btn--small learn-cta" href={`/learn?from=${encodeURIComponent(`series:${s.series_id}`)}`}>
            <Icon.learn />
            <span>{t('learn.cta_series')}</span>
          </a>
        </p>
      </PageHead>
      <div class="series-list" data-nav-list>
        {p.videos.map((v, i) => (
          <TalkRow v={v} lang={lang} t={t} i18n={i18n} part={v.series_part ?? (p.page - 1) * p.limit + i + 1} />
        ))}
      </div>
      <Pager base={`/series/${encodeURIComponent(s.series_id)}`} page={p.page} hasNext={p.videos.length === p.limit} t={t} max={100} />
    </div>
  )
}

// ------------------------------------------------------------------ watch

export type WatchSeries = { s: Series; index: number; total: number; prev?: VideoCard; next?: VideoCard }
export type WatchOthers = { e: Entity; groups: TraditionGroup[] }

const RestrictedNote = ({ t }: { t: T }) => <p class="note note--restricted">{t('video.restricted_note')}</p>

const SeriesNav = ({ series, lang, t, i18n }: V & { series: WatchSeries }) => {
  const { s, prev, next } = series
  const Step = ({ v, dir }: { v: VideoCard; dir: 'prev' | 'next' }) => {
    const x = titleInfo(v, lang, i18n)
    return (
      <a class={`series-step series-step--${dir}`} href={`/v/${v.video_id}`} rel={dir}>
        {dir === 'prev' && <Icon.chevLeft />}
        <span class="series-step__text">
          <span class="series-step__label">{t(`series.${dir}`)}</span>
          <span class="series-step__title" lang={x.titleLang} data-tr-title={v.video_id} data-tr-orig={x.fallback ? x.orig : undefined}>
            {x.title}
          </span>
        </span>
        {dir === 'next' && <Icon.chevRight />}
      </a>
    )
  }
  return (
    <nav class="series-nav" aria-label={t('home.series')}>
      <p class="series-nav__head">
        <a class="series-nav__name" href={`/series/${encodeURIComponent(s.series_id)}`} lang={s.orig_lang ?? undefined}>
          {s.title}
        </a>
        <span class="series-nav__pos">{t('series.part_of', { i: series.index + 1, n: series.total })}</span>
      </p>
      <div class="series-nav__steps">
        {prev ? <Step v={prev} dir="prev" /> : <span />}
        {next ? <Step v={next} dir="next" /> : <span />}
      </div>
    </nav>
  )
}

/** Terms in this video, each with the plain gloss from the glossary. */
const TermsInVideo = ({ terms, lang, t }: { terms: Entity[]; lang: Lang; t: T }) => {
  if (!terms.length) return null
  return (
    <section class="terms" aria-labelledby="terms-title" data-bh-src="chip">
      <h2 class="module-title" id="terms-title">
        {t('video.terms')}
      </h2>
      <dl class="terms__list">
        {terms.map((e) => {
          const n = nameOf(e, lang)
          const g = glossOf(e, lang)
          return (
            <div class="terms__item">
              <dt>
                <a href={entityHref(e)} lang={n.lang}>
                  {n.text}
                </a>
              </dt>
              {g && <dd lang={g.lang}>{g.text}</dd>}
            </div>
          )
        })}
      </dl>
    </section>
  )
}

const OtherTraditions = ({ others, lang, t, i18n }: V & { others: WatchOthers }) => {
  const n = nameOf(others.e, lang)
  const base = entityHref(others.e)
  return (
    <section class="others" aria-labelledby="others-title" data-bh-src="related">
      <h2 class="module-title" id="others-title">
        {t(others.e.type === 'text' ? 'video.others_text' : 'video.others_topic', { name: n.text })}
      </h2>
      {others.groups.map((g) => (
        <div class="others__group">
          <h3 class="others__tradition">
            <a href={`${base}#t-${g.tradition}`}>{t(`tradition.${g.tradition}`)}</a>
            <span class="others__n">{t('entity.videos', { n: n0(g.total, lang) })}</span>
          </h3>
          <div data-nav-list>
            {g.videos.map((v) => (
              <TalkRow v={v} lang={lang} t={t} i18n={i18n} />
            ))}
          </div>
        </div>
      ))}
      <p class="others__all">
        <a class="btn" href={base}>
          {t('video.others_all', { name: n.text })}
        </a>
      </p>
    </section>
  )
}

/** The watch page's companion (ai/entry.ts, after FashionTube's): the talk's ready questions and the field for one's own,
 *  one strip under the channel line; public/ai.js opens the answer under the questions, in place, while the talk keeps
 *  playing. gate "preview": hidden until public/app.js finds the preview cookie (the page is edge-cached, the same for
 *  everyone); then the old "Ask about this video" field of #ai-panel stays for everyone else. */
export type CompanionData = { gate: 'on' | 'preview'; qs: Ready[] }
const Companion = ({ t, c }: Pick<V, 't'> & { c: CompanionData }) => (
  <section class="companion" data-companion data-ai-gate={c.gate} data-close={t('nav.close')} hidden={c.gate === 'preview'} aria-labelledby="cq-title">
    <h2 class="companion__title" id="cq-title">
      <AiSpark size={16} />
      {t('cq.title')}
    </h2>
    {c.qs.length > 0 && (
      <ul class="companion__qs ask-row__chips">
        {c.qs.map((x) => (
          <li>
            <button class="ask-chip companion__q" type="button" data-q={x.q} data-qid={x.id} data-route={x.route} aria-expanded="false" dir="auto">
              {x.q}
            </button>
          </li>
        ))}
      </ul>
    )}
    <form class="companion__ask" data-companion-form>
      <label class="visually-hidden" for="cq-in">
        {t('cq.own_label')}
      </label>
      <input id="cq-in" class="companion__input" type="text" name="q" maxlength={500} placeholder={t('cq.own_ph')} autocomplete="off" enterkeyhint="send" required />
      <button class="companion__send ask-btn" type="submit">
        <span class="ask-btn__sheen" aria-hidden="true"></span>
        {t('cq.send')}
      </button>
    </form>
  </section>
)

export const WatchPage = (p: V & { v: VideoFull; entities: Entity[]; related: VideoCard[]; origin: string; series?: WatchSeries; others?: WatchOthers; companion?: CompanionData }) => {
  const { t, lang, v, i18n } = p
  const subLangs = (v.sub_langs ?? '').split(',').filter(Boolean)
  // where the transcript is: the site's own (ai_langs "subs:<lang>") first, then the export's tracks, original first
  const orig = transcriptKeys(v)[0] ?? null
  const hasTranscript = orig != null
  // YouTube's own captions (over the video) are never forced on (no cc_load_policy): they show when the viewer turns them
  // on, in the viewer's language when the video has it (cc_lang_pref), and watch.js turns them off while our band shows.
  const params = new URLSearchParams({ enablejsapi: '1', origin: p.origin, rel: '0', cc_lang_pref: youtubeCc(lang), hl: youtubeHl(lang), playsinline: '1' })
  // A talk with subtitles: YouTube's own full-screen button is off (its full screen shows the player alone, without the
  // band). The page's Full screen button puts player and band in full screen together (watch.js).
  if (hasTranscript) params.set('fs', '0')
  const x = titleInfo(v, lang, i18n)
  // kids: made for kids on YouTube (videos.made_for_kids = 1). The page then records nothing about the viewer: no history
  // entry, no For You signal, no watch time (YouTube API Services policies III.E.4.j). watch.js reads it.
  // track: not made for kids. The library keeps 1 for the videos YouTube marks made for kids (the 11-27 full refresh and
  // the daily ingest both write it) and leaves the rest null or 0, as `kids` above already reads it: only a video that is
  // not marked sends anonymous usage
  // statistics (public/beacon.js; lib/behavior.ts). A made-for-kids video's page sends nothing at all.
  const data = { id: v.video_id, channel_id: v.channel_id, entities: p.entities.map((e) => e.slug), sub_langs: subLangs, orig, lang, kids: v.made_for_kids === 1, track: v.made_for_kids !== 1, live: v.live_status === 'live', upcoming: v.live_status === 'upcoming' }
  const ch = channelHref(v.channel_handle, v.channel_id)
  const yt = `https://www.youtube.com/watch?v=${v.video_id}`
  const people = p.entities.filter((e) => e.type === 'teacher' || e.type === 'text')
  const terms = p.entities.filter((e) => e.type === 'topic' || e.type === 'practice')
  return (
    <div class="watch" data-transcript={hasTranscript ? 'yes' : 'no'} id="watch-root">
      {/* the stage: player and subtitle band, one block (cinema mode puts this element in full screen). The band is fused
          to the player's bottom edge, never over it: YouTube's Required Minimum Functionality forbids anything in front
          of any part of an embedded player, controls included. */}
      <div class="watch__stage" id="watch-stage">
        <div class="player">
          {/* the video's picture in the player's box, under the frame: there at once (the frame paints late and is not
              counted as content), covered by YouTube's player when it paints */}
          <Thumb cls="player__poster" id={v.video_id} sizes="poster" load="first" width={1280} height={720} />
          <iframe
            id="yt-player"
            class="player__frame"
            src={`https://www.youtube.com/embed/${v.video_id}?${params}`}
            title={t('video.player_title')}
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
            referrerpolicy="strict-origin-when-cross-origin"
            allowfullscreen={!hasTranscript}
          ></iframe>
        </div>
        <section class="sub-strip" id="sub-strip" data-state={hasTranscript ? 'idle' : 'none'} data-video-id={v.video_id} aria-label={t('video.sub_strip')}>
          <div class="sub-strip__text" aria-live="off">
            <p class="sub-strip__orig-row">
              <span class="ai-tag" id="sub-orig-tag" title={t('video.ai_asr_note')} hidden>
                {t('video.ai_asr')}
              </span>
              <span class="sub-strip__orig" id="sub-orig" lang={orig ?? undefined}>
                {t('video.sub_hint')}
              </span>
            </p>
            <p class="sub-strip__tr-row">
              <span class="ai-tag" id="sub-tr-tag" title={t('video.ai_tr_note')} hidden>
                {t('video.ai_tr')}
              </span>
              <span class="sub-strip__tr" id="sub-tr" lang={lang}></span>
            </p>
          </div>
          {/* no transcript: one quiet line that scrolls with the page (finding F15); the way to YouTube's auto-translate
              is a disclosure (works without JavaScript) */}
          <div class="sub-strip__none">
            <p class="sub-strip__none-title">{t('video.no_transcript_short')}</p>
            <details class="sub-strip__none-more">
              <summary>{t('video.no_transcript_more')}</summary>
              <p class="sub-strip__none-hint">{t('video.no_transcript_hint')}</p>
              <a class="btn btn--small sub-strip__yt" href={yt} target="_blank" rel="noopener">
                {t('video.open_youtube')}
                <Icon.external />
              </a>
            </details>
          </div>
          {/* always there (app.css hides it while the strip says "none"): a transcript registered after this page was
              cached is found by watch.js (GET /api/sub-state/:id), and the language choice is then ready */}
          <div class="sub-strip__tools">
            <label class="sub-strip__lang" title={t('video.sub_lang')}>
              <span class="visually-hidden">{t('video.sub_lang')}</span>
              <Icon.globe size={16} />
              <select id="sub-lang" name="sub-lang">
                <option value="off">{t('video.sub_off')}</option>
                {LANGS.map((l) => (
                  <option value={l.code} selected={l.code === lang} lang={l.code}>
                    {l.label}
                  </option>
                ))}
              </select>
            </label>
            {/* ai.js puts its translation status here, after the picker */}
            <div class="sub-strip__btns">
              {/* shown by watch.js only while there is a translation row to keep */}
              <button type="button" class="cap-btn" id="cap-only" aria-pressed="false" title={t('video.cap_only')} hidden>
                <Icon.captions />
                <span class="cap-btn__label">{t('video.cap_only')}</span>
              </button>
              <button type="button" class="cap-btn" id="cinema-btn" aria-pressed="false" title={t('video.cinema')} data-label-on={t('video.cinema_exit')} data-label-off={t('video.cinema')}>
                <Icon.expand />
                <Icon.shrink />
                <span class="cap-btn__label">{t('video.cinema')}</span>
              </button>
            </div>
          </div>
        </section>
        {/* YouTube's own full screen shows only the player: one line pointing to ours (wide screens; watch.js also says it
            once after the viewer leaves YouTube's full screen) */}
        <p class="cap-hint" id="cap-hint" hidden>
          {t('video.cinema_hint')}
        </p>
      </div>

      <section class="transcript" id="transcript" hidden={!hasTranscript} aria-labelledby="transcript-title">
        <div class="transcript__toolbar">
          {/* the section's label, not a heading: it comes before the page's h1 in the document (finding F17) */}
          <p class="transcript__title" id="transcript-title">
            {t('video.transcript')}
          </p>
          <label class="toggle">
            <input type="checkbox" id="follow-toggle" checked />
            <span>{t('video.follow')}</span>
          </label>
        </div>
        <p class="transcript__ai-note" id="transcript-asr-note" hidden>
          <span class="ai-tag">{t('video.ai_asr')}</span> {t('video.ai_asr_note')}
        </p>
        <p class="transcript__ai-note" id="transcript-ai-note" hidden>
          <span class="ai-tag">{t('video.ai_tr')}</span> {t('video.ai_tr_note')}
        </p>
        <ol class="transcript__list" id="transcript-list" aria-busy="true">
          <li class="transcript__loading">
            <span class="visually-hidden">{t('video.loading')}</span>
            {[88, 72, 95, 64, 80, 70].map((w) => (
              <span class="transcript__skeleton" aria-hidden="true">
                <span class="skeleton skeleton--time"></span>
                <span class="skeleton skeleton--line" style={`width:${w}%`}></span>
              </span>
            ))}
          </li>
        </ol>
      </section>

      <div class="watch__info">
        <h1 class="watch__title" dir="auto" lang={x.titleLang} data-tr-title={v.video_id} data-tr-orig={x.fallback ? x.orig : undefined}>
          {x.title}
        </h1>
        <p class="watch__orig" hidden={x.same}>
          <span class="ai-tag" title={t('video.ai_tr_note')}>
            {t('video.ai_tr')}
          </span>
          <span class="watch__orig-label">{t('video.orig_title')}</span>
          <span class="card__orig card__orig--inline" lang={x.origLang}>
            {x.orig}
          </span>
        </p>
        <div class="channel-line">
          <a class="channel-line__channel" href={ch}>
            <Avatar name={v.channel_name} src={v.channel_thumbnail} size={40} />
            <span class="channel-line__text">
              <span class="channel-line__name" lang={v.channel_language ?? undefined} dir="auto">
                {v.channel_name}
              </span>
              {(v.school || v.tradition) && <span class="channel-line__sub">{v.school ? t(`school.${v.school}`) : t(`tradition.${v.tradition}`)}</span>}
            </span>
          </a>
          <span class="channel-line__actions">
            <LaterButton id={v.video_id} t={t} label />
            <a class="btn" href={yt} target="_blank" rel="noopener">
              <Icon.external />
              {t('video.on_youtube')}
            </a>
          </span>
        </div>

        {v.restricted ? <RestrictedNote t={t} /> : null}
        {p.series && <SeriesNav series={p.series} lang={lang} t={t} i18n={i18n} />}
        {p.companion && <Companion t={t} c={p.companion} />}

        <section class="about-box" aria-label={t('video.summary')}>
          <p class="about-box__meta">
            <span>{shortDate(v.published_at, lang)}</span>
            {v.orig_lang && (
              <a class="spoken" href={`/language/${encodeURIComponent(v.orig_lang)}`}>
                {t('video.spoken', { lang: spokenName(v.orig_lang, lang, t) })}
              </a>
            )}
            {v.content_type && v.content_type !== 'other' && <span>{t(`ct.${v.content_type}`)}</span>}
            {v.tradition && <a href={`/tradition/${v.tradition}`}>{t(`tradition.${v.tradition}`)}</a>}
          </p>
          {people.length > 0 && (
            // data-bh-src chip: a name opened from this talk's page (public/beacon.js reads the name from the link)
            <div class="watch__entities" aria-label={t('video.entities')} data-bh-src="chip">
              <EntityChips entities={people} lang={lang} t={t} />
            </div>
          )}
          {x.summary && (
            <div class="summary">
              <h2 class="summary__title">
                {t('video.summary')}
                {x.summaryAi && (
                  <span class="ai-tag" title={t('video.ai_gen_note')}>
                    {t('video.ai_gen')}
                  </span>
                )}
              </h2>
              <p class="summary__text" lang={x.summaryLang} data-tr-summary={v.video_id}>
                {x.summary}
              </p>
            </div>
          )}
          {v.description && (
            <details class="description">
              <summary>
                <span class="visually-hidden">{t('video.description')}</span>
                <span class="description__preview" lang={v.orig_lang ?? undefined}>
                  {v.description.slice(0, 320)}
                </span>
                <span class="description__more">{t('video.more')}</span>
              </summary>
              <div class="description__body" lang={v.orig_lang ?? undefined}>
                {v.description}
              </div>
            </details>
          )}
        </section>
        <section id="ai-panel" class="ai-panel" hidden></section>
        <TermsInVideo terms={terms} lang={lang} t={t} />
        {p.others && p.others.groups.length > 0 && <OtherTraditions others={p.others} lang={lang} t={t} i18n={i18n} />}
      </div>

      {/* data-bh-src related: which related talk was opened from this one (public/beacon.js; the page's own video is the key) */}
      <aside class="watch__side" data-bh-src="related">
        {p.related.length > 0 && (
          <Section title={t('video.related')}>
            {/* beside the player on wide screens: the first row at once, after the poster (the page's main picture) */}
            <VideoGrid videos={p.related} lang={lang} t={t} i18n={i18n} compact lead="row" />
          </Section>
        )}
      </aside>
      <script id="watch-data" type="application/json">
        {raw(jsonForScript(data))}
      </script>
    </div>
  )
}

// ------------------------------------------------------------------ local (foryou / later / history)

export const LocalPage = (p: V & { kind: 'foryou' | 'later' | 'history'; accounts?: boolean }) => {
  const { t, kind } = p
  return (
    <div class="local-page" data-local={kind}>
      <PageHead title={t(`local.${kind}.title`)} meta={kind === 'foryou' ? t(p.accounts ? 'local.foryou.intro_account' : 'local.foryou.intro') : t(p.accounts ? 'local.stored_note_account' : 'local.stored_note')} />
      <div class="local-toolbar">
        <button class="btn btn--small" type="button" data-export>
          {t('local.export')}
        </button>
        <label class="btn btn--small">
          {t('local.import')}
          <input type="file" accept="application/json,.json" data-import hidden />
        </label>
        {kind !== 'foryou' && (
          <button class="btn btn--small btn--quiet" type="button" data-clear={kind}>
            {t('local.clear')}
          </button>
        )}
      </div>
      {kind === 'foryou' && (
        // what this browser follows (state.js follows; names from /api/follows), filled in by local.js
        <section class="section following" data-following hidden>
          <div class="section__head">
            <div>
              <h2 class="section__title">{t('follow.title')}</h2>
            </div>
          </div>
          <div class="chips" data-following-list></div>
        </section>
      )}
      {kind === 'foryou' ? (
        // For You is never empty: with no history yet it shows the essentials under this line
        <p class="local-note" id="local-empty" hidden>
          {t('local.foryou.empty')}
        </p>
      ) : (
        <Empty
          id="local-empty"
          hidden
          icon={kind === 'later' ? Icon.later : Icon.history}
          title={t(`local.${kind}.empty_title`)}
          help={
            kind === 'later' ? (
              // a key means nothing on a touch screen (finding F13): the touch line there, the key line elsewhere
              <>
                <span class="empty__keys">{t('local.later.empty')}</span>
                <span class="empty__touch">{t('local.later.empty_touch')}</span>
              </>
            ) : (
              t(`local.${kind}.empty`)
            )
          }
          action={
            <a class="btn" href="/">
              {t('local.empty_action')}
            </a>
          }
        />
      )}
      <div class="video-grid" id="local-list" data-nav-list aria-busy="true"></div>
    </div>
  )
}

// ------------------------------------------------------------------ about / 404

/** Put JSX (links) where a translated string has {name} placeholders; unknown names stay as text. */
const rich = (s: string, parts: Record<string, Child>): Child[] =>
  s.split(/(\{[a-z_]+\})/).map((seg) => {
    const m = /^\{([a-z_]+)\}$/.exec(seg)
    return m && m[1] in parts ? parts[m[1]] : seg
  })

const ExtLink = ({ href, children }: { href: string; children?: Child }) => (
  <a href={href} rel="noopener noreferrer">
    {children}
  </a>
)

export const AboutPage = (p: V & { meta: Record<string, string>; accounts?: boolean; agents?: boolean; repo?: string }) => {
  const { t, lang, meta } = p
  return (
    <div class="about">
      <PageHead title={t('about.title')} />
      <div class="prose">
        <p class="about__words">{t(claimKey('about.words'))}</p>
        <h2>{t('about.why.h')}</h2>
        <p>{t('about.why.p1')}</p>
        <p>{t('about.why.p2')}</p>
        <h2>{t('about.help.h')}</h2>
        <ul>
          <li>{t('about.help.read')}</li>
          <li>{t('about.help.plan')}</li>
          <li>{t('about.help.ask')}</li>
          <li>{t('about.help.subs')}</li>
        </ul>
        <h2>{t('about.next.h')}</h2>
        <p>{t('about.next.p1')}</p>
        <p>{t('about.next.p2')}</p>
        {p.repo && (
          <>
            <h2>{t('about.open.h')}</h2>
            <p>
              {rich(t('about.open.p'), {
                a: (
                  <a href={p.repo} rel="noopener">
                    {t('about.open.link')}
                  </a>
                ),
              })}
            </p>
          </>
        )}
        {p.agents && (
          <>
            <h2>{t('about.agents.h')}</h2>
            <p>{rich(t('about.agents.p'), { a: <a href="/agents">{t('about.agents.link')}</a> })}</p>
          </>
        )}
        <h2>{t('about.channels.h')}</h2>
        <p>{t('about.channels.p')}</p>
        <h2>{t('about.essence.h')}</h2>
        <p>{t('about.essence.p')}</p>
        <h2>{t('about.translation.h')}</h2>
        <p>{t('about.translation.p1')}</p>
        <p>{t('about.translation.p2')}</p>
        <p>{t('about.translation.p3')}</p>
        <h2>{t('about.ai.h')}</h2>
        <p>{t('about.ai.p')}</p>
        <h2>{t('about.video.h')}</h2>
        <p>{t('about.video.p')}</p>
        <p>{t(p.accounts ? 'about.local_account' : 'about.local')}</p>
        <p>{t('footer.disclaimer')}</p>
        <p class="legal-links">
          <a href="/privacy">{t('nav.privacy')}</a>
          <a href="/terms">{t('nav.terms')}</a>
        </p>
        {meta.exported_at && (
          <p class="muted">
            {t('about.stats', {
              channels: Number(meta.channels ?? 0).toLocaleString(lang),
              videos: Number(meta.videos ?? 0).toLocaleString(lang),
              when: shortDate(meta.exported_at, lang),
            })}
          </p>
        )}
        <h2>{t('about.shortcuts')}</h2>
        <KeyList
          t={t}
          rows={[
            [['j', 'k'], 'keys.jk'],
            [['Enter'], 'keys.enter'],
            [['/'], 'keys.slash'],
            [['l'], 'keys.l'],
            [['Space'], 'keys.space'],
            [['?'], 'keys.help'],
          ]}
        />
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ legal (/privacy, /terms)

/** Date shown at the top of both legal pages; bump it whenever their text changes. */
export const LEGAL_UPDATED = '2026-12-04'

const LEGAL_LINKS = {
  ytTerms: 'https://www.youtube.com/t/terms',
  googlePrivacy: 'http://www.google.com/policies/privacy', // the exact URL the YouTube API Services policies (III.A.2.c) ask for
  cfPrivacy: 'https://www.cloudflare.com/privacypolicy/',
  turnstile: 'https://www.cloudflare.com/turnstile-privacy-policy/',
}

/** How to reach the operator: var CONTACT_EMAIL (wrangler.jsonc). Unset, the pages say an address is coming. */
type LegalProps = V & { contact?: string; operator?: string; accounts?: boolean; passes?: boolean; agents?: boolean; stats?: boolean }
/** The legal pages' date while the agent access is on (they then have a section on it). */
export const LEGAL_UPDATED_AGENTS = '2026-12-08'
/** The privacy page's date once passes are on (PASSES_OPEN not off): it then describes passes and invitations. */
export const LEGAL_UPDATED_PASSES = '2026-12-07'
/** The legal pages' date with accounts open (they then describe accounts: what is stored, how long, deletion). */
export const LEGAL_UPDATED_ACCOUNTS = '2026-12-04'
/** The privacy page's date while the usage statistics are on (BEHAVIOR_LOG): it then has a section on them. */
export const LEGAL_UPDATED_STATS = '2026-12-08'
/** The date the privacy page shows: the latest of the dates of the sections it has. */
export const privacyUpdated = (o: { accounts?: boolean; passes?: boolean; agents?: boolean; stats?: boolean }) =>
  [LEGAL_UPDATED, o.accounts && LEGAL_UPDATED_ACCOUNTS, o.accounts && o.passes && LEGAL_UPDATED_PASSES, o.agents && LEGAL_UPDATED_AGENTS, o.stats && LEGAL_UPDATED_STATS]
    .filter((d): d is string => !!d)
    .sort()
    .at(-1)!
/** A legal string's accounts wording (key + "_account") while accounts are open, else the key itself. */
const acct = (key: string, on?: boolean) => (on ? `${key}_account` : key)
/** "DharmaTube is run by …", only when the owner has set OPERATOR_IDENTITY (nothing is made up in its place). */
const OperatorLine = ({ t, operator }: { t: T; operator?: string }) => (operator ? <p>{t('legal.operator', { operator })}</p> : null)
const contactLink = (t: T, email?: string) =>
  email ? <a href={`mailto:${email}`}>{email}</a> : <>{t('legal.contact_pending')}</>

const LegalSection = ({ title, children }: { title: string; children?: Child }) => (
  <section>
    <h2>{title}</h2>
    {children}
  </section>
)

export const PrivacyPage = ({ t, contact, operator, accounts, passes, agents, stats }: LegalProps) => {
  const withPasses = !!(accounts && passes)
  const links = {
    contact: contactLink(t, contact),
    yt_terms: <ExtLink href={LEGAL_LINKS.ytTerms}>{t('privacy.yt.terms')}</ExtLink>,
    g_privacy: <ExtLink href={LEGAL_LINKS.googlePrivacy}>{t('privacy.yt.privacy')}</ExtLink>,
    cf_privacy: <ExtLink href={LEGAL_LINKS.cfPrivacy}>{t('privacy.host.cf')}</ExtLink>,
    turnstile: <ExtLink href={LEGAL_LINKS.turnstile}>{t('privacy.limits.link')}</ExtLink>,
  }
  return (
    <div class="legal">
      <PageHead title={t('privacy.title')} meta={t('legal.updated', { date: privacyUpdated({ accounts, passes, agents, stats }) })} />
      <div class="prose">
        <LegalSection title={t('privacy.what.h')}>
          <p>{t('privacy.what.p')}</p>
          <OperatorLine t={t} operator={operator} />
        </LegalSection>
        <LegalSection title={t('privacy.yt.h')}>
          <p>{t('privacy.yt.p1')}</p>
          <p>{rich(t('privacy.yt.p2'), links)}</p>
        </LegalSection>
        <LegalSection title={t('privacy.local.h')}>
          <p>{t(acct('privacy.local.p1', accounts))}</p>
          <p>{t('privacy.local.p2')}</p>
        </LegalSection>
        {/* accounts (src/account/): what an account holds, the cookie, the code, how long, deletion */}
        {accounts && (
          <LegalSection title={t('privacy.account.h')}>
            <p>{t('privacy.account.p1')}</p>
            <p>{t('privacy.account.p2')}</p>
            <p>{t('privacy.account.p3')}</p>
            <p>{t('privacy.account.p4')}</p>
            <p>{t('privacy.account.p5')}</p>
          </LegalSection>
        )}
        {/* passes and invitations (src/passes/): what is kept, for how long, and what an organisation can know */}
        {withPasses && (
          <LegalSection title={t('privacy.pass.h')}>
            <p>{t('privacy.pass.p1')}</p>
            <p>{t('privacy.pass.p2')}</p>
            <p>{t('privacy.pass.p3')}</p>
            <p>{t('privacy.pass.p4')}</p>
            <p>{t('privacy.pass.p5')}</p>
          </LegalSection>
        )}
        <LegalSection title={t('privacy.cookies.h')}>
          <p>{t(acct('privacy.cookies.p', accounts))}</p>
        </LegalSection>
        <LegalSection title={t('privacy.ai.h')}>
          <p>{t('privacy.ai.p')}</p>
        </LegalSection>
        {/* Study a subject (src/learn/): what a study plan request sends, where the plan is kept and who can open it */}
        <LegalSection title={t('privacy.learn.h')}>
          <p>{t('privacy.learn.p')}</p>
        </LegalSection>
        {/* the anonymous usage statistics (lib/behavior.ts, public/beacon.js): what is counted, what is kept, for how long */}
        {stats && (
          <LegalSection title={t('privacy.stats.h')}>
            <p>{t('privacy.stats.p1')}</p>
            <p>{t('privacy.stats.p2')}</p>
            <p>{t('privacy.stats.p3')}</p>
            <p>{t('privacy.stats.p4')}</p>
          </LegalSection>
        )}
        <LegalSection title={t('privacy.limits.h')}>
          <p>{rich(t(acct('privacy.limits.p', accounts)), links)}</p>
        </LegalSection>
        {agents && (
          <LegalSection title={t('privacy.agents.h')}>
            <p>{t('privacy.agents.p')}</p>
          </LegalSection>
        )}
        <LegalSection title={t('privacy.host.h')}>
          <p>{rich(t('privacy.host.p'), links)}</p>
        </LegalSection>
        <LegalSection title={t('privacy.logs.h')}>
          <p>{t('privacy.logs.p')}</p>
        </LegalSection>
        <LegalSection title={t('privacy.others.h')}>
          <p>{t('privacy.others.p')}</p>
        </LegalSection>
        <LegalSection title={t('privacy.kids.h')}>
          <p>{t('privacy.kids.p')}</p>
        </LegalSection>
        <LegalSection title={t('privacy.none.h')}>
          <p>{t(stats ? 'privacy.none.p_stats' : 'privacy.none.p')}</p>
        </LegalSection>
        <LegalSection title={t('privacy.clear.h')}>
          <p>{t(acct('privacy.clear.p', accounts))}</p>
        </LegalSection>
        <LegalSection title={t('privacy.rights.h')}>
          <p>{rich(t('privacy.rights.p'), links)}</p>
        </LegalSection>
        <LegalSection title={t('privacy.change.h')}>
          <p>{t('privacy.change.p')}</p>
        </LegalSection>
        <LegalSection title={t('privacy.contact.h')}>
          <p>{rich(t('privacy.contact.p'), links)}</p>
        </LegalSection>
        <p class="muted">{t('privacy.marks')}</p>
        <p class="legal-links">{rich(t('legal.see_also'), { a: <a href="/terms">{t('nav.terms')}</a>, b: <a href="/about">{t('nav.about')}</a> })}</p>
      </div>
    </div>
  )
}

export const TermsPage = ({ t, contact, operator, accounts, agents }: LegalProps) => {
  const links = {
    contact: contactLink(t, contact),
    yt_terms: <ExtLink href={LEGAL_LINKS.ytTerms}>{t('privacy.yt.terms')}</ExtLink>,
    privacy: <a href="/privacy">{t('terms.privacy_link')}</a>,
  }
  return (
    <div class="legal">
      <PageHead title={t('terms.title')} meta={t('legal.updated', { date: agents ? LEGAL_UPDATED_AGENTS : accounts ? LEGAL_UPDATED_ACCOUNTS : LEGAL_UPDATED })} />
      <div class="prose">
        <p>{rich(t('terms.intro'), links)}</p>
        <OperatorLine t={t} operator={operator} />
        <LegalSection title={t('terms.asis.h')}>
          <p>{t('terms.asis.p')}</p>
        </LegalSection>
        <LegalSection title={t('terms.links.h')}>
          <p>{t('terms.links.p')}</p>
        </LegalSection>
        <LegalSection title={t('terms.owners.h')}>
          <p>{rich(t('terms.owners.p'), links)}</p>
        </LegalSection>
        {/* takedown and opt-out (security audit P1-6): who may ask, how, what is removed, how soon; while CONTACT_EMAIL
            is empty the page promises no address */}
        <LegalSection title={t('terms.removal.h')}>
          <p>{t('terms.removal.who')}</p>
          <p>{contact ? rich(t('terms.removal.how'), links) : t('terms.removal.pending')}</p>
          <p>{t('terms.removal.what')}</p>
          <p>{t('terms.removal.when')}</p>
        </LegalSection>
        <LegalSection title={t('terms.ai.h')}>
          <p>{t('terms.ai.p')}</p>
        </LegalSection>
        {agents && (
          <LegalSection title={t('terms.agents.h')}>
            <p>{t('terms.agents.p')}</p>
          </LegalSection>
        )}
        {accounts && (
          <LegalSection title={t('terms.account.h')}>
            <p>{t('terms.account.p')}</p>
          </LegalSection>
        )}
        <LegalSection title={t('terms.change.h')}>
          <p>{t('terms.change.p')}</p>
        </LegalSection>
        <LegalSection title={t('terms.law.h')}>
          <p>{t('terms.law.p')}</p>
        </LegalSection>
        <p>{rich(t('terms.privacy'), links)}</p>
        <p class="muted">{t('privacy.marks')}</p>
        <p class="legal-links">{rich(t('legal.see_also'), { a: <a href="/privacy">{t('nav.privacy')}</a>, b: <a href="/about">{t('nav.about')}</a> })}</p>
      </div>
    </div>
  )
}

/** The limit page (429: this visitor's own minute is used up), in the 404 page's parts: what happened in one sentence,
 *  then "Try again" (`again`: this same address) and the way home. index.tsx rateLimited renders it without reading D1
 *  or KV. (The busy page, 503, is lib/page-cache barePage.) */
export const LimitPage = ({ t, again }: Pick<V, 't'> & { again: string }) => (
  <div class="notfound">
    <PageHead title={t('wait.limit.title')} meta={t('wait.limit.body')} />
    <p class="channel-line__actions">
      <a class="btn btn--primary" href={again} rel="nofollow">
        {t('wait.retry')}
      </a>
      <a class="btn" href="/">
        <Icon.chevLeft /> {SITE_NAME}
      </a>
    </p>
  </div>
)

export const NotFoundPage = ({ t }: V) => (
  <div class="notfound">
    <PageHead title={t('notfound.title')} meta={t('notfound.body')} />
    <p>
      <a class="btn" href="/">
        <Icon.chevLeft /> {SITE_NAME}
      </a>
    </p>
  </div>
)
