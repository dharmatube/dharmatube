// Passes and invitations in the browser (src/passes/): what the account page (account-page.js), the page behind a
// /redeem/<code> or /i/<code> link (pass-page.js) and the limit card (ai-limit.js) share. No side effects on import.
//   pending  localStorage dt:pass:pending = {code, kind: "code"|"invite", at}: a code someone opened while signed out,
//            kept through sign-in (2 hours at most), then used once and removed. Only the code, nothing else.
//   calls    GET /api/me/pass, POST /api/me/redeem, GET /api/pass/peek (private, never cached).

export const PENDING_KEY = 'dt:pass:pending'
const PENDING_MS = 2 * 3600 * 1000

export function setPending(code, kind) {
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify({ code: String(code).slice(0, 64), kind: kind === 'invite' ? 'invite' : 'code', at: Date.now() }))
  } catch {
    /* blocked storage: the person types the code again after signing in */
  }
}
export function readPending() {
  try {
    const p = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null')
    return p && typeof p.code === 'string' && Date.now() - p.at < PENDING_MS ? p : null
  } catch {
    return null
  }
}
export function clearPending() {
  try {
    localStorage.removeItem(PENDING_KEY)
  } catch {
    /* blocked storage */
  }
}

/** fetch as {status, ok, data}; status 0 = no answer (offline). */
export async function call(method, url, body) {
  try {
    const r = await fetch(url, { method, credentials: 'same-origin', headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
    return { status: r.status, ok: r.ok, data: await r.json().catch(() => ({})) }
  } catch {
    return { status: 0, ok: false, data: {} }
  }
}
export const fetchPass = () => call('GET', '/api/me/pass')
export const redeem = (code) => call('POST', '/api/me/redeem', { code })
export const peek = (code) => call('GET', `/api/pass/peek?code=${encodeURIComponent(code)}`)

/** The string key for a refused code or invitation (pass.err.*); `.rel` for a wait. */
export function errorKey(res) {
  const e = (res && res.data && res.data.error) || ''
  if (!res || res.status === 0) return 'pass.err.network'
  if (res.status === 429) return 'pass.err.too_many'
  return (
    {
      code_format: 'pass.err.format',
      code_unknown: 'pass.err.unknown',
      code_ended: 'pass.err.ended',
      code_full: 'pass.err.full',
      invite_self: 'pass.err.self',
      invite_used: 'pass.err.used',
      invite_not_new: 'pass.err.not_new',
      invite_full: 'pass.err.invite_full',
    }[e] || 'pass.err.network'
  )
}

/** What a used code gave, as {key, vars} of pass.code.ok_* (the date in the reader's language). */
export function okMessage(d, lang) {
  const date = dateText(d.ends_at, lang)
  if (d.already) return { key: 'pass.code.already', vars: {} }
  if (d.kind === 'invite') return { key: 'pass.code.ok_invite', vars: { days: d.days, n: d.daily } }
  if (d.tier === 'org') return { key: 'pass.code.ok_org', vars: { name: d.via || '', n: d.daily, date } }
  return { key: 'pass.code.ok_friend', vars: { n: d.daily, date } }
}

export function dateText(iso, lang) {
  const d = new Date(iso)
  if (!iso || Number.isNaN(d.getTime())) return ''
  try {
    return d.toLocaleDateString(lang, { year: 'numeric', month: 'long', day: 'numeric' })
  } catch {
    return d.toDateString()
  }
}
export function timeText(iso, lang) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  try {
    return d.toLocaleTimeString(lang, { hour: 'numeric', minute: '2-digit' })
  } catch {
    return d.toLocaleTimeString()
  }
}
export function relIn(seconds, lang) {
  try {
    const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' })
    const m = Math.max(1, Math.round(seconds / 60))
    return m < 60 ? rtf.format(m, 'minute') : rtf.format(Math.round(m / 60), 'hour')
  } catch {
    return ''
  }
}

/** Copies text; true when it worked (the Clipboard API, else a selected field and execCommand). */
export async function copyText(text, field) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      if (field) {
        field.focus()
        field.select()
      }
      return document.execCommand('copy')
    } catch {
      return false
    }
  }
}
/** The system's share sheet, where there is one (phones); false when there is none or it was closed. */
export const canShare = () => typeof navigator !== 'undefined' && typeof navigator.share === 'function'
export async function shareLink(url, text) {
  if (!canShare()) return false
  try {
    await navigator.share({ title: 'DharmaTube', text, url })
    return true
  } catch {
    return false
  }
}

/** A string from a table `S` with {vars}; "<key>.one" when vars.n is 1 and the table has it. */
export function fmt(S, k, vars) {
  let s = (vars && String(vars.n) === '1' && S[`${k}.one`]) || S[k] || k
  if (vars) for (const [a, b] of Object.entries(vars)) s = s.split(`{${a}}`).join(String(b))
  return s
}
