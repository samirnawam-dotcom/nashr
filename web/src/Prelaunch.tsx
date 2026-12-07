import { useEffect, useState } from 'react'
import { api } from './api'
import { LangSwitch, isAr, t } from './i18n'
import { Logo } from './Logo'
import './prelaunch.css'

/*
 * The page visitors see before release (owner's landing page, 7 Dec), in Nashr's own style: black, white, hairlines. A live
 * auction card shows what Nashr is; "Let's talk" is a real request for access (Access, for Nashr's team to approve): once
 * approved the person gets an invitation, signs in, and sees the whole site.
 */
const FEATURES: [string, string, string][] = [
  ['M13 2 4 14h7l-1 8 9-12h-7z', 'Live slots', 'Bid on real inventory, in real time.'],
  ['M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1', 'AI-assisted buying', 'Optimize with AI, reach the right customers.'],
  ['M12 3 3 8l9 5 9-5zM3 13l9 5 9-5', 'Direct publisher data', 'Real-time slots from verified media outlets.'],
]

export function PrelaunchPage() {
  // "Request access" elsewhere (the sign-in page) lands on the form
  useEffect(() => { if (location.pathname === '/request-access' || location.hash === '#request') document.getElementById('request')?.scrollIntoView() }, [])
  return <div className="pl" lang={isAr ? 'ar' : 'en'}>
    <header className="pl-top">
      <Logo href="/" height={24} />
      <nav className="pl-nav" aria-label={t('Menu')}>
        <LangSwitch className="pl-lang" />
        <a href="/sign-in" className="pl-signin">{t('Sign in')}</a>
      </nav>
    </header>

    <main>
      <section className="pl-hero" aria-labelledby="pl-h1">
        <div className="pl-hero-text">
          <h1 id="pl-h1">{t('Your next campaign starts here')}</h1>
          <p className="pl-sub">{t('A smarter way to invest in premium media.')}</p>
        </div>
        <AuctionCard />
      </section>

      <ul className="pl-feats">{FEATURES.map(([d, title, line]) => <li key={title}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={d} /></svg>
        <span><b>{t(title)}</b><span>{t(line)}</span></span></li>)}</ul>

      <RequestForm />
    </main>

    <footer className="pl-foot">
      <div className="pl-foot-main">
        <div><Logo href="/" height={20} /><p>{t('A smarter way to invest in premium media.')}</p></div>
        <nav aria-label={t('Legal')}><span className="pl-foot-h">{t('Legal')}</span><a href="/privacy">{t('Privacy Policy')}</a><a href="/terms">{t('Terms of Service')}</a></nav>
      </div>
      <p className="pl-copy">© {new Date().getFullYear()} Nashr. {t('All rights reserved.')}</p>
    </footer>
  </div>
}

/** What a live listing looks like: a homepage takeover at auction, its clock running down. (An illustration, not a real listing.) */
function AuctionCard() {
  const [left, setLeft] = useState(134) // seconds: 00:02:14
  useEffect(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const k = setInterval(() => setLeft(s => s > 1 ? s - 1 : 134), 1000)
    return () => clearInterval(k)
  }, [])
  const clock = [Math.floor(left / 3600), Math.floor(left / 60) % 60, left % 60].map(n => String(n).padStart(2, '0')).join(':')
  return <div className="pl-stack" aria-label={t('A live auction on Nashr')} role="img">
    <div className="pl-card pl-card-3" aria-hidden /><div className="pl-card pl-card-2" aria-hidden />
    <div className="pl-card pl-card-1" aria-hidden>
      <img src="/brand/digital-card.jpg" alt="" width={140} height={120} />
      <div className="pl-card-what">
        <span className="pl-card-brand"><i>HL</i>Harbor Ledger</span>
        <span className="pl-card-name">{t('Homepage Takeover')}</span>
        <span className="pl-live"><i />{t('Live Auction')}</span>
      </div>
      <div className="pl-card-nums">
        <span className="pl-k">{t('Ends in')}</span><b className="num" dir="ltr">{clock}</b>
        <span className="pl-k">{t('Current Bid')}</span><b className="num" dir="ltr"><small>AED</small> 35,000</b>
      </div>
    </div>
  </div>
}

/** "Let's talk": name, email, company and a message; Nashr's team reviews it and emails an invitation. */
function RequestForm() {
  const [side, setSide] = useState<'brand' | 'media_outlet'>('brand')
  const [f, setF] = useState({ name: '', email: '', company: '', message: '' })
  const [sent, setSent] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value })
  async function submit(e: React.FormEvent) {
    e.preventDefault(); setError(''); setBusy(true)
    try { await api('/access-requests', { method: 'POST', body: { ...f, message: f.message.trim() || undefined, companyType: side } }); setSent(true) }
    catch (err: any) { setError(err.message) }
    finally { setBusy(false) }
  }
  return <section className="pl-talk" id="request" aria-labelledby="pl-talk-h">
    <div className="pl-talk-in">
      <div className="pl-talk-text">
        <h2 id="pl-talk-h">{sent ? t('Thank you.') : t("Let's talk.")}</h2>
        {sent ? <p>{t("Nashr's team reviews every request and will email you an invite link once approved.")}</p>
          : <><p>{t('Explore how the Nashr marketplace can expand your access to premium media.')}</p><p>{t('Book a demo.')}</p></>}
      </div>
      {!sent && <form className="pl-form" onSubmit={submit}>
        <div className="pl-tabs" role="radiogroup" aria-label={t('I am')}>
          {([['brand', t('I buy media')], ['media_outlet', t('I sell media')]] as const).map(([v, l]) =>
            <button key={v} type="button" role="radio" aria-checked={side === v} className={side === v ? 'on' : ''} onClick={() => setSide(v)}>{l}</button>)}
        </div>
        <div className="pl-row">
          <label className="pl-field"><span>{t('Name')}</span><input required autoComplete="name" placeholder={t('Name')} value={f.name} onChange={set('name')} /></label>
          <label className="pl-field"><span>{t('Work email')}</span>
            <span className="pl-mail" dir="ltr"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" /></svg>
              <input type="email" dir="ltr" required autoComplete="email" inputMode="email" placeholder="name@company.com" value={f.email} onChange={set('email')} /></span></label>
        </div>
        <label className="pl-field"><span>{t('Company')}</span><input required autoComplete="organization" placeholder={t('Organisation or agency')} value={f.company} onChange={set('company')} /></label>
        <label className="pl-field"><span>{t('Message')}</span><textarea rows={3} maxLength={2000} placeholder={t('Tell us about your team or enquiry')} value={f.message} onChange={set('message')} /></label>
        {error && <p className="pl-error" role="alert">{error}</p>}
        <button type="submit" className="pl-submit" disabled={busy}>{busy ? t('Sending…') : t('Book a demo')}</button>
      </form>}
    </div>
  </section>
}
