import { type Db, pool } from './db.js'
import { sendMail, smtpConfig } from './smtp.js'
import { AR } from '../../web/src/i18n-ar.js'
import { noticeHref, noticeTexts } from '../../web/src/notices.js'
import { arabicFor } from '../../web/src/server-text.js'

/*
 * Email. Everything goes through the outbox table, inside the same transaction as the change it reports (so a refused step
 * sends nothing). With SMTP set up the worker sends it, retrying with growing gaps; without SMTP it is held, and Nashr's
 * team can read it on the Emails page. Each person gets email in the language they use Nashr in, with the same wording as
 * the bell. Emails about money, bookings to act on, deadlines, disputes and account security always go; bids, saved-search
 * alerts and messages follow each person's choices on their account page.
 */
type Lang = 'en' | 'ar'
export const site = () => (process.env.SITE_URL ?? 'http://localhost:5173').replace(/\/$/, '')
export const tr = (lang: Lang) => (en: string, vars: Record<string, string | number> = {}) =>
  (lang === 'ar' ? AR[en] ?? en : en).replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''))
export const money = (lang: Lang) => (fils: number) => {
  const n = (fils / 100).toLocaleString('en-US', { maximumFractionDigits: fils % 100 ? 2 : 0, minimumFractionDigits: fils % 100 ? 2 : 0 })
  return lang === 'ar' ? `${n} درهم` : `AED ${n}`
}
const day = (lang: Lang) => (iso: string) => new Date(iso).toLocaleDateString(lang === 'ar' ? 'ar-AE-u-nu-latn' : 'en-GB', { timeZone: 'Asia/Dubai', day: 'numeric', month: 'short' })
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))

/** A paragraph faces the way its own language reads (the invite mixes both), whatever the email's language. Mail apps ignore
 * dir="auto" for alignment, so it is spelled out. Returns the opening of the style attribute. */
const side = (text: string) => { const first = text.match(/[A-Za-z\u0600-\u06FF]/)?.[0] ?? 'a'
  return /[\u0600-\u06FF]/.test(first) ? 'dir="rtl" style="text-align:right;' : 'dir="ltr" style="text-align:left;' }

