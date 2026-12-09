import { SITE_NAME } from '../lib/brand'
import type { Child } from 'hono/jsx'
import { raw } from 'hono/html'
import { LANGS, dictFor, htmlLang, type Lang, type T } from '../i18n'
import { jsonForScript } from '../lib/format'
import { canonicalUrl, jsonLdText, langAlternates, type ShareImage } from '../lib/seo'
import { Icon, NAV_TRADITIONS } from './components'
import { claimKey } from '../lib/claims'
import { type FloatCtx, type Gate, pageAsks } from '../ai/entry'

export const ASSET_VERSION = '31'
/** The brand files (public/brand/*, public/favicon.svg) are cached for a week under their own names (public/_headers), so
 *  every link to them carries ?v=BRAND_VERSION: bump it whenever one of them changes. Keep in step: the two content:url()
 *  lines of public/app.css (.brand__logo) and the icon URLs in public/manifest.webmanifest. 2: the bodhi leaf (2026-12-07). */
export const BRAND_VERSION = '3'
export const brandAsset = (p: string) => `${p}?v=${BRAND_VERSION}`
/** The answer styles, linked in the head of pages that show answers at load (/ask) so nothing paints unstyled.
 *  The search and watch pages load them from ai.js (ensureCss) when an answer is shown. Keep the version in step with
 *  ensureCss() in public/ai.js, which skips its own link when it finds data-ai-css. */
export const AI_CSS_HREF = '/ai.css?v=27'
const asset = (p: string) => `${p}?v=${ASSET_VERSION}`

/** Pages with names in the serif at the top (hero pages, the /texts subject columns): Literata's Latin file is fetched
 *  from the head, so it is usually there by first paint (finding F9; the metric-matched fallback in app.css keeps the
 *  page still when it is not). The home page has none since 2026-12-04 (it opens with pictures). */
const SERIF_PAGES = new Set(['entity', 'texts'])
const SERIF_FONT = '/fonts/literata-latin-wght-normal.woff2'

/** The modules app.js imports (public/app.js head). Keep in step with its import lines. */
const MODULE_PRELOADS = ['/state.js', '/i18n.js', '/feedback.js']

/** UI strings the client modules need (prefix match). */
const CLIENT_PREFIXES = ['video.', 'local.', 'time.', 'keys.', 'nav.', 'live.', 'search.', 'ui.', 'follow.', 'continue.']
/** ... and single strings they share with the server pages. */
const CLIENT_KEYS = new Set([
  'entity.teacher', 'entity.text', 'entity.topic', 'entity.practice', 'entity.videos',
  // Study a subject: what public/learn.js and learn-state.js draw (the course bar, the shelves, the build page)
  ...['mark', 'marked', 'progress', 'resume', 'start', 'copied', 'failed', 'limit', 'excluded', 'remove', 'bar_pos', 'next', 'back', 'continue', 'done_all'].map((k) => `learn.${k}`),
])

/** Which brand files exist in public/brand (checked once per isolate; assets are fixed per deploy). */
export type Brand = { logo: boolean; logoDark: boolean }

export type LayoutProps = {
  lang: Lang
  dir: 'ltr' | 'rtl'
  t: T
  title?: string
  description?: string
  docTitle?: string // the whole <title> when it is not "<title> · DharmaTube" (home)
  image?: ShareImage // link-preview image, absolute URL with its size (a video's thumbnail); default /brand/share.png
  ogType?: string // og:type (video pages: video.other); default website
  canonical?: string | false // default: lib/seo.ts canonicalUrl(origin, here); false = none (error pages)
  noindex?: boolean // <meta name="robots" content="noindex,follow">, and no canonical or alternates (lib/params noindexPage)
  jsonLd?: object[] // schema.org nodes for one JSON-LD graph in the head (lib/seo.ts)
  /** the page's main picture (search: the first result; watch: the poster), fetched from the head first; with the
   *  srcset and sizes of its <img> when it has them, so the file preloaded is the one the picture takes */
  preload?: string | { href: string; srcset: string; sizes: string }
  origin?: string // scheme + host of this request: link previews need absolute URLs
  page: string // body[data-page]; also marks the active nav item
  nav?: string // active nav item when it differs from page (a text page -> texts)
  q?: string
  fixture?: boolean
  brand?: Brand
  railCollapsed?: boolean // remembered choice (cookie), desktop only
  here?: string // path + query of this request: the language links keep it
  scripts?: string[] // extra module scripts in /public
  accounts?: boolean // accounts are open (account/session.ts accountsOpen): the entries to /account and /account.js
  agents?: boolean // the agent access is on (access/switch.ts accessOn): the footer's link to /agents
  repo?: string // the public source repository (REPO_URL, lib/repo.ts): the footer's Source link; unset = none
  /** the kind of page the anonymous usage statistics count (lib/behavior.ts pageKindOf), when they are on (BEHAVIOR_LOG):
   *  the page then loads public/beacon.js; unset = no beacon */
  stats?: string
  askFloat?: Gate // AI_FLOAT (ai/entry.ts): the round Ask button ("preview": shown by public/app.js only with the cookie)
  ask?: FloatCtx // the button's questions about where the visitor is; default: where to start, meditation, the Four Noble Truths
  head?: Child
  children?: Child
}

