// Every page: the header's account button, and sync for someone signed in. Pages are the same for everyone (edge-cached),
// so the signed-in look comes from here, after load, in the button's own 40 px box (nothing moves).
//   note     localStorage dt:acct:v1 = {uid, email, at}: written when this browser signs in, cleared when it signs out or
//            /api/me says the session is gone. Not a credential (the session is an HttpOnly cookie the page cannot read).
//   visitor  no note: nothing is asked, nothing else is loaded.
//   signed   GET /api/me (private, no-store) at most every 5 minutes, then sync.js pulls what changed elsewhere and sends
//            what changed here; between checks sync.js only sends changes. /account asks on every load.
// Ported from FashionTube (11-29).

export const HINT_KEY = 'dt:acct:v1'
const CHECK_MS = 5 * 60 * 1000

export function readHint() {
  try {
    const h = JSON.parse(localStorage.getItem(HINT_KEY) || 'null')
    return h && typeof h.uid === 'string' && typeof h.email === 'string' ? h : null
  } catch {
    return null
  }
}
export function writeHint(me) {
  const h = { uid: me.id, email: me.email, at: Date.now() }
  try {
    localStorage.setItem(HINT_KEY, JSON.stringify(h))
  } catch {
    /* blocked storage: the header stays plain */
  }
  paint(h)
  return h
}
export function clearHint() {
  try {
    localStorage.removeItem(HINT_KEY)
  } catch {
    /* blocked storage */
  }
  paint(null)
}

/** The header button: a person outline signed out; the address's first letter in a filled circle signed in. */
export function paint(h) {
  for (const btn of document.querySelectorAll('[data-acct-btn]')) {
    const initial = btn.querySelector('.acct-btn__initial')
    if (!btn.dataset.labelOut) btn.dataset.labelOut = btn.getAttribute('aria-label') || ''
    if (h) {
      btn.dataset.signedIn = ''
      if (initial) initial.textContent = ([...h.email][0] || '?').toUpperCase()
      const label = `${btn.dataset.labelIn || btn.dataset.labelOut}: ${h.email}`
      btn.setAttribute('aria-label', label)
      btn.title = label
    } else {
      delete btn.dataset.signedIn
      if (initial) initial.textContent = ''
      btn.setAttribute('aria-label', btn.dataset.labelOut)
      btn.title = btn.dataset.labelOut
    }
  }
}

/** localStorage dt:acct:gone = {at, lists}: the session ended elsewhere and this browser found out on some page; the
 *  account page says so once (account-page.js). */
export const GONE_KEY = 'dt:acct:gone'
/** The session of the account in the note `h` ended elsewhere ("Sign out everywhere" on another device, or it ran out):
 *  the account's lists leave this browser as at a sign-out here (sync.js sessionGone), the header goes back to signed
 *  out, and a note is left for the account page. Returns what happened to the lists ("removed" | "kept" | "none"). */
export async function sessionGone(h) {
  let lists = 'none'
  if (h?.uid) {
    try {
      lists = await (await import('./sync.js')).sessionGone(h.uid)
    } catch {
      /* the lists stay; nothing else depends on it */
    }
  }
  clearHint()
  if (lists !== 'none') {
    try {
      localStorage.setItem(GONE_KEY, JSON.stringify({ at: Date.now(), lists }))
    } catch {
      /* blocked storage */
    }
  }
  return lists
}

/** GET /api/me -> the parsed answer, or null when it could not be asked (offline): nothing changes then. */
export async function fetchMe() {
  try {
    const r = await fetch('/api/me', { credentials: 'same-origin', headers: { accept: 'application/json' }, cache: 'no-store' })
    if (!r.ok) return null
    return await r.json()
  } catch {
    return null
  }
}

async function boot() {
  const h = readHint()
  paint(h)
  const page = document.body?.dataset.page
  // the account page: account-page.js asks /api/me itself (on every load) and gets these helpers handed over, so both
  // share one copy of this module (this file is loaded as /account.js?v=…, an import would load a second one)
  const own = page === 'account'
  if (own) return (await import('./account-page.js')).init({ readHint, writeHint, clearHint, paint, fetchMe, sessionGone })
  if (!h) return
  const sync = await import('./sync.js')
  // the session ended elsewhere while this page was open (a 401 while sending changes)
  document.addEventListener(sync.SYNC_EVENT, (e) => {
    if (e.detail?.state === 'signed_out') sessionGone(h)
  })
  if (Date.now() - (h.at || 0) < CHECK_MS) return sync.watch(h.uid)
  const me = await fetchMe()
  if (!me) return sync.watch(h.uid)
  if (!me.signed_in) return sessionGone(h)
  writeHint(me)
  sync.start(me)
}

// another tab signed in or out
addEventListener('storage', (e) => {
  if (e.key === HINT_KEY) paint(readHint())
})

boot()
