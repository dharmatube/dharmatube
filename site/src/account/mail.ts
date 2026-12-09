// Sending mail: one function, sendMail(env, to, subject, text, html), over Cloudflare Email Service's send binding
// (wrangler.jsonc "send_email": binding MAIL; docs: developers.cloudflare.com/email-service/api/send-emails/workers-api/).
// `env.MAIL.send({from, to, subject, text, html, replyTo})` resolves to {messageId} and throws an Error with a `code`
// (E_SENDER_DOMAIN_NOT_AVAILABLE, E_RATE_LIMIT_EXCEEDED, E_DAILY_LIMIT_EXCEEDED, E_RECIPIENT_SUPPRESSED, …).
// Without the binding nothing is sent: the caller decides what to do (the sign-in code is printed in local dev only).
// Never logged: the recipient, the subject, the body.
import { SITE_NAME } from '../lib/brand'
import { dirOf, htmlLang, type Lang, type T } from '../i18n'

export type MailEnv = { MAIL?: SendEmail; MAIL_FROM?: string }
export type MailResult = { ok: true; id: string } | { ok: false; reason: 'unconfigured' | 'failed'; code?: string }

export const DEFAULT_FROM = 'noreply@dharmatube.tv'

export async function sendMail(env: MailEnv, to: string, subject: string, text: string, html: string, replyTo?: string): Promise<MailResult> {
  if (!env.MAIL || typeof env.MAIL.send !== 'function') return { ok: false, reason: 'unconfigured' }
  const from = (env.MAIL_FROM ?? '').trim() || DEFAULT_FROM
  try {
    const r = await env.MAIL.send({ from: { email: from, name: SITE_NAME }, to, subject, text, html, ...(replyTo ? { replyTo } : {}) })
    return { ok: true, id: r?.messageId ?? '' }
  } catch (err) {
    const code = String((err as { code?: string })?.code ?? (err instanceof TypeError ? 'TypeError' : 'unknown'))
    console.error(JSON.stringify({ evt: 'mail', ok: false, code }))
    return { ok: false, reason: 'failed', code }
  }
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** The sign-in mail in the visitor's language: the code (also in the subject, so it shows in a notification), the link
 *  that signs in with one tap, how long both work, and what to do if it was not you. Plain text and a plain HTML twin
 *  that says its language and direction (lang, dir: the page's own, i18n/index.ts). */
export function signInMail(t: T, lang: Lang, code: string, link: string, minutes: number) {
  const subject = t('mail.subject', { code })
  const lines = [t('mail.code', { code }), '', t('mail.link'), link, '', t('mail.expires', { m: minutes }), t('mail.not_you')]
  const text = lines.join('\n')
  const html = `<!doctype html><html lang="${htmlLang(lang)}" dir="${dirOf(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:24px;background:#ffffff;color:#0f0f0f;font:16px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<div style="max-width:480px;margin:0 auto">
<p style="margin:0 0 16px;font-weight:600">${SITE_NAME}</p>
<p style="margin:0 0 8px">${esc(t('mail.code_lead'))}</p>
<p style="margin:0 0 24px;font-size:32px;font-weight:700;letter-spacing:6px;direction:ltr;unicode-bidi:isolate">${esc(code)}</p>
<p style="margin:0 0 24px"><a href="${esc(link)}" style="display:inline-block;padding:12px 20px;border-radius:999px;background:#0f0f0f;color:#ffffff;text-decoration:none;font-weight:600">${esc(t('mail.button'))}</a></p>
<p style="margin:0 0 8px;color:#3f3f46;font-size:14px">${esc(t('mail.expires', { m: minutes }))}</p>
<p style="margin:0;color:#3f3f46;font-size:14px">${esc(t('mail.not_you'))}</p>
</div></body></html>`
  return { subject, text, html }
}