type NavItem = { key: string; href: string; label: string; icon: () => Child }
const studyNav = (t: T): NavItem[] => [
  { key: 'home', href: '/', label: t('nav.home'), icon: Icon.home },
  { key: 'texts', href: '/texts', label: t('nav.texts'), icon: Icon.book },
  { key: 'teachers', href: '/teachers', label: t('nav.teachers'), icon: Icon.teacher },
  { key: 'topics', href: '/topics', label: t('nav.topics'), icon: Icon.topic },
  { key: 'languages', href: '/languages', label: t('nav.languages'), icon: Icon.globe },
  { key: 'live', href: '/live', label: t('nav.live'), icon: Icon.live },
]
const youNav = (t: T): NavItem[] => [
  { key: 'learn', href: '/learn', label: t('nav.learn'), icon: Icon.learn },
  { key: 'foryou', href: '/foryou', label: t('nav.foryou'), icon: Icon.foryou },
  { key: 'later', href: '/later', label: t('nav.later'), icon: Icon.later },
  { key: 'history', href: '/history', label: t('nav.history'), icon: Icon.history },
]

/** The UI languages in switcher order. */
const LANG_CHOICES = LANGS.map((l) => ({ code: l.code, label: l.label }))
/** Each UI language's code and its BCP 47 tag (hreflang). */
const LANG_TAGS = LANGS.map((l) => ({ code: l.code, tag: htmlLang(l.code) }))
/** The current URL with ?lang=<code>: a plain link, so switching works without JavaScript (the server keeps the cookie). */
export const langHref = (here: string, code: string) => {
  const u = new URL(here || '/', 'https://dharmatube.invalid')
  u.searchParams.set('lang', code)
  return u.pathname + u.search
}

/** Header language switcher: a round translate button that opens a small menu (a <details> disclosure of links, so
 *  it works without JavaScript; app.js adds Escape, outside click, arrow keys and focus). */
const LangMenu = ({ lang, t, here }: { lang: Lang; t: T; here: string }) => {
  const current = LANGS.find((l) => l.code === lang)?.label ?? lang
  return (
    <details class="lang-menu" data-lang-menu>
      <summary class="icon-btn lang-menu__btn" aria-label={t('nav.language_now', { name: current })} title={t('nav.language')}>
        <Icon.translate />
      </summary>
      <ul class="lang-menu__panel" aria-label={t('nav.language')}>
        {LANG_CHOICES.map((l) => (
          <li>
            <a class="lang-menu__item" href={langHref(here, l.code)} hreflang={htmlLang(l.code)} lang={htmlLang(l.code)} data-lang={l.code} aria-current={l.code === lang ? 'true' : undefined}>
              <span>{l.label}</span>
              {l.code === lang && <Icon.check />}
            </a>
          </li>
        ))}
      </ul>
    </details>
  )
}

/** The Ask button's sparkle: one large and two small stars as separate boxes, so each can twinkle on the compositor
 *  (transform and opacity), slightly out of phase. Stroked with the AI gradient (#ai-grad, defined once in Layout). */
