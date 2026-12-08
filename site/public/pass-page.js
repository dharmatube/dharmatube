// The page behind a /redeem/<code> or /i/<code> link (src/passes/views.tsx PassPage; the same HTML for everyone, its
// strings in #pass-data). It says what the code gives (GET /api/pass/peek), then:
//   signed out  "Sign in to use it": the code is kept in this browser (passes.js pending) and /account brings the person
//               back here after the sign-in, where it is used at once (or, signed in on /account, used there)
//   signed in   "Use this code" / "Accept the invitation" (POST /api/me/redeem); used at once when the person came back
//               from signing in with this code kept
// All text goes in via textContent.
import { clearPending, errorKey, fmt, okMessage, peek, readPending, redeem, relIn, setPending } from './passes.js'

const DATA = (() => {
  try {
    return JSON.parse(document.getElementById('pass-data')?.textContent || '{}')
  } catch {
    return {}
  }
})()
const S = DATA.s || {}
const LANG = DATA.lang || document.documentElement.lang || 'en'
const tr = (k, vars) => fmt(S, k, vars)
const $ = (sel, root = document) => root.querySelector(sel)

async function main() {
  const root = $('#pass')
  if (!root || !DATA.code) return
  const card = $('[data-pass-offer]')
  const what = $('[data-pass-what]')
  const detail = $('[data-pass-detail]')
  const go = $('[data-pass-go]')
  const signinBtn = $('[data-pass-signin]')
  const useBtn = $('[data-pass-use]')
  const status = $('[data-pass-status]')
  const after = $('[data-pass-after]')
  const say = (text, kind = 'info') => {
    status.textContent = text || ''
    status.dataset.kind = kind
  }
  const here = `${location.pathname}`
  signinBtn.href = `/account?next=${encodeURIComponent(here)}`

  const [me, info] = await Promise.all([fetch('/api/me', { credentials: 'same-origin' }).then((r) => r.json()).catch(() => ({})), peek(DATA.code)])
  card.removeAttribute('aria-busy')
  const d = info.data || {}
  if (info.ok) {
    what.textContent =
      d.kind === 'invite' ? tr('pass.page.invite', { days: d.days, n: d.daily }) : d.kind === 'org' ? tr('pass.page.org', { name: d.via || '', n: d.daily, days: d.days }) : tr('pass.page.friend', { n: d.daily, days: d.days })
  } else {
    // unknown, ended, full: said plainly; signed in, a full code may still be theirs (opening their own link again)
    what.textContent = tr(errorKey(info), { rel: relIn(d.retry_after_s || 3600, LANG) })
    if (!(me && me.signed_in && info.status === 410 && d.error === 'code_full')) {
      root.dataset.state = 'error'
      return
    }
  }
  go.hidden = false
  root.dataset.state = me && me.signed_in ? 'in' : 'out'
  if (!(me && me.signed_in)) {
    detail.textContent = tr('pass.page.signin_note')
    detail.hidden = false
    signinBtn.hidden = false
    signinBtn.addEventListener('click', () => setPending(DATA.code, DATA.kind))
    return
  }
  useBtn.hidden = false
  const use = async () => {
    useBtn.disabled = true
    say('')
    const res = await redeem(DATA.code)
    useBtn.disabled = false
    if (!res.ok) return say(tr(errorKey(res), { rel: relIn((res.data && res.data.retry_after_s) || 3600, LANG) }), 'error')
    const m = okMessage(res.data, LANG)
    say(tr(m.key, m.vars), 'ok')
    go.hidden = true
    after.hidden = false
    root.dataset.state = 'done'
    // the limit this browser remembered (ai-limit.js) no longer holds
    try {
      localStorage.removeItem('dt:ai-limit:v1')
    } catch {
      /* blocked storage */
    }
  }
  useBtn.addEventListener('click', use)
  // back from signing in with this code kept: used at once (the person already chose to)
  const pend = readPending()
  if (pend && pend.code === DATA.code) {
    clearPending()
    await use()
  }
}

main()
