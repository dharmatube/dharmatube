// /account (src/account/views.tsx renders it the same for everyone; #acct-data carries this language's strings). Loaded
// by account.js, which hands over its helpers (readHint, writeHint, clearHint, paint, fetchMe, sessionGone), so the header
// and this page share one copy. Ported from FashionTube's public/account-page.js (11-29), without plans and usage.
//   signed out  email -> 6-digit code (or the mail's one-tap link: #signin=<email>&k=<token>, read here and removed from
//               the address bar at once; a fragment never reaches a server).
//   signed in   the address, your daily answers and invitation (passes.js, while passes are shown), sync, export,
//               delete, sign out (here or everywhere).
//   A link opened in a browser that did not ask for that code signs in only after one more tap, and that browser is held
//   apart from the account (sync.js hold): its lists are not sent until the person adds them. Signing out takes the
//   account's lists out of this browser (they stay in the account); a held browser's own lists stay.
// All text goes in via textContent.

const DATA = (() => {
  try {
    return JSON.parse(document.getElementById('acct-data')?.textContent || '{}')
  } catch {
    return {}
  }
})()
const S = DATA.s || {}
const LANG = DATA.lang || globalThis.document?.documentElement?.lang || 'en'
const tr = (k, vars) => {
  let s = S[k] ?? k
  if (vars) for (const [a, b] of Object.entries(vars)) s = s.split(`{${a}}`).join(String(b))
  return s
}
const $ = (sel, root = document) => root.querySelector(sel)

function relIn(seconds) {
  try {
    const rtf = new Intl.RelativeTimeFormat(LANG, { numeric: 'auto' })
    const m = Math.max(1, Math.round(seconds / 60))
    return m < 60 ? rtf.format(m, 'minute') : m < 48 * 60 ? rtf.format(Math.round(m / 60), 'hour') : rtf.format(Math.round(m / 1440), 'day')
  } catch {
    return ''
  }
}
function relAgo(ms) {
  try {
    const rtf = new Intl.RelativeTimeFormat(LANG, { numeric: 'auto' })
    const s = Math.round((ms - Date.now()) / 1000)
    if (Math.abs(s) < 60) return rtf.format(0, 'second')
    if (Math.abs(s) < 3600) return rtf.format(Math.round(s / 60), 'minute')
    if (Math.abs(s) < 86400) return rtf.format(Math.round(s / 3600), 'hour')
    return rtf.format(Math.round(s / 86400), 'day')
  } catch {
    return ''
  }
}
function dateText(iso, lang = LANG) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  try {
    return d.toLocaleDateString(lang, { year: 'numeric', month: 'long', day: 'numeric' })
  } catch {
    return d.toDateString()
  }
}

/** The session ended elsewhere: what account.js sessionGone did with the lists ("removed" | "kept" | "none"); an
 *  account.js from before it existed only clears the header's note. */
async function goneLists(api, hint) {
  if (typeof api.sessionGone === 'function') return api.sessionGone(hint)
  api.clearHint()
  return 'none'
}
/** The note account.js leaves when another page found the session gone (shown once, here), or null. */
function takeGoneNote() {
  try {
    const v = JSON.parse(localStorage.getItem('dt:acct:gone') || 'null')
    localStorage.removeItem('dt:acct:gone')
    return v && typeof v.at === 'number' && Date.now() - v.at < 7 * 86400_000 ? v : null
  } catch {
    return null
  }
}
/** "You were signed out on this device." + what happened to this browser's lists. */
function goneNote(lists) {
  const parts = [tr(S['account.signed_out_remote'] ? 'account.signed_out_remote' : 'account.signed_out')]
  if (lists === 'removed') parts.push(tr('account.lists_removed'))
  else if (lists === 'kept') parts.push(tr('account.lists_kept'))
  return parts.join(' ')
}

/** "30 s" in the reader's language and digits. */
function secondsText(s) {
  try {
    return new Intl.NumberFormat(LANG, { style: 'unit', unit: 'second', unitDisplay: 'narrow' }).format(s)
  } catch {
    return `${s}s`
  }
}

// ---------------------------------------------------------------- requests (+ Turnstile, as ai.js does it)