const STAR_PATHS = [
  'M10 4.5c.5 3.6 2 5.1 5.5 5.6-3.5.5-5 2-5.5 5.6-.5-3.6-2-5.1-5.5-5.6 3.5-.5 5-2 5.5-5.6Z',
  'M17.5 3.5c.2 1.3.8 1.9 2 2-1.2.2-1.8.8-2 2-.2-1.2-.8-1.8-2-2 1.2-.1 1.8-.7 2-2Z',
  'M17 14.5c.2 1.4.9 2.1 2.3 2.3-1.4.2-2.1.9-2.3 2.3-.2-1.4-.9-2.1-2.3-2.3 1.4-.2 2.1-.9 2.3-2.3Z',
]
const AskSparkle = () => (
  <span class="ask-spark" aria-hidden="true">
    {STAR_PATHS.map((d, i) => (
      <svg class={`ask-spark__star ask-spark__star--${i}`} viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="url(#ai-grad)" stroke-width="1.8" stroke-linejoin="round">
        <path d={d} />
      </svg>
    ))}
  </span>
)
/** The warm-to-violet gradient of the AI ring, for SVG strokes (stop colours come from CSS variables, per theme). */
const AiDefs = () => (
  <svg class="ai-defs" width="0" height="0" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id="ai-grad" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" class="ai-grad__a" />
        <stop offset="0.55" class="ai-grad__b" />
        <stop offset="1" class="ai-grad__c" />
      </linearGradient>
    </defs>
  </svg>
)

/** Logo lockup (611.81 × 100: the bodhi leaf and the wordmark) at --logo-h. One file is downloaded: the dark one comes
 *  from a <picture> source for the dark colour scheme (a hidden second <img> would be downloaded too); app.css swaps it
 *  by `content` under [data-theme]. */
const Brandmark = ({ brand }: { brand?: Brand }) =>
  brand?.logo ? (
    <picture>
      {brand.logoDark && <source srcset={brandAsset('/brand/logo-dark.svg')} media="(prefers-color-scheme: dark)" />}
      <img class="brand__logo" src={brandAsset('/brand/logo.svg')} alt={SITE_NAME} width="170" height="28" />
    </picture>
  ) : (
    <span class="brand__word">{SITE_NAME}</span>
  )

export const Header = ({ t, lang, q, title, brand, here, accounts }: Pick<LayoutProps, 't' | 'lang' | 'q' | 'title' | 'brand' | 'here' | 'accounts'>) => (
  <header class="appbar glass glass--bar" id="appbar">
    <div class="appbar__row">
      <div class="appbar__start">
        <button class="icon-btn appbar__menu" type="button" data-rail-toggle aria-label={t('nav.menu')} aria-controls="rail" aria-expanded="false">
          <Icon.menu />
        </button>
        <a class="brand" href="/" aria-label={SITE_NAME}>
          <Brandmark brand={brand} />
        </a>
      </div>
      {title && (
        <span class="appbar__title" aria-hidden="true">
          {title}
        </span>
      )}
      {/* Search or ask (YouTube's pattern): Enter searches; the sparkle button sends the same text to /ask.
          The hidden first submit button is the form's default button, so Enter never goes to /ask.
          .ai-ring: the lights travelling along the outline; .ask-hint: rotating example questions drawn over the empty
          field by app.js (aria-hidden; the real placeholder stays for screen readers and without JavaScript). */}
      <form class="search-form" action="/search" method="get" role="search">
        <span class="ai-ring" aria-hidden="true"></span>
        <span class="search-form__icon">
          <Icon.search size={20} />
        </span>
        <span class="search-form__field">
          <input
            id="search-input"
            class="search-form__input"
            type="search"
            name="q"
            value={q ?? ''}
            placeholder={t('nav.search_placeholder')}
            aria-label={t('nav.search_placeholder')}
            autocomplete="off"
            enterkeyhint="search"
            maxlength={500}
          />
          <span class="ask-hint" aria-hidden="true"></span>
        </span>
        <button class="search-form__submit visually-hidden" type="submit" tabindex={-1}>
          {t('nav.search')}
        </button>
        {/* "/" focuses the field; while it is focused and empty, → takes the example shown (app.js) */}
        <kbd class="search-form__kbd" aria-hidden="true">
          <span class="search-form__kbd-slash">/</span>
          <span class="search-form__kbd-tab">→</span>
        </kbd>
        <button class="search-form__ask ask-btn" type="submit" formaction="/ask" title={t('nav.ask_hint')}>
          <AskSparkle />
          <span class="search-form__ask-label">{t('nav.ask')}</span>
          <span class="search-form__ask-short" aria-hidden="true">
            {t('nav.ask_short')}
          </span>
        </button>
      </form>
      <div class="header-tools">
        <LangMenu lang={lang} t={t} here={here ?? '/'} />
        <button class="icon-btn" type="button" data-help-open aria-label={t('nav.help')} title={t('nav.help')}>
          <Icon.help />
        </button>
        {/* The same for everyone (pages are edge-cached): /account.js marks it signed in from the browser's own note, in
            the same 40 px box, so nothing moves. Phones reach /account from the More tab. */}
        {accounts && (
          <a class="icon-btn acct-btn" href="/account" data-acct-btn aria-label={t('nav.account')} title={t('nav.account')} data-label-in={t('nav.account_in')}>
            <Icon.account />
            <span class="acct-btn__initial" aria-hidden="true"></span>
          </a>
        )}
      </div>
    </div>
  </header>
)

