// A value cached per isolate. Only the SETTLED value crosses requests.
//
// Workers cancel a request's pending I/O when that request ends. A promise created in request A and awaited in
// request B therefore never settles once A is done ("This promise was created by a request that has since ended, so
// it can never settle"): B fails, and a promise kept for the isolate's lifetime fails every later request too. Seen
// 2026-11-17 in the load test: the edge-cache middleware started the meta read, answered from the cache and ended,
// and video pages rendering at that moment waited on its promise and returned 500.
//
// So: the settled value is kept for `ttlMs`; a read in flight is shared only inside one request (`scope` is an object
// that lives exactly as long as the request, the Request itself), which lets a page start a read early and await it later.
export type IsolateCache<T> = {
  /** The cached value, or one read per `scope`. A rejected read is not kept. */
  get(scope: object, load: () => Promise<T>): Promise<T>
  clear(): void
}

export function isolateCache<T>(ttlMs: number): IsolateCache<T> {
  let hit: { at: number; value: T } | null = null
  const inFlight = new WeakMap<object, Promise<T>>()
  return {
    get(scope, load) {
      if (hit && (ttlMs === Infinity || Date.now() - hit.at < ttlMs)) return Promise.resolve(hit.value)
      let p = inFlight.get(scope)
      if (!p) {
        p = load().then((value) => {
          hit = { at: Date.now(), value }
          return value
        })
        inFlight.set(scope, p)
      }
      return p
    },
    clear() {
      hit = null
    },
  }
}
