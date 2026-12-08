import { useEffect, useState } from 'react'
import { api } from './api'
import { isAr, t } from './i18n'
import './prelaunch.css'
import { AuctionCard } from './AuctionCard'
import { ThemeToggle } from './ThemeSwitch'
import { useTheme } from './theme'

/*
 * The page visitors see before release: the owner's "Nashr Landing Page" design (Landing page board), built as designed.
 * "Let's talk" is a real request for access (Access, for Nashr's team to approve): once approved the person gets an
 * invitation, signs in, and sees the whole site. Light as designed, or dark with the header's theme button.
 */
export function PrelaunchPage() {
  // "Request access" elsewhere (the sign-in page) lands on the form
  useEffect(() => { if (location.pathname === '/request-access' || location.hash === '#request') document.getElementById('request')?.scrollIntoView() }, [])
  // the design's logo on light; the brand's white logo on dark
  const dark = useTheme() === 'dark', logo = dark ? '/brand/logo/nashr-logo-english-reversed.svg' : '/landing/nashr-logo.png'
  return <div className="nl" lang={isAr ? 'ar' : 'en'}>
    <section aria-label={t('Introduction')} className="nl-intro">
      <header className="nl-head">
        <div className="nl-wrap nl-headrow">
          <a href="/" aria-label={t('Nashr home')} className="nl-logo"><img src={logo} alt="Nashr" width={109} height={32} className={dark ? 'logo-img-brand nl-logo-dk' : undefined} /></a>
          <div className="nl-headtools"><ThemeToggle /><a href="/sign-in" className="nl-btn nl-signin">{t('Sign in')}</a></div>
        </div>
      </header>
      <div className="nl-wrap nl-herowrap">
        <div className="nl-hero">
          <h1 className="nl-up">{t('Your next campaign starts here')}</h1>
          <p className="nl-up2 nl-sub">{t('A smarter way to invest in premium media.')}</p>
          <div className="nl-hero-img">
            <div className="nl-plate"><AuctionCard /></div>
          </div>
        </div>
      </div>
    </section>

    <section aria-label={t('Marketplace highlights')} className="nl-capsband">
      <div className="nl-wrap nl-caps">
        <div><svg aria-hidden width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#C8102E" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z" /></svg>
          <div><h3>{t('Live slots')}</h3><p>{t('Bid on real inventory, in real time.')}</p></div></div>
        <div><svg aria-hidden width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#C8102E" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" /><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" /></svg>
          <div><h3>{t('AI-assisted buying')}</h3><p>{t('Optimize with AI, reach the right customers.')}</p></div></div>
        <div><svg aria-hidden width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#C8102E" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3 2 8l10 5 10-5-10-5z" /><path d="m2 13 10 5 10-5" /></svg>
          <div><h3>{t('Direct publisher data')}</h3><p>{t('Real-time slots from verified media outlets.')}</p></div></div>
      </div>
    </section>

    <Contact />

    <footer className="nl-foot">
      <div className="nl-wrap nl-footin">
        <div className="nl-footrow">
          <div className="nl-footbrand">
            <a href="/" aria-label={t('Nashr home')} className="nl-logo"><img src={logo} alt="Nashr" width={95} height={28} className={dark ? 'logo-img-brand nl-logo-dk' : undefined} /></a>
            <p>{t('A smarter way to invest in premium media.')}</p>
          </div>
          <div className="nl-legal"><span>{t('Legal')}</span><a href="/privacy">{t('Privacy Policy')}</a><a href="/terms">{t('Terms of Service')}</a></div>
        </div>
        <div className="nl-copy"><span>© {new Date().getFullYear()} Nashr. {t('All rights reserved.')}</span></div>
      </div>
    </footer>
  </div>
}

/** Let's talk: name, work email, company and a message; it reaches Nashr's team as a request for access. */
function Contact() {
  const [busy, setBusy] = useState(false), [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null)
  const [side, setSide] = useState<'brand' | 'media_outlet'>('brand') // buyers and media outlets get the right account from the start
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const f = e.currentTarget, v = (n: string) => ((f.elements.namedItem(n) as HTMLInputElement | null)?.value ?? '').trim()
    if (!v('name') || !v('email') || !v('company')) { setFeedback({ ok: false, text: t('Please complete Name, Work email, and Company.') }); return }
    setBusy(true); setFeedback(null)
    try {
      await api('/access-requests', { method: 'POST', body: { name: v('name'), email: v('email'), company: v('company'), companyType: side, ...(v('message') ? { message: v('message') } : {}) } })
      f.reset(); setFeedback({ ok: true, text: t('Thank you. Your enquiry has been received.') })
    } catch (err: any) { setFeedback({ ok: false, text: err.message }) } finally { setBusy(false) }
  }
  return <section aria-label={t('Contact')} className="nl-contact" id="request">
    <div className="nl-wrap nl-contactin">
      <div className="nl-talk">
        <h2>{t("Let's talk.")}</h2>
        <p>{t('Explore how the Nashr marketplace can expand your access to premium media.')}<br /><br />{t('Book a demo.')}</p>
      </div>
      <div className="nl-formcol">
        <form noValidate onSubmit={submit} className="nl-form">
          <div className="nl-side" role="radiogroup" aria-label={t('I am')}>
            {([['brand', t('Buyer')], ['media_outlet', t('Media')]] as const).map(([v, l]) =>
              <button key={v} type="button" role="radio" aria-checked={side === v} className={side === v ? 'on' : ''} onClick={() => setSide(v)}>{l}</button>)}
          </div>
          <div className="nl-pair">
            <label><span>{t('Name')}</span><input className="nl-in" name="name" type="text" autoComplete="name" placeholder={t('Name')} /></label>
            <label><span>{t('Work email')}</span>
              <div className="nl-mail" dir="ltr"><svg aria-hidden width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="var(--nl-ink-2)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" /></svg>
                <input className="nl-in" name="email" type="email" inputMode="email" autoComplete="email" placeholder="name@company.com" /></div></label>
          </div>
          <label><span>{t('Company')}</span><input className="nl-in" name="company" type="text" autoComplete="organization" placeholder={t('Organisation or agency')} /></label>
          <label><span>{t('Message')}</span><textarea className="nl-in" name="message" rows={3} maxLength={2000} placeholder={t('Tell us about your team or enquiry')} /></label>
          <div className="nl-send">
            <button className="nl-btn nl-submit" type="submit" disabled={busy}>{t('Book a demo')}</button>
            {feedback && <p role="status" aria-live="polite" style={{ color: feedback.ok ? 'var(--nl-red-text)' : 'var(--nl-error)' }}>{feedback.text}</p>}
          </div>
        </form>
      </div>
    </div>
  </section>
}