const RailLink = ({ n, active }: { n: NavItem; active: string }) => (
  <a class={n.key === active ? 'rail__item is-active' : 'rail__item'} href={n.href} aria-current={n.key === active ? 'page' : undefined}>
    {n.icon()}
    <span class="rail__label">{n.label}</span>
  </a>
)

/** Desktop / tablet left rail. Solid (not glass): it sits beside the content, not over it. */
export const Rail = ({ t, active, accounts }: { t: T; active: string; accounts?: boolean }) => (
  <nav class="rail" id="rail" aria-label={t('nav.main')}>
    <div class="rail__group rail__group--primary">
      {studyNav(t).map((n) => (
        <RailLink n={n} active={active} />
      ))}
    </div>
    <div class="rail__group rail__group--primary">
      {youNav(t).map((n) => (
        <RailLink n={n} active={active} />
      ))}
    </div>
    {/* a labelled group, not a heading: the page's own h1 is the first heading (finding F17) */}
    <div class="rail__group rail__group--shelves" role="group" aria-labelledby="rail-traditions">
      <p class="rail__heading" id="rail-traditions">
        {t('nav.traditions')}
      </p>
      {NAV_TRADITIONS.map((x) => (
        <a class={`tradition:${x}` === active ? 'rail__item rail__item--shelf is-active' : 'rail__item rail__item--shelf'} href={`/tradition/${x}`}>
          <Icon.tradition />
          <span class="rail__label">{t(`tradition.${x}`)}</span>
        </a>
      ))}
      <a class={active === 'browse' ? 'rail__item rail__item--shelf is-active' : 'rail__item rail__item--shelf'} href="/browse" aria-current={active === 'browse' ? 'page' : undefined}>
        <Icon.more />
        <span class="rail__label">{t('nav.browse')}</span>
      </a>
    </div>
    <div class="rail__group rail__group--end">
      {accounts && (
        <a class={active === 'account' ? 'rail__item is-active' : 'rail__item'} href="/account" aria-current={active === 'account' ? 'page' : undefined}>
          <Icon.account />
          <span class="rail__label">{t('nav.account')}</span>
        </a>
      )}
      <a class={active === 'about' ? 'rail__item is-active' : 'rail__item'} href="/about" aria-current={active === 'about' ? 'page' : undefined}>
        <Icon.info />
        <span class="rail__label">{t('nav.about')}</span>
      </a>
    </div>
  </nav>
)

/** Phone bottom tab bar: floating glass capsule (iOS 26). */
export const TabBar = ({ t, active }: { t: T; active: string }) => {
  const tabs = [
    { key: 'home', href: '/', label: t('nav.home'), icon: Icon.home },
    { key: 'texts', href: '/texts', label: t('nav.texts'), icon: Icon.book },
    { key: 'later', href: '/later', label: t('nav.later'), icon: Icon.later },
    { key: 'search', href: '/search', label: t('nav.search'), icon: Icon.search },
  ]
  const moreActive = ['browse', 'learn', 'teachers', 'topics', 'languages', 'foryou', 'history', 'about', 'live', 'account'].includes(active) || active.startsWith('tradition:')
  return (
    <nav class="tabbar glass glass--tab" aria-label={t('nav.tabs')}>
      {tabs.map((x) => (
        <a class={x.key === active ? 'tabbar__item is-active' : 'tabbar__item'} href={x.href} aria-current={x.key === active ? 'page' : undefined}>
          {x.icon()}
          <span class="tabbar__label">{x.label}</span>
        </a>
      ))}
      <a class={moreActive ? 'tabbar__item is-active' : 'tabbar__item'} href="/browse" aria-current={active === 'browse' ? 'page' : undefined}>
        <Icon.more />
        <span class="tabbar__label">{t('nav.more')}</span>
      </a>
    </nav>
  )
}

