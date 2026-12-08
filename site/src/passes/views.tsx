// The pass system's markup: the two cards of the account page (filled by public/account-page.js from GET /api/me/pass,
// hidden until it answers) and the page behind a /redeem/<code> or /i/<code> link (public/pass-page.js). The same for
// everyone (nothing about the visitor is read while rendering). The look is the account page's own: its solid boxes,
// the site's buttons and fields (public/account.css adds the meter, the tier label and the link row).
import { raw } from 'hono/html'
import { dictFor, type Lang, type T } from '../i18n'
import { jsonForScript } from '../lib/format'
import { PageHead } from '../views/components'

/** The pass strings a script needs, in this page's language (English where one is missing). */
export function passStrings(lang: Lang) {
  return Object.fromEntries(Object.entries(dictFor(lang)).filter(([k]) => k.startsWith('pass.')))
}

const LeafIcon = () => (
  <svg class="icon" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    <path d="M5 19c0-8 5-13 14-14-1 9-6 14-14 14Z" />
    <path d="M5 19 13 11" />
  </svg>
)
const LinkIcon = () => (
  <svg class="icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
    <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
  </svg>
)
const ShareIcon = () => (
  <svg class="icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    <path d="M12 15V4" />
    <path d="m8 8 4-4 4 4" />
    <path d="M6 12v6.5A1.5 1.5 0 0 0 7.5 20h9a1.5 1.5 0 0 0 1.5-1.5V12" />
  </svg>
)

/** One row of today's use: a label, a thin bar, "3 of 100". */
const Meter = ({ t, ep }: { t: T; ep: string }) => (
  <div class="acct-meter" data-pass-meter={ep}>
    <span class="acct-meter__label">{t(`pass.today.${ep}`)}</span>
    <span class="acct-meter__bar" aria-hidden="true">
      <span class="acct-meter__fill"></span>
    </span>
    <span class="acct-meter__n" data-pass-n></span>
  </div>
)

/** The account page's two cards: your daily answers (the pass, today's use, a code) and your invitation. */
export const PassCards = ({ t }: { t: T }) => (
  <>
    <section class="acct-card acct-pass" aria-labelledby="pass-h" data-pass-card hidden>
      <div class="acct-pass__head">
        <h2 class="acct-card__h" id="pass-h">
          {t('pass.h')}
        </h2>
        <span class="acct-tier" data-pass-tier></span>
      </div>
      <p data-pass-line></p>
      <p class="acct-muted" data-pass-ends></p>
      <div class="acct-meters" role="group" aria-label={t('pass.today.h')}>
        <Meter t={t} ep="agent" />
        <Meter t={t} ep="ask_video" />
      </div>
      <p class="acct-muted acct-fine" data-pass-resets></p>
      <p class="acct-note" data-pass-paused hidden></p>
      <form class="acct-form acct-code" data-pass-redeem novalidate>
        <label class="acct-field">
          <span class="acct-field__label">{t('pass.code.h')}</span>
          <span class="acct-code__row">
            <input class="input acct-input acct-code__input" type="text" name="code" autocomplete="off" autocapitalize="characters" spellcheck={false} maxlength={200} placeholder={t('pass.code.ph')} dir="ltr" enterkeyhint="go" />
            <button class="btn" type="submit">
              {t('pass.code.use')}
            </button>
          </span>
        </label>
      </form>
      <p class="acct-status" role="status" aria-live="polite" data-pass-status></p>
    </section>

    <section class="acct-card acct-invite" aria-labelledby="invite-h" data-invite-card hidden>
      <h2 class="acct-card__h" id="invite-h">
        {t('pass.invite.h')}
      </h2>
      <p data-invite-p></p>
      <div class="acct-invite__row">
        <input class="input acct-input acct-invite__url" type="text" readonly data-invite-url dir="ltr" aria-label={t('pass.invite.link')} />
        <span class="acct-actions">
          <button class="btn btn--primary" type="button" data-invite-copy>
            <LinkIcon />
            <span data-invite-copy-label>{t('pass.invite.copy')}</span>
          </button>
          <button class="btn" type="button" data-invite-share hidden>
            <ShareIcon />
            {t('pass.invite.share')}
          </button>
        </span>
      </div>
      <p class="acct-muted" data-invite-joined></p>
      <p class="acct-muted acct-fine">{t('pass.invite.fine')}</p>
    </section>
  </>
)

export type PassPageProps = { t: T; lang: Lang; kind: 'code' | 'invite'; code: string; shown: string }

/** /redeem/<code> and /i/<code>: what the code gives, then sign in (the code is kept) or use it. */
export const PassPage = (p: PassPageProps) => {
  const { t } = p
  const invite = p.kind === 'invite'
  return (
    <div class="acct-page pass-page" id="pass" data-kind={p.kind} data-state="loading">
      <PageHead title={t(invite ? 'pass.page.invite_title' : 'pass.page.title')} meta={t('pass.page.what')} />
      <div class="acct-stack">
        <section class="acct-card pass-offer" aria-labelledby="pass-offer-h" aria-busy="true" data-pass-offer>
          <div class="pass-offer__top">
            <span class="acct-signin__mark" aria-hidden="true">
              <LeafIcon />
            </span>
            {p.shown && (
              <span class="pass-offer__code" dir="ltr" translate="no">
                {p.shown}
              </span>
            )}
          </div>
          <h2 class="acct-card__h pass-offer__h" id="pass-offer-h" data-pass-what>
            {t('pass.page.checking')}
          </h2>
          <p class="acct-muted" data-pass-detail hidden></p>
          <p class="acct-actions" data-pass-go hidden>
            <a class="btn btn--primary acct-main" href="/account" data-pass-signin hidden>
              {t(invite ? 'pass.page.signin_invite' : 'pass.page.signin')}
            </a>
            <button class="btn btn--primary acct-main" type="button" data-pass-use hidden>
              {t(invite ? 'pass.page.accept' : 'pass.page.use')}
            </button>
          </p>
          <p class="acct-status" role="status" aria-live="polite" data-pass-status></p>
          <p class="acct-actions" data-pass-after hidden>
            <a class="btn btn--primary" href="/ask">
              {t('pass.page.ask')}
            </a>
            <a class="btn" href="/account">
              {t('pass.page.account')}
            </a>
          </p>
          <p class="acct-muted acct-fine">{t('pass.page.free_note')}</p>
        </section>
      </div>
      <script id="pass-data" type="application/json">
        {raw(jsonForScript({ kind: p.kind, code: p.code, lang: p.lang, s: passStrings(p.lang) }))}
      </script>
    </div>
  )
}
