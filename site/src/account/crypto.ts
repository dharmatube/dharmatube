// Small crypto helpers for sign-in and sessions (Web Crypto: the same in the Worker and in node --test).

const enc = new TextEncoder()

export const toHex = (buf: ArrayBuffer | Uint8Array) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')

export function b64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** n random bytes, base64url (32 bytes = 43 characters, 256 bits). */
export const randomToken = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)))

/** A uniform 6-digit code, "000000"–"999999" (rejection sampling: no bias toward low codes). */
export function randomCode(): string {
  const max = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000
  const buf = new Uint32Array(1)
  for (;;) {
    crypto.getRandomValues(buf)
    if (buf[0] < max) return String(buf[0] % 1_000_000).padStart(6, '0')
  }
}

export async function sha256hex(s: string): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', enc.encode(s)))
}

export async function hmacHex(key: string, msg: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return toHex(await crypto.subtle.sign('HMAC', k, enc.encode(msg)))
}

/** Compares two strings in time that depends on their length only (the hex digests compared are always 64 long). */
export function sameString(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return d === 0
}