/** Pages without the round Ask button: /ask is the Ask page itself; the error pages have nothing to ask about. */
const NO_FLOAT = new Set(['ask', 'notfound', 'limit'])

/** The round Ask button (bottom-end corner, above the phone tab bar, inside the safe areas; app.css .ask-fab) and what its
 *  sheet needs, as a data block: the page's questions and the sheet's words in the page's language. Hidden in the markup:
 *  public/app.js shows it (at once with AI_FLOAT "1", with the preview cookie under "preview"), and on the first tap
 *  loads /ask-sheet.js, which opens the sheet (or, on a watch page, calls the companion). The page is edge-cached, so
 *  this is the same for everyone. (FashionTube c88766b.) */
const AskFloat = ({ t, gate, ctx }: { t: T; gate: Gate; ctx: FloatCtx }) => (
  <>
    <button class="ask-fab glass glass--tab ask-btn" type="button" data-ask-fab data-ai-gate={gate} hidden aria-label={t('nav.ask')} title={t('nav.ask')} aria-haspopup="dialog">
      <span class="ask-btn__sheen" aria-hidden="true"></span>
      <AskSparkle />
    </button>
    <script id="ask-ctx" type="application/json">
      {raw(
        jsonForScript({
          ...ctx,
          s: {
            title: t('nav.ask'),
            kicker: t('fq.kicker'),
            about: ctx.subject ? t('fq.about', { name: ctx.subject }) : '',
            ph: t('fq.own_ph'),
            send: t('cq.send'),
            full: t('fq.full'),
            close: t('nav.close'),
          },
        }),
      )}
    </script>
  </>
)

export const SheetHead = ({ title, t }: { title: string; t: T }) => (
  <div class="sheet__head">
    <span class="sheet__grabber" aria-hidden="true"></span>
    <h2 class="sheet__title">{title}</h2>
    <form method="dialog">
      <button class="icon-btn sheet__close" type="submit" aria-label={t('nav.close')}>
        <Icon.close />
      </button>
    </form>
  </div>
)

const MoreRow = ({ href, icon, label }: { href: string; icon: () => Child; label: string }) => (
  <li>
    <a class="sheet-list__row" href={href}>
      {icon()}
      <span>{label}</span>
      <Icon.chevRight />
    </a>
  </li>
)

/** The phone "More" tab is the /browse page (these rows + schools and content types); the rows reuse the sheet-list styles. */
export const MoreRows = ({ t, lang, here = '/browse', accounts }: { t: T; lang: Lang; here?: string; accounts?: boolean }) => (
  <>
    <ul class="sheet-list more-rows">
      <MoreRow href="/teachers" icon={Icon.teacher} label={t('nav.teachers')} />
      <MoreRow href="/topics" icon={Icon.topic} label={t('nav.topics')} />
      <MoreRow href="/languages" icon={Icon.globe} label={t('nav.languages')} />
      <MoreRow href="/live" icon={Icon.live} label={t('nav.live')} />
    </ul>
    <ul class="sheet-list more-rows">
      {NAV_TRADITIONS.map((x) => (
        <MoreRow href={`/tradition/${x}`} icon={Icon.tradition} label={t(`tradition.${x}`)} />
      ))}
    </ul>
    <ul class="sheet-list more-rows">
      <MoreRow href="/foryou" icon={Icon.foryou} label={t('nav.foryou')} />
      <MoreRow href="/history" icon={Icon.history} label={t('nav.history')} />
      {accounts && <MoreRow href="/account" icon={Icon.account} label={t('nav.account')} />}
      <MoreRow href="/about" icon={Icon.info} label={t('nav.about')} />
    </ul>
    <h3 class="more-rows__caption" id="more-lang">
      {t('nav.language')}
    </h3>
    <ul class="sheet-list more-rows lang-list" aria-labelledby="more-lang">
      {LANG_CHOICES.map((l) => (
        <li>
          <a class="sheet-list__row lang-list__row" href={langHref(here, l.code)} hreflang={htmlLang(l.code)} lang={htmlLang(l.code)} data-lang={l.code} aria-current={l.code === lang ? 'true' : undefined}>
            <span>{l.label}</span>
            {l.code === lang && <Icon.check />}
          </a>
        </li>
      ))}
    </ul>
  </>
)