let siteKey = null
let tsLoad = null
let tsWidget = null
let tsWaiter = null
function loadTurnstile() {
  tsLoad ||= new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
    s.async = true
    s.onload = () => resolve(window.turnstile)
    s.onerror = () => reject(new Error('turnstile_load'))
    document.head.append(s)
  })
  return tsLoad
}
async function turnstileToken(host) {
  const ts = await loadTurnstile()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('turnstile_timeout')), 60000)
    tsWaiter = (tok, err) => {
      clearTimeout(timer)
      tsWaiter = null
      err ? reject(err) : resolve(tok)
    }
    if (tsWidget == null) {
      const box = document.createElement('div')
      host.append(box)
      tsWidget = ts.render(box, {
        sitekey: siteKey,
        action: 'signin', // the server checks it (ai/guard.ts verifyTurnstile)
        appearance: 'interaction-only',
        execution: 'execute',
        callback: (tok) => tsWaiter?.(tok),
        'error-callback': () => tsWaiter?.(null, new Error('turnstile_error')),
      })
    } else ts.reset(tsWidget)
    ts.execute(tsWidget)
  })
}

/** fetch as {status, ok, data}; status 0 = no answer (offline). `ts` = a box for the Turnstile widget (sign-in only). */
async function call(method, url, body, ts) {
  const send = async () => {
    const headers = body ? { 'content-type': 'application/json' } : {}
    if (ts && siteKey) headers['cf-turnstile-response'] = await turnstileToken(ts).catch(() => '')
    const r = await fetch(url, { method, headers, credentials: 'same-origin', body: body ? JSON.stringify(body) : undefined })
    return { status: r.status, ok: r.ok, data: await r.json().catch(() => ({})) }
  }
  try {
    let res = await send()
    if (ts && res.status === 403 && /^turnstile_/.test(res.data.error || '') && res.data.site_key && !siteKey) {
      siteKey = res.data.site_key
      res = await send()
    }
    return res
  } catch {
    return { status: 0, ok: false, data: {} }
  }
}

/** One line for a failed sign-in request. */
function errorText(res, step) {
  const d = res.data || {}
  if (res.status === 0) return tr('account.err.network')
  if (res.status === 429) return tr('account.err.too_many', { rel: relIn(d.retry_after_s || 3600) })
  if (res.status === 403 && /^turnstile_/.test(d.error || '')) return tr('account.err.turnstile')
  if (res.status === 400 && d.error === 'code_invalid') return tr(step === 'link' ? 'account.err.link' : 'account.err.code')
  if (res.status === 400 && d.field === 'email') return tr('account.err.email')
  if (res.status === 503) return tr('account.err.off')
  if (d.error === 'mail_failed') return tr('account.err.mail')
  return tr('account.err.network')
}

/** The address this browser asked a code for in the last 15 minutes (localStorage dt:acct:pending), so its own mail's
 *  link signs in at once while a link opened anywhere else asks first. */
const PENDING_KEY = 'dt:acct:pending'
function pending() {
  try {
    const p = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null')
    return p && typeof p.email === 'string' && Date.now() - p.at < 15 * 60 * 1000 ? p : null
  } catch {
    return null
  }
}
function setPending(email) {
  try {
    if (email) localStorage.setItem(PENDING_KEY, JSON.stringify({ email, at: Date.now() }))
    else localStorage.removeItem(PENDING_KEY)
  } catch {
    /* blocked storage: the link then always asks once */
  }
}

/** /account?next=/<path>: back to a page of this site after signing in (a path, never another host). */
function nextPath() {
  const n = new URLSearchParams(location.search).get('next') || ''
  return /^\/[a-z][a-z0-9/_-]*$/i.test(n) ? n : null
}

// ================================================================= /account

