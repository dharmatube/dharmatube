// UI strings for client modules, embedded by the server in <script id="i18n-data">.
let data = null
function load() {
  if (data) return data
  try {
    data = JSON.parse(document.getElementById('i18n-data')?.textContent || '{}')
  } catch {
    data = {}
  }
  data.dict ||= {}
  data.lang ||= document.documentElement.lang || 'en'
  return data
}
export function t(key, vars) {
  let s = load().dict[key] ?? key
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v))
  return s
}
export const uiLang = () => load().lang

export function relTime(ms) {
  const diff = (ms - Date.now()) / 1000
  const units = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]]
  try {
    const rtf = new Intl.RelativeTimeFormat(uiLang(), { numeric: 'auto' })
    for (const [u, s] of units) if (Math.abs(diff) >= s) return rtf.format(Math.round(diff / s), u)
    return t('time.just_now')
  } catch {
    return new Date(ms).toLocaleString()
  }
}