const KEY_ROWS: [string[], string][] = [
  [['j', 'k'], 'keys.jk'],
  [['Enter'], 'keys.enter'],
  [['/'], 'keys.slash'],
  [['l'], 'keys.l'],
  [['Space'], 'keys.space'],
  [['?'], 'keys.help'],
  [['Esc'], 'keys.esc'],
]
export const KeyList = ({ t, rows = KEY_ROWS }: { t: T; rows?: [string[], string][] }) => (
  <dl class="keys">
    {rows.map(([keys, label]) => (
      <>
        <dt>
          {keys.map((k) => (
            <kbd>{k}</kbd>
          ))}
        </dt>
        <dd>{t(label)}</dd>
      </>
    ))}
  </dl>
)

export const HelpDialog = ({ t }: { t: T }) => (
  <dialog id="help-dialog" class="sheet sheet--center glass glass--sheet" aria-labelledby="help-title">
    <div class="sheet__head">
      <h2 class="sheet__title" id="help-title">
        {t('keys.title')}
      </h2>
      <form method="dialog">
        <button class="icon-btn sheet__close" type="submit" aria-label={t('keys.close')}>
          <Icon.close />
        </button>
      </form>
    </div>
    <KeyList t={t} />
  </dialog>
)

export const Layout = (p: LayoutProps) => {
  const { t, lang, dir } = p
  const title = p.docTitle ?? (p.title ? `${p.title} · ${SITE_NAME}` : SITE_NAME)
  const dict = dictFor(lang)
  const clientDict = Object.fromEntries(Object.entries(dict).filter(([k]) => CLIENT_KEYS.has(k) || CLIENT_PREFIXES.some((pre) => k.startsWith(pre))))
  const active = p.nav ?? p.page
  const description = p.description ?? t(claimKey('site.description'))
  // the page's one address for search engines and shares: origin + path + only the parameters that change the content
  // (lib/seo.ts canonicalUrl); none on an error page
  // a page that asks not to be indexed names no canonical address (the two would contradict each other)
  const canonical = p.canonical === false || p.noindex || !p.origin ? undefined : (p.canonical ?? canonicalUrl(p.origin, p.here ?? '/', lang))
  // every language version of this page (finding F1): a search engine that only ever sees English finds the other seven
  const alternates = canonical && p.origin && p.canonical === undefined ? langAlternates(p.origin, p.here ?? '/', LANG_TAGS) : []
  // Link previews (Open Graph; X, iMessage, Telegram, WhatsApp, Slack and LINE all read it). Without these a shared
  // link is a bare URL. A video page shows its thumbnail, every other page the share card.
  const shareImage: ShareImage | undefined = p.image ?? (p.origin ? { url: `${p.origin}${brandAsset('/brand/share.png')}`, width: 1200, height: 630, alt: SITE_NAME } : undefined)
  return (
    <html lang={htmlLang(lang)} dir={dir} class={p.railCollapsed ? 'rail-collapsed' : undefined}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <title>{title}</title>
        <meta name="description" content={description} />
        {p.noindex && <meta name="robots" content="noindex,follow" />}
        {canonical && <link rel="canonical" href={canonical} />}
        {alternates.map((a) => (
          <link rel="alternate" hreflang={a.hreflang} href={a.href} />
        ))}
        <meta property="og:site_name" content={SITE_NAME} />
        <meta property="og:type" content={p.ogType ?? 'website'} />
        <meta property="og:title" content={p.title ?? p.docTitle ?? SITE_NAME} />
        <meta property="og:description" content={description} />
        {canonical && <meta property="og:url" content={canonical} />}
        {shareImage && <meta property="og:image" content={shareImage.url} />}
        {shareImage && <meta property="og:image:width" content={String(shareImage.width)} />}
        {shareImage && <meta property="og:image:height" content={String(shareImage.height)} />}
        {shareImage?.alt && <meta property="og:image:alt" content={shareImage.alt} />}
        <meta name="twitter:card" content={shareImage ? 'summary_large_image' : 'summary'} />
        {/* schema.org data (lib/seo.ts): a data block, never run as script; every "<" in it is escaped */}
        {p.jsonLd && p.jsonLd.length > 0 && <script type="application/ld+json">{raw(jsonLdText(p.jsonLd))}</script>}
        <meta name="color-scheme" content="light dark" />
        <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" />
        <meta name="theme-color" content="#0f0f0f" media="(prefers-color-scheme: dark)" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="default" />
        <meta name="apple-mobile-web-app-title" content={SITE_NAME} />
        <link rel="icon" href={brandAsset('/favicon.svg')} type="image/svg+xml" />
        <link rel="apple-touch-icon" href={brandAsset('/brand/apple-touch-icon.png')} />
        <link rel="manifest" href={brandAsset('/manifest.webmanifest')} />
        <link rel="stylesheet" href={asset('/app.css')} />
        {SERIF_PAGES.has(p.page) && <link rel="preload" as="font" type="font/woff2" href={SERIF_FONT} crossorigin="anonymous" />}
        {/* The cross-document crossfade's opt-in (its animation and the reduced-motion rule are in app.css). Inline, not
            in app.css: Chromium did not see it on the arriving page when app.css came from the browser's cache, aborted
            the transition and logged an uncaught "Transition was aborted because of invalid state". */}
        <style>{raw('@view-transition{navigation:auto}')}</style>
        <link rel="preconnect" href="https://i.ytimg.com" />
        <link rel="preconnect" href="https://yt3.ggpht.com" />
        {typeof p.preload === 'string' && <link rel="preload" as="image" href={p.preload} fetchpriority="high" />}
        {p.preload && typeof p.preload === 'object' && <link rel="preload" as="image" href={p.preload.href} imagesrcset={p.preload.srcset} imagesizes={p.preload.sizes} fetchpriority="high" />}
        {/* app.js's imports, fetched beside it instead of a round trip after it (the URLs app.js asks for: no ?v=) */}
        {MODULE_PRELOADS.map((m) => (
          <link rel="modulepreload" href={m} />
        ))}
        {p.head}
      </head>
      <body data-page={p.page} data-bh={p.stats}>
        <AiDefs />
        <a class="skip-link" href="#main">
          {t('nav.skip')}
        </a>
        <Header t={t} lang={lang} q={p.q} title={p.page === 'home' ? undefined : p.title} brand={p.brand} here={p.here} accounts={p.accounts} />
        <Rail t={t} active={active} accounts={p.accounts} />
        <div class="rail-scrim" data-rail-scrim hidden></div>
        <div class="page">
          {p.fixture && <div class="fixture-banner">{t('fixture.banner')}</div>}
          <main id="main" class="main">
            {p.children}
          </main>
          <footer class="site-footer">
            <nav class="site-footer__links" aria-label={t('footer.links')}>
              <a href="/about">{t('nav.about')}</a>
              {p.agents && <a href="/agents">{t('nav.agents')}</a>}
              {p.repo && (
                <a href={p.repo} rel="noopener">
                  {t('footer.source')}
                </a>
              )}
              <a href="/privacy">{t('nav.privacy')}</a>
              <a href="/terms">{t('nav.terms')}</a>
            </nav>
            <p>{t('footer.note')}</p>
            <p>{t('footer.ai_note')}</p>
            <p>{t('footer.disclaimer')}</p>
          </footer>
        </div>
        <TabBar t={t} active={active} />
        {p.askFloat && p.askFloat !== 'off' && !NO_FLOAT.has(p.page) && <AskFloat t={t} gate={p.askFloat} ctx={p.ask ?? { kind: 'page', qs: pageAsks(t) }} />}
        <HelpDialog t={t} />
        <script id="i18n-data" type="application/json">
          {raw(jsonForScript({ lang, dict: clientDict }))}
        </script>
        {/* the anonymous usage statistics (lib/behavior.ts), before app.js: module scripts run in document order, so
            window.dtStats is there for every module after it. Not in the page at all while BEHAVIOR_LOG is "off". */}
        {p.stats && <script type="module" src={asset('/beacon.js')}></script>}
        <script type="module" src={asset('/app.js')}></script>
        <script type="module" src="/titles.js"></script>
        {/* accounts: the header's account button and, once signed in, syncing the lists (asks /api/me only then) */}
        {p.accounts && <script type="module" src={asset('/account.js')}></script>}
        {(p.scripts ?? []).map((s) => (
          <script type="module" src={asset(s)}></script>
        ))}
      </body>
    </html>
  )
}