async function accountPage(api) {
  const root = $('#acct')
  const skel = $('[data-acct-skel]')
  const signin = $('[data-acct-signin]')
  const panel = $('[data-acct-panel]')
  const fEmail = $('form[data-step="email"]', signin)
  const fCode = $('form[data-step="code"]', signin)
  const status = $('[data-acct-status]', signin)
  const tsBox = $('[data-acct-ts]', signin)
  let email = ''
  let me = null
  let sync = null
  let listening = false

  const show = (which) => {
    skel.hidden = true
    signin.hidden = which !== 'signin'
    panel.hidden = which !== 'panel'
    root.dataset.state = which
  }
  const say = (text, kind = 'info') => {
    status.textContent = text || ''
    status.dataset.kind = kind
    // an error marks the card (the field's outline, the code's cells); the next message or keystroke clears it
    if (kind === 'error' && text) signin.dataset.error = ''
    else delete signin.dataset.error
  }
  const fLink = $('[data-step="link"]', signin)
  const heading = $('[data-acct-signin-h]', signin)
  /** Shows one step of the form; `focus` (false on the first paint: a phone would open its keyboard unasked). The
   *  card's heading follows: "Sign in or create an account", then "Check your email" while a code is on its way. */
  const step = (which, focus = true) => {
    fEmail.hidden = which !== 'email'
    fCode.hidden = which !== 'code'
    fLink.hidden = which !== 'link'
    signin.dataset.step = which
    if (heading) heading.textContent = tr(which === 'code' && S['account.signin.code_h'] ? 'account.signin.code_h' : 'account.signin.h')
    const input = which === 'link' ? null : $(which === 'email' ? 'input[name=email]' : 'input[name=code]', which === 'email' ? fEmail : fCode)
    if (focus) input?.focus()
  }
  let resendWaiting = false
  const busy = (form, on) => {
    // "Send a new code" stays off while its wait runs (waitResend)
    for (const b of form.querySelectorAll('button')) b.disabled = on || (resendWaiting && b.hasAttribute('data-acct-resend'))
    form.setAttribute('aria-busy', String(on))
  }

  // ---------------------------------------------------------------- signed in
  const syncLine = $('[data-acct-sync]')
  const paintSync = (d) => {
    if (!d) {
      const m = sync?.loadMeta()
      syncLine.textContent = m?.uid === me?.id && m?.last ? tr('account.sync.done', { rel: relAgo(m.last) }) : tr('account.sync.never')
      return
    }
    syncLine.textContent =
      d.state === 'busy'
        ? tr('account.sync.busy')
        : d.state === 'done'
          ? tr('account.sync.done', { rel: relAgo(d.at || Date.now()) })
          : d.state === 'off'
            ? tr('account.sync.off')
            : d.state === 'error'
              ? tr('account.sync.error')
              : d.state === 'held'
                ? tr('account.sync.held')
                : ''
  }
  /** The hold box, "Sync now" and the sign-out note follow whether this browser is held apart from the account. */
  const paintHold = (dismissed = false) => {
    const held = !!(sync && me && sync.isHeld(me.id))
    $('[data-acct-hold]').hidden = !held || dismissed
    $('[data-acct-sync-row]').hidden = held
    $('[data-acct-signout-note]').hidden = held
  }

  function paintPanel() {
    // a long address breaks before the "@" rather than inside a word ("charlotte.moreau" / "@example.com")
    const at = String(me.email || '').lastIndexOf('@')
    const emailEl = $('[data-acct-email]')
    if (at > 0) emailEl.replaceChildren(me.email.slice(0, at), document.createElement('wbr'), me.email.slice(at))
    else emailEl.textContent = me.email
    const avatar = $('[data-acct-avatar]')
    if (avatar) avatar.textContent = ([...(me.email || '')][0] || '?').toUpperCase()
    $('[data-acct-since]').textContent = me.created_at ? tr('account.who.since', { date: dateText(me.created_at) }) : ''
    paintSync(null)
    paintHold()
  }

  /** Signed in. `held`: this browser signed in with a link it did not ask for, so it is held apart from the account. */
  async function signedIn(fresh, held = false) {
    me = fresh
    api.writeHint(me)
    sync ||= await import('./sync.js')
    if (held) sync.hold(me.id)
    show('panel')
    paintPanel()
    paintPasses(me)
    if (!sync.storageWorks()) return paintSync({ state: 'off' })
    if (!listening) {
      listening = true
      document.addEventListener(sync.SYNC_EVENT, (e) => (e.detail?.state === 'signed_out' ? me && sessionEnded() : paintSync(e.detail)))
    }
    await sync.start(me)
  }


  // After a sign-out the next account that signs in here starts with a merge again (or a hold, through someone's link).
  function signedOut(note) {
    me = null
    hidePasses()
    api.clearHint()
    sync?.stop()
    sync?.forgetSync()
    show('signin')
    step('email', false)
    say(note || '')
  }
  /** The session ended elsewhere while this page was open ("Sign out everywhere" on another device, or it ran out): the
   *  account's lists leave this browser as at a sign-out here (account.js sessionGone), and the form says so. */
  async function sessionEnded() {
    const lists = await goneLists(api, me?.id ? { uid: me.id } : api.readHint())
    takeGoneNote()
    signedOut(goneNote(lists))
  }

  // ---------------------------------------------------------------- passes and invitations (src/passes/)
  // Shown when /api/me says passes are on for this browser (PASSES_OPEN, or its preview cookie). A code or invitation
  // opened while signed out (passes.js pending) is used once, here, right after signing in.
  const passCard = $('[data-pass-card]')
  const inviteCard = $('[data-invite-card]')
  const passStatus = $('[data-pass-status]')
  let P = null
  const hidePasses = () => {
    if (passCard) passCard.hidden = true
    if (inviteCard) inviteCard.hidden = true
  }
  const ptr = (k, vars) => (P ? P.fmt(S, k, vars) : tr(k, vars))
  const passSay = (text, kind = 'info') => {
    passStatus.textContent = text || ''
    passStatus.dataset.kind = kind
  }
  const okText = (d) => {
    const m = P.okMessage(d, LANG)
    return ptr(m.key, m.vars)
  }
  const errText = (res) => ptr(P.errorKey(res), { rel: P.relIn((res.data && res.data.retry_after_s) || 3600, LANG) })
  /** A pass changed: the limit this browser remembers (ai-limit.js) no longer holds, so the next question asks again. */
  const forgetLimit = () => {
    try {
      localStorage.removeItem('dt:ai-limit:v1')
      document.dispatchEvent(new CustomEvent('dt:ai-limit'))
    } catch {
      /* blocked storage */
    }
  }
  function renderPass(d) {
    const ep = 'agent'
    const tier = $('[data-pass-tier]', passCard)
    tier.textContent = ptr(`pass.tier.${d.tier}`)
    passCard.dataset.tier = d.tier
    // the pass's own number, also while it is paused for the day (the bars then count the free answers)
    const own = (d.pass_daily || d.daily)[ep]
    $('[data-pass-line]', passCard).textContent =
      d.tier === 'free' ? ptr('pass.line_free', { n: d.daily[ep] }) : d.via ? ptr('pass.line_via', { n: own, name: d.via }) : ptr('pass.line', { n: own })
    $('[data-pass-ends]', passCard).textContent = d.ends_at ? ptr('pass.ends', { date: P.dateText(d.ends_at, LANG), n: d.days_left }) : ''
    for (const m of passCard.querySelectorAll('[data-pass-meter]')) {
      const k = m.dataset.passMeter
      const used = Number(d.today?.[k] ?? 0)
      const n = Number(d.daily?.[k] ?? 0)
      m.querySelector('.acct-meter__fill').style.inlineSize = `${n > 0 ? Math.min(100, Math.round((100 * used) / n)) : 0}%`
      m.dataset.full = String(n > 0 && used >= n)
      $('[data-pass-n]', m).textContent = ptr('pass.today.n', { used, n })
    }
    $('[data-pass-resets]', passCard).textContent = ptr('pass.resets', { time: P.timeText(d.resets_at, LANG) })
    const paused = $('[data-pass-paused]', passCard)
    paused.hidden = !d.paused
    paused.textContent = d.paused ? ptr('pass.paused', { time: P.timeText(d.resets_at, LANG) }) : ''
    // the invitation
    const inv = d.invite
    $('[data-invite-p]', inviteCard).textContent = ptr('pass.invite.p', { days: inv.days, n: inv.daily })
    $('[data-invite-url]', inviteCard).value = inv.url
    $('[data-invite-joined]', inviteCard).textContent = inv.joined >= inv.cap ? ptr('pass.invite.capped', { n: inv.joined }) : inv.joined > 0 ? ptr('pass.invite.joined', { n: inv.joined }) : ptr('pass.invite.none')
    $('[data-invite-share]', inviteCard).hidden = !P.canShare()
    inviteCard.dataset.days = String(inv.days)
    passCard.hidden = false
    inviteCard.hidden = false
  }
  async function paintPasses(who) {
    if (!passCard || !inviteCard || !who?.passes) return hidePasses()
    P ||= await import('./passes.js')
    let note = null
    const pend = P.readPending()
    if (pend) {
      P.clearPending()
      const res = await P.redeem(pend.code)
      note = res.ok ? { text: okText(res.data), kind: 'ok' } : { text: errText(res), kind: 'error' }
      if (res.ok) forgetLimit()
    }
    const res = await P.fetchPass()
    if (!res.ok || !me) return hidePasses()
    renderPass(res.data)
    if (note) passSay(note.text, note.kind)
  }
  if (passCard && inviteCard) {
    const form = $('[data-pass-redeem]', passCard)
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      const input = $('input[name=code]', form)
      const code = input.value.trim()
      if (!code) return input.focus()
      P ||= await import('./passes.js')
      const btn = $('button', form)
      btn.disabled = true
      form.setAttribute('aria-busy', 'true')
      passSay('')
      const res = await P.redeem(code)
      btn.disabled = false
      form.setAttribute('aria-busy', 'false')
      if (res.status === 401) return sessionEnded()
      if (!res.ok) return passSay(errText(res), 'error')
      input.value = ''
      forgetLimit()
      const fresh = await P.fetchPass()
      if (fresh.ok) renderPass(fresh.data)
      passSay(okText(res.data), 'ok')
    })
    const url = $('[data-invite-url]', inviteCard)
    url.addEventListener('focus', () => url.select())
    const copyBtn = $('[data-invite-copy]', inviteCard)
    let copyTimer = null
    copyBtn.addEventListener('click', async () => {
      P ||= await import('./passes.js')
      if (!(await P.copyText(url.value, url))) return
      const label = $('[data-invite-copy-label]', copyBtn)
      label.textContent = ptr('pass.invite.copied')
      copyBtn.dataset.done = ''
      clearTimeout(copyTimer)
      copyTimer = setTimeout(() => {
        label.textContent = ptr('pass.invite.copy')
        delete copyBtn.dataset.done
      }, 2000)
    })
    $('[data-invite-share]', inviteCard).addEventListener('click', async () => {
      P ||= await import('./passes.js')
      await P.shareLink(url.value, ptr('pass.invite.share_text', { days: inviteCard.dataset.days || '7' }))
    })
  }

  // ---------------------------------------------------------------- the sign-in form
  const codeInput = $('input[name=code]', fCode)
  const cells = [...fCode.querySelectorAll('.otp__cell')]
  /** The six cells show the input's digits; the next empty one carries the caret. Anything but digits is dropped as it
   *  is typed or pasted ("123 456" and "123-456" become 123456). */
  const paintCells = () => {
    const digits = codeInput.value.replace(/\D/g, '').slice(0, 6)
    if (codeInput.value !== digits) codeInput.value = digits
    cells.forEach((c, i) => {
      c.textContent = digits[i] || ''
      c.classList.toggle('is-full', i < digits.length)
      c.classList.toggle('is-next', i === Math.min(digits.length, 5) && digits.length < 6)
    })
  }
  if (cells.length === 6) {
    signin.dataset.otpReady = ''
    codeInput.addEventListener('input', paintCells)
    // the caret follows the end of the value: a click on any cell puts it there
    codeInput.addEventListener('focus', () => requestAnimationFrame(() => codeInput.setSelectionRange?.(codeInput.value.length, codeInput.value.length)))
  }
  // "Send a new code": a short wait first, shown on the link, so a mail on its way is not overtaken by the next
  const resendBtn = $('[data-acct-resend]', fCode)
  let resendTimer = null
  const RESEND_WAIT_S = 30
  const waitResend = () => {
    clearInterval(resendTimer)
    const end = Date.now() + RESEND_WAIT_S * 1000
    const tick = () => {
      const left = Math.ceil((end - Date.now()) / 1000)
      if (left <= 0 || !S['account.signin.resend_in']) {
        clearInterval(resendTimer)
        resendWaiting = false
        resendBtn.disabled = false
        resendBtn.textContent = tr('account.signin.resend')
        return
      }
      resendWaiting = true
      resendBtn.disabled = true
      resendBtn.textContent = tr('account.signin.resend_in', { time: secondsText(left) })
    }
    tick()
    resendTimer = setInterval(tick, 1000)
  }
  const startCode = async () => {
    say('')
    const res = await call('POST', '/api/auth/start', { email, lang: LANG }, tsBox)
    if (!res.ok) {
      say(errorText(res, 'start'), 'error')
      return false
    }
    // "We sent a code to <b>you@example.com</b>. It works for 10 minutes."
    const [before, after = ''] = tr('account.signin.sent', { email: '\u0000' }).split('\u0000')
    const b = document.createElement('b')
    b.textContent = email
    $('[data-acct-sent]', signin).replaceChildren(before, b, after)
    setPending(email)
    codeInput.value = ''
    paintCells()
    step('code')
    waitResend()
    if (res.data.delivery === 'console') say(tr('account.signin.dev'))
    return true
  }
  fEmail.addEventListener('submit', async (e) => {
    e.preventDefault()
    const v = $('input[name=email]', fEmail).value.trim()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v)) return say(tr('account.err.email'), 'error')
    email = v.toLowerCase()
    busy(fEmail, true)
    await startCode()
    busy(fEmail, false)
  })
  const verify = async (body, held = false) => {
    const res = await call('POST', '/api/auth/verify', { ...body, lang: LANG })
    if (!res.ok) return res
    setPending(null)
    // signed in, the daily AI limit is higher: a limit this browser remembered from before no longer holds
    forgetLimit()
    const fresh = await api.fetchMe()
    if (fresh?.signed_in) {
      const next = nextPath()
      if (next) {
        api.writeHint(fresh)
        if (held) (sync ||= await import('./sync.js')).hold(fresh.id)
        location.assign(next)
        return res
      }
      say('')
      await signedIn(fresh, held)
    } else say(tr('account.err.network'), 'error')
    return res
  }
  fCode.addEventListener('submit', async (e) => {
    e.preventDefault()
    const code = codeInput.value.replace(/[\s-]/g, '')
    if (!/^\d{6}$/.test(code)) return say(tr('account.err.code_format'), 'error')
    busy(fCode, true)
    const res = await verify({ email, code })
    busy(fCode, false)
    if (!res.ok) {
      say(errorText(res, 'code'), 'error')
      // a wrong code: the cells shake once and empty, ready for the next try
      if (res.status === 400) {
        void signin.offsetWidth // a second wrong code shakes again
        signin.dataset.error = 'shake'
        codeInput.value = ''
        paintCells()
      }
      codeInput.focus()
      codeInput.select()
    }
  })
  // six digits typed or pasted: sign in without another tap
  codeInput.addEventListener('input', () => {
    if (signin.dataset.error != null && codeInput.value) say('')
    if (/^\d{6}$/.test(codeInput.value.replace(/[\s-]/g, '')) && fCode.getAttribute('aria-busy') !== 'true') fCode.requestSubmit()
  })
  $('[data-acct-resend]', fCode).addEventListener('click', async () => {
    busy(fCode, true)
    if (await startCode()) codeInput.value = ''
    busy(fCode, false)
    paintCells()
  })
  $('input[name=email]', fEmail).addEventListener('input', () => {
    if (signin.dataset.error != null) say('')
  })
  $('[data-acct-other]', fCode).addEventListener('click', () => {
    say('')
    step('email')
  })

  // ---------------------------------------------------------------- panel actions
  // Sign-out (here, or on every device): the last changes are sent, then the account's lists leave this browser (they are
  // in the account; the language stays). A held browser keeps its own lists (they never went to the account), and so
  // does one whose last changes could not be sent (nothing is lost; the note says so).
  const signOut = async (btn, path, done) => {
    btn.disabled = true
    const held = !!(sync && me && sync.isHeld(me.id))
    const sent = held || !sync ? 'held' : await sync.flush()
    const res = await call('POST', path, {})
    btn.disabled = false
    if (!res.ok && res.status !== 401) return say(tr('account.err.network'), 'error')
    sync?.stop()
    let lists = ''
    if (sent === 'done' || sent === 'nothing') {
      await sync.clearLocal()
      lists = tr('account.lists_removed')
    } else if (sent !== 'held') lists = tr('account.lists_kept')
    signedOut([tr(done), lists].filter(Boolean).join(' '))
  }
  $('[data-acct-signout]').addEventListener('click', (e) => signOut(e.currentTarget, '/api/auth/signout', 'account.signed_out'))
  $('[data-acct-signout-all]').addEventListener('click', (e) => signOut(e.currentTarget, '/api/me/signout-all', 'account.signed_out_all'))
  // the hold: add this browser's lists to the account (the first merge), or not now (stays held, the box goes)
  $('[data-acct-hold-add]').addEventListener('click', async (e) => {
    const btn = e.currentTarget
    btn.disabled = true
    await sync?.release(me)
    btn.disabled = false
    paintHold()
  })
  $('[data-acct-hold-later]').addEventListener('click', () => paintHold(true))
  $('[data-acct-sync-now]').addEventListener('click', async (e) => {
    const btn = e.currentTarget
    btn.disabled = true
    const fresh = await api.fetchMe()
    if (fresh?.signed_in) {
      me = fresh
      paintPanel()
      await sync?.start(me)
    } else if (fresh) await sessionEnded()
    btn.disabled = false
  })
  const dataStatus = $('[data-acct-data-status]')
  $('[data-acct-export]').addEventListener('click', async (e) => {
    const btn = e.currentTarget
    btn.disabled = true
    try {
      await sync?.flush()
      const r = await fetch('/api/me/export', { credentials: 'same-origin', cache: 'no-store' })
      if (r.status === 401) return sessionEnded()
      if (!r.ok) throw new Error('export')
      const blob = await r.blob()
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = (/filename="([^"]+)"/.exec(r.headers.get('content-disposition') || '') || [])[1] || 'dharmatube-account.json'
      document.body.append(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(a.href), 10000)
      dataStatus.textContent = ''
    } catch {
      dataStatus.textContent = tr('account.err.network')
    } finally {
      btn.disabled = false
    }
  })
  const confirmBox = $('[data-acct-confirm]')
  const delBtn = $('[data-acct-delete]')
  delBtn.addEventListener('click', () => {
    confirmBox.hidden = false
    delBtn.hidden = true
    $('[data-acct-delete-no]').focus()
  })
  $('[data-acct-delete-no]').addEventListener('click', () => {
    confirmBox.hidden = true
    delBtn.hidden = false
    delBtn.focus()
  })
  $('[data-acct-delete-yes]').addEventListener('click', async (e) => {
    const btn = e.currentTarget
    btn.disabled = true
    const res = await call('POST', '/api/me/delete', {})
    btn.disabled = false
    if (res.ok || res.status === 401) {
      confirmBox.hidden = true
      delBtn.hidden = false
      return signedOut(tr('account.deleted'))
    }
    let err = tr('account.err.network')
    dataStatus.textContent = err
  })

  // ---------------------------------------------------------------- first paint
  // the mail's one-tap link: #signin=<address>&k=<token> (taken out of the address bar before anything else); opened in
  // the tab that is already on /account it changes only the fragment, so the page starts again to read it
  addEventListener('hashchange', () => {
    if (location.hash.startsWith('#signin=')) location.reload()
  })
  let link = null
  if (location.hash.startsWith('#signin=')) {
    const p = new URLSearchParams(location.hash.slice(1))
    link = { email: (p.get('signin') || '').trim().toLowerCase(), k: p.get('k') || '' }
    history.replaceState(null, '', location.pathname + location.search)
  }
  const first = await api.fetchMe()
  if (link && link.email && link.k && !(first?.signed_in && first.email === link.email)) {
    show('signin')
    email = link.email
    // held: a link opened in a browser that did not ask for it (someone else's link, or the person's other device)
    const go = async (held = false) => {
      fLink.hidden = true
      say(tr('account.signin.linking'))
      const res = await verify({ email: link.email, link: link.k }, held)
      if (!res.ok) {
        $('input[name=email]', fEmail).value = link.email
        step('email')
        say(errorText(res, 'link'), 'error')
      }
    }
    // this browser asked for the code a moment ago: the tap on the link is the sign-in. Any other browser (or someone
    // else's link) first shows the address and waits for one more tap.
    const p = pending()
    if (p && p.email === link.email) return go()
    fEmail.hidden = true
    fCode.hidden = true
    $('[data-acct-link-q]', fLink).textContent = tr('account.signin.link_q', { email: link.email })
    step('link')
    $('[data-acct-link-go]', fLink).addEventListener('click', () => go(true), { once: true })
    $('[data-acct-link-no]', fLink).addEventListener('click', () => {
      say('')
      step('email')
    })
    return
  }
  if (first?.signed_in) {
    return signedIn(first)
  }
  // signed out: if this browser still had the account (its session ended elsewhere), its lists leave as at a sign-out here
  const hint = first && !first.signed_in ? api.readHint() : null
  const lists = hint ? await goneLists(api, hint) : null
  if (first && !first.signed_in && !hint) api.clearHint()
  show('signin')
  step('email', false)
  // the note left by another page that found the session gone, or this page's own finding
  const gone = takeGoneNote()
  if (!first) say(tr('account.err.network'), 'error')
  else if (first.accounts === false) say(tr('account.err.off'))
  else if (lists || gone) say(goneNote(lists || gone.lists))
}


export function init(api) {
  if (DATA.page === 'account') accountPage(api)
}
