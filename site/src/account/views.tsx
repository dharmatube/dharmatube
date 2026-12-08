// /account: the same for everyone (no session is read while rendering); public/account-page.js asks GET /api/me and
// shows the signed-in or signed-out part. Strings the script needs travel in #acct-data (this page's language only).
// The look is the site's own: page head, solid boxes like the watch page's about box, the site's buttons and fields
// (public/account.css adds only the layout and the six code cells).
import { raw } from 'hono/html'
import { dictFor, type Lang, type T } from '../i18n'
import { jsonForScript } from '../lib/format'
import { PageHead } from '../views/components'
import { PassCards } from '../passes/views'

export type AccountProps = { t: T; lang: Lang }

/** The strings account-page.js uses, for this language (English where one is missing). */
function clientStrings(lang: Lang) {
  const d = dictFor(lang)
  // pass.*: the pass and invitation cards (src/passes/views.tsx), filled by the same script
  return Object.fromEntries(Object.entries(d).filter(([k]) => k.startsWith('account.') || k.startsWith('pass.')))
}

export const AcctData = (p: AccountProps) => (
  <script id="acct-data" type="application/json">
    {raw(jsonForScript({ page: 'account', lang: p.lang, s: clientStrings(p.lang) }))}
  </script>
)

const MailIcon = () => (
  <svg class="icon" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    <path d="M4.5 6.5h15A1.5 1.5 0 0 1 21 8v8.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 16.5V8a1.5 1.5 0 0 1 1.5-1.5Z" />
    <path d="m3.6 7.4 8.4 6.1 8.4-6.1" />
  </svg>
)
const DownloadIcon = () => (
  <svg class="icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    <path d="M12 4v11" />
    <path d="m7.5 10.5 4.5 4.5 4.5-4.5" />
    <path d="M5 19.5h14" />
  </svg>
)

/** The six boxes of the sign-in code: one real input (paste, autofill from the mail, the phone's number pad, screen
 *  readers) lying over six drawn cells that account-page.js fills from its value. Left to right in every language. */
const CodeField = ({ t }: { t: T }) => (
  <label class="acct-field">
    <span class="acct-field__label">{t('account.signin.code')}</span>
    <span class="otp" dir="ltr" data-otp>
      <input class="otp__input" type="text" name="code" inputmode="numeric" pattern="[0-9]*" autocomplete="one-time-code" maxlength={7} required dir="ltr" spellcheck={false} aria-describedby="acct-code-sent" />
      <span class="otp__cells" aria-hidden="true">
        {[0, 1, 2, 3, 4, 5].map(() => (
          <span class="otp__cell"></span>
        ))}
      </span>
    </span>
  </label>
)