/** One email, both versions: a short HTML page that reads well in every mail app (right to left in Arabic), and plain text. */
export function renderEmail(lang: Lang, e: { title: string; paragraphs: string[]; cta?: { label: string; url: string }; footer: string }) {
  const dir = lang === 'ar' ? 'rtl' : 'ltr', align = lang === 'ar' ? 'right' : 'left'
  const font = lang === 'ar' ? "'Readex Pro', Tahoma, Arial, sans-serif" : "'Source Sans 3', 'Segoe UI', Arial, Helvetica, sans-serif"
  const html = `<!doctype html><html lang="${lang}" dir="${dir}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(e.title)}</title></head>
<body style="margin:0;padding:0;background:#f4f4f2;font-family:${font};color:#0b0b0c">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f2;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #e4e3e0" dir="${dir}">
<tr><td style="background:#ffffff;padding:20px 24px 16px;text-align:${align};border-bottom:1px solid #e4e3e0"><img src="${site()}/brand/logo/nashr-logo-primary-email.png" width="148" height="24" alt="Nashr نشر" style="display:inline-block;border:0;height:24px;width:148px;color:#0b0b0c;font-size:18px;font-weight:600"></td></tr>
<tr><td style="padding:24px;text-align:${align};font-size:15px;line-height:1.6">
<h1 ${side(e.title)}margin:0 0 12px;font-size:20px;line-height:1.35">${esc(e.title)}</h1>
${e.paragraphs.map(p => `<p ${side(p)}margin:0 0 12px">${esc(p)}</p>`).join('\n')}
${e.cta ? `<p style="margin:20px 0 4px"><a href="${esc(e.cta.url)}" style="display:inline-block;background:#0b0b0c;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:6px;font-weight:600">${esc(e.cta.label)}</a></p>` : ''}
</td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid #e4e3e0;font-size:13px;color:#55534f;line-height:1.5">${e.footer.split('\n').map(l => `<div ${side(l)}">${esc(l)}</div>`).join('')}</td></tr>
</table></td></tr></table></body></html>`
  const text = [e.title, '', ...e.paragraphs, ...(e.cta ? ['', `${e.cta.label}: ${e.cta.url}`] : []), '', '—', e.footer].join('\n')
  return { html, text }
}

/** Queue one email (the outbox sends it, or holds it until SMTP is set up). */
// The demo accounts' made-up addresses (a demo server, NASHR_DEMO=1): their mail would only bounce, so it stays in the outbox for staff to read.
const DEMO_INBOXES = ['demo@northwind.ae', 'huda@brightagency.ae', 'sales@skyline.ae', 'ops@nashr.ae', 'omar@nashr.ae']
const demoInbox = (to: string) => process.env.NASHR_DEMO === '1' && DEMO_INBOXES.includes(to.trim().toLowerCase())

export async function queue(db: Db, m: { to: string; userId?: string | null; companyId?: string | null; kind: string; subject: string; text: string; html: string }, at: Date) {
  const on = !!smtpConfig() && !demoInbox(m.to)
  await db.query(`insert into outbox (to_email, user_id, company_id, kind, subject, text_body, html_body, status, next_attempt_at, created_at)
    values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`, [m.to, m.userId ?? null, m.companyId ?? null, m.kind, m.subject.slice(0, 200), m.text, m.html, on ? 'queued' : 'held', at])
  return on
}

// Which emails a person can switch off (on their account page); everything else always goes.
function choice(kind: string): 'bids' | 'alerts' | 'messages' | null {
  if (kind === 'message.new') return 'messages'
  if (kind === 'search.match') return 'alerts'
  if (['bid.outbid', 'bid.auto_raised', 'bid.auto_cap', 'bid.closed_lost', 'bid.not_selected', 'interest.not_selected', 'interest.expired'].includes(kind)) return 'bids'
  return null
}

/** What a notice says to one person, in their language: the bell's wording, a short title, and the page it opens. */
export function noticeMessage(lang: Lang, role: string, kind: string, dealId: string | null, data: any) {
  const t = tr(lang)
  const said = noticeTexts(t, money(lang), day(lang), lang === 'ar' ? arabicFor : s => s)[kind]?.({ kind, dealId, data }) ?? t('You have a new notification on Nashr.')
  const title = said.length > 90 ? said.slice(0, 87).replace(/\s+\S*$/, '') + '…' : said
  return { said, title, url: site() + (noticeHref({ kind, dealId, data }, role) ?? '/') }
}
export const wantsNotice = (kind: string, prefs: any) => { const pick = choice(kind); return !pick || { bids: true, alerts: true, messages: true, ...prefs }[pick] !== false }

/** A notification for a company becomes an email to each active person there who wants it. Called by notify(). */
export async function queueNoticeEmails(db: Db, companyId: string, kind: string, dealId: string | null, data: any, at: Date) {
  const people = (await db.query(`select id, email, role, lang, email_prefs from users where company_id = $1 and status = 'active'`, [companyId])).rows
  if (!people.length) return
  const ref = dealId ? (await db.query(`select ref from deals where id = $1`, [dealId])).rows[0]?.ref ?? null : null
  const pick = choice(kind)
  for (const p of people) {
    if (pick && { bids: true, alerts: true, messages: true, ...p.email_prefs }[pick] === false) continue
    const lang: Lang = p.lang === 'ar' ? 'ar' : 'en', t = tr(lang)
    const { said, title, url } = noticeMessage(lang, p.role, kind, dealId, data)
    const { html, text } = renderEmail(lang, {
      title, paragraphs: [...(said !== title ? [said] : []), ...(ref ? [t('Order {ref}', { ref })] : [])], cta: { label: t('Open in Nashr'), url },
      footer: pick ? t('You get these emails because of your choices on Nashr. Change them under Your account.') : t('Nashr sends this email about your bookings, payments or account. It cannot be switched off.'),
    })
    await queue(db, { to: p.email, userId: p.id, companyId, kind, subject: title, text, html }, at)
  }
}

/** The invite link, by email. Returns whether it will actually be sent (SMTP set up) or only kept in the outbox. */
export async function queueInviteEmail(db: Db, a: { userId: string; to: string; name: string; company: string; link: string }, at: Date) {
  const lang: Lang = 'en', t = tr(lang) // a new person has not chosen a language yet: English with an Arabic line
  const { html, text } = renderEmail(lang, { title: t('You are invited to Nashr'),
    paragraphs: [t('Hello {name},', { name: a.name }), t('{company} has invited you to Nashr, the marketplace for booking advertising across the UAE. Choose a password to join. The link works once.', { company: a.company }),
      tr('ar')('{company} has invited you to Nashr, the marketplace for booking advertising across the UAE. Choose a password to join. The link works once.', { company: a.company })],
    cta: { label: `${t('Join Nashr')} · ${tr('ar')('Join Nashr')}`, url: site() + a.link }, footer: `${t('If you did not expect this, you can ignore it.')}\n${tr('ar')('If you did not expect this, you can ignore it.')}` })
  return queue(db, { to: a.to, userId: a.userId, kind: 'access.invite', subject: `${t('You are invited to Nashr')} · ${tr('ar')('You are invited to Nashr')}`, text, html }, at)
}

/** A new event registration, by email to the extra addresses in REGISTRATION_EMAILS (comma-separated; people outside Nashr's
 * staff accounts, e.g. the owners' own inboxes). Staff accounts already get it through their notification. */
export async function queueRegistrationEmails(db: Db, r: { name: string; company: string; side: string; event: string; email: string; phone: string }, at: Date) {
  const to = [...new Set((process.env.REGISTRATION_EMAILS ?? '').split(/[,;\s]+/).map(e => e.trim().toLowerCase()).filter(e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)))]
  if (!to.length) return
  const t = tr('en'), title = t('New registration: {name}', { name: r.name })
  const { html, text } = renderEmail('en', { title, paragraphs: [
    `${t('Name')}: ${r.name}`, `${t('Company')}: ${r.company}`, `${t('I am')}: ${r.side === 'media_outlet' ? t('Media outlet') : t('Buyer')}`,
    `${t('Email')}: ${r.email}`, `${t('Phone')}: ${r.phone}`, `${t('Event')}: ${r.event}`],
    cta: { label: t('Open Registrations'), url: site() + '/registrations' }, footer: t('Nashr sends this email for each new registration.') })
  for (const addr of to) await queue(db, { to: addr, kind: 'registration.new', subject: title, text, html }, at)
}

/** Each new request to join Nashr, to the same inboxes as registrations (REGISTRATION_EMAILS): approve it under Access. */
export async function queueAccessRequestEmails(db: Db, r: { name: string; company: string; companyType: string; role?: string; email: string; phone?: string | null; message?: string | null }, at: Date) {
  const to = [...new Set((process.env.REGISTRATION_EMAILS ?? '').split(/[,;\s]+/).map(e => e.trim().toLowerCase()).filter(e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)))]
  if (!to.length) return
  const t = tr('en'), title = `New access request: ${r.company}`
  const { html, text } = renderEmail('en', { title, paragraphs: [
    `${t('Name')}: ${r.name}`, `${t('Company')}: ${r.company}`, `${t('I am')}: ${r.companyType === 'media_outlet' ? t('Media outlet') : t('Buyer')}`,
    ...(r.role ? [`${t('Your role')}: ${r.role}`] : []), `${t('Email')}: ${r.email}`, ...(r.phone ? [`${t('Phone')}: ${r.phone}`] : []), ...(r.message?.trim() ? [`${t('Message')}: ${r.message.trim()}`] : [])],
    cta: { label: t('Open Access'), url: site() + '/access' }, footer: 'Approve the request under Access and Nashr emails them an invitation to set their password.' })
  for (const addr of to) await queue(db, { to: addr, kind: 'access.requested', subject: title, text, html }, at)
}

/** A password reset link, by email (only when SMTP is set up: otherwise Nashr's team issues it). */
export async function queueResetEmail(db: Db, a: { userId: string; to: string; name: string; lang: Lang; link: string }, at: Date) {
  const t = tr(a.lang)
  const { html, text } = renderEmail(a.lang, { title: t('Reset your password'),
    paragraphs: [t('Hello {name},', { name: a.name }), t('Someone asked to reset the password of your Nashr account. Use the link to choose a new one. It works once, for 24 hours.')],
    cta: { label: t('Choose a new password'), url: site() + a.link }, footer: t('If you did not ask, ignore this email: your password stays the same.') })
  return queue(db, { to: a.to, userId: a.userId, kind: 'access.reset_link', subject: t('Reset your password'), text, html }, at)
}

const RETRY_MINUTES = [1, 5, 30, 120, 480]
/** The worker: send what is due, a few at a time; a failure waits longer each time and gives up after five tries. */
export async function runOutbox(at: Date, send = sendMail) {
  const cfg = smtpConfig()
  if (!cfg) return 0
  const due = (await pool.query(`update outbox set next_attempt_at = $1::timestamptz + interval '10 minutes' where id in (
      select id from outbox where status = 'queued' and next_attempt_at <= $1 order by created_at limit 20 for update skip locked) returning *`, [at])).rows
  for (const m of due) {
    try {
      const id = await send(cfg, { to: m.to_email, subject: m.subject, text: m.text_body, html: m.html_body })
      await pool.query(`update outbox set status = 'sent', sent_at = $2, message_id = $3, attempts = attempts + 1, last_error = null where id = $1`, [m.id, at, id])
    } catch (e: any) {
      const tries = m.attempts + 1, gap = RETRY_MINUTES[tries - 1]
      await pool.query(`update outbox set attempts = $2, last_error = $3, status = $4, next_attempt_at = $5 where id = $1`,
        [m.id, tries, String(e?.message ?? e).slice(0, 500), gap ? 'queued' : 'failed', gap ? new Date(at.getTime() + gap * 60_000) : null])
    }
  }
  return due.length
}
