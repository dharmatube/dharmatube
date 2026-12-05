// Fakes shared by notify.test.mjs and health.test.mjs (not a test file itself): an in-memory KV with metadata and list(),
// and a fetch stand-in that records what the Worker sent to Bark and Telegram.

export function fakeKv() {
  const m = new Map() // key -> { v, meta }
  const kv = {
    m,
    puts: 0,
    lists: 0,
    async get(k, t) {
      const e = m.get(k)
      if (e == null) return null
      return (typeof t === 'string' ? t : t?.type) === 'json' ? JSON.parse(e.v) : e.v
    },
    async put(k, v, o = {}) {
      kv.puts++
      m.set(k, { v: String(v), meta: o.metadata ?? null })
    },
    async delete(k) {
      m.delete(k)
    },
    async list({ prefix = '', cursor } = {}) {
      kv.lists++
      const keys = [...m.keys()].filter((k) => k.startsWith(prefix)).sort()
      const start = Number(cursor ?? 0)
      const page = keys.slice(start, start + 1000)
      const done = start + 1000 >= keys.length
      return { keys: page.map((name) => ({ name, metadata: m.get(name).meta ?? undefined })), list_complete: done, ...(done ? {} : { cursor: String(start + 1000) }) }
    },
  }
  return kv
}

/** Replace global fetch for one test: `answer(url, init)` returns a Response (or throws). Returns the log and a restore(). */
export function stubFetch(answer = () => new Response('{"ok":true}')) {
  const real = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    calls.push({ url: u, body: init.body ? JSON.parse(init.body) : null })
    return answer(u, init)
  }
  return { calls, restore: () => (globalThis.fetch = real) }
}

export const SECRETS = { BARK_KEY: 'bark-device-key', TELEGRAM_BOT_TOKEN: '12345:test-token', TELEGRAM_CHAT_ID: '-100200300' }