export const AccountPage = (p: AccountProps) => {
  const { t } = p
  return (
    <div class="acct-page" id="acct" data-state="loading">
      <PageHead title={t('account.title')} meta={t('account.lede')} />
      <div class="acct-stack">
        {/* stands in while /api/me answers, the sign-in card's size, so nothing jumps when it appears */}
        <section class="acct-card acct-skel" data-acct-skel aria-busy="true">
          <span class="visually-hidden">{t('account.loading')}</span>
          <span class="skeleton skeleton--line acct-skel__h" aria-hidden="true"></span>
          <span class="skeleton skeleton--line" aria-hidden="true"></span>
          <span class="skeleton acct-skel__field" aria-hidden="true"></span>
        </section>

        <section class="acct-card acct-signin" data-acct-signin data-step="email" aria-labelledby="acct-signin-h" hidden>
          <div class="acct-signin__head">
            <span class="acct-signin__mark" aria-hidden="true">
              <MailIcon />
            </span>
            <h2 class="acct-card__h" id="acct-signin-h" data-acct-signin-h>
              {t('account.signin.h')}
            </h2>
            <p class="acct-muted acct-signin__how">{t('account.signin.how')}</p>
            <p class="acct-muted" id="acct-code-sent" data-acct-sent></p>
          </div>
          <form class="acct-form" data-step="email" novalidate>
            <label class="acct-field">
              <span class="acct-field__label">{t('account.signin.email')}</span>
              <input class="input acct-input" type="email" name="email" autocomplete="email" inputmode="email" spellcheck={false} autocapitalize="off" placeholder={t('account.signin.email_ph')} maxlength={254} required dir="ltr" enterkeyhint="send" />
            </label>
            <button class="btn btn--primary acct-main" type="submit">
              {t('account.signin.send')}
            </button>
          </form>
          <form class="acct-form" data-step="code" novalidate hidden>
            <CodeField t={t} />
            <button class="btn btn--primary acct-main" type="submit">
              {t('account.signin.verify')}
            </button>
            <p class="acct-links">
              <button class="btn btn--quiet btn--small" type="button" data-acct-resend>
                {t('account.signin.resend')}
              </button>
              <button class="btn btn--quiet btn--small" type="button" data-acct-other>
                {t('account.signin.other')}
              </button>
            </p>
          </form>
          {/* the mail's link opened in a browser that did not ask for the code: one tap to confirm the address, so a link
              someone else sends cannot sign this browser into their account (and take its lists) unnoticed */}
          <div class="acct-form" data-step="link" hidden>
            <p data-acct-link-q></p>
            <p class="acct-actions">
              <button class="btn btn--primary" type="button" data-acct-link-go>
                {t('account.signin.verify')}
              </button>
              <button class="btn" type="button" data-acct-link-no>
                {t('account.delete.no')}
              </button>
            </p>
          </div>
          <div class="acct-ts" data-acct-ts></div>
          <p class="acct-status" role="status" aria-live="polite" data-acct-status></p>
          <p class="acct-muted acct-fine">{t('account.signin.privacy')}</p>
        </section>

        <div class="acct-stack" data-acct-panel hidden>
          <section class="acct-card acct-who" aria-labelledby="acct-who-h">
            <h2 class="visually-hidden" id="acct-who-h">
              {t('account.who.h')}
            </h2>
            <div class="acct-who__row">
              <span class="avatar avatar--letter acct-avatar" data-acct-avatar aria-hidden="true"></span>
              <div class="acct-who__text">
                <p class="acct-email" data-acct-email dir="ltr"></p>
                <p class="acct-muted" data-acct-since></p>
              </div>
            </div>
            <p class="acct-actions">
              <button class="btn" type="button" data-acct-signout>
                {t('account.signout')}
              </button>
              <button class="btn btn--quiet" type="button" data-acct-signout-all>
                {t('account.signout_all')}
              </button>
            </p>
            <p class="acct-muted acct-fine" data-acct-signout-note>
              {t('account.signout.note')}
            </p>
          </section>

          {/* passes and invitations (src/passes/): shown by account-page.js when /api/me says passes are on for this
              browser (PASSES_OPEN), from GET /api/me/pass */}
          <PassCards t={t} />

          <section class="acct-card" aria-labelledby="acct-sync-h">
            <h2 class="acct-card__h" id="acct-sync-h">
              {t('account.sync.h')}
            </h2>
            <p>{t('account.sync.p')}</p>
            {/* signed in here with a mail's link that another browser asked for: this browser's lists stay its own until
                the person adds them (public/sync.js hold) */}
            <div class="acct-confirm" data-acct-hold hidden>
              <p>{t('account.hold.p')}</p>
              <p class="acct-actions">
                <button class="btn btn--primary" type="button" data-acct-hold-add>
                  {t('account.hold.add')}
                </button>
                <button class="btn" type="button" data-acct-hold-later>
                  {t('account.hold.not_now')}
                </button>
              </p>
            </div>
            <p class="acct-muted" data-acct-sync role="status" aria-live="polite"></p>
            <p class="acct-actions" data-acct-sync-row>
              <button class="btn" type="button" data-acct-sync-now>
                {t('account.sync.now')}
              </button>
            </p>
          </section>

          {/* Study a subject: the courses in progress (public/learn-state.js; the account keeps them in learn_progress) */}
          <section class="acct-card learn-shelf" aria-labelledby="acct-learn-h" data-learn-continue hidden>
            <h2 class="acct-card__h" id="acct-learn-h">
              {t('learn.continue')}
            </h2>
            <ul class="learn-shelf__list" data-learn-continue-list></ul>
          </section>

          <section class="acct-card" aria-labelledby="acct-data-h">
            <h2 class="acct-card__h" id="acct-data-h">
              {t('account.data.h')}
            </h2>
            <p>{t('account.data.p')}</p>
            <p class="acct-actions">
              <button class="btn" type="button" data-acct-export>
                <DownloadIcon />
                {t('account.export')}
              </button>
            </p>
            {/* the calm end of the page: one line on what deleting does, then the button; it asks once more */}
            <div class="acct-danger-zone">
              <p class="acct-muted acct-fine">{t('account.delete.p')}</p>
              <p class="acct-actions">
                <button class="btn acct-danger" type="button" data-acct-delete>
                  {t('account.delete')}
                </button>
              </p>
            </div>
            <div class="acct-confirm" data-acct-confirm hidden>
              <p>{t('account.delete.confirm')}</p>
              <p class="acct-actions">
                <button class="btn acct-danger--solid" type="button" data-acct-delete-yes>
                  {t('account.delete.yes')}
                </button>
                <button class="btn" type="button" data-acct-delete-no>
                  {t('account.delete.no')}
                </button>
              </p>
            </div>
            <p class="acct-status" role="status" aria-live="polite" data-acct-data-status></p>
          </section>
        </div>
      </div>
      <AcctData {...p} />
    </div>
  )
}
