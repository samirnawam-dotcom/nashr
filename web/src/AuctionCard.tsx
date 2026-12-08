import { useEffect, useState } from 'react'
import { t } from './i18n'
import './auction-card.css'

/**
 * A live auction, drawn in code (the owner's landing page figure): three frosted cards, the front one with an outlet's
 * thumbnail, its name and listing, a Live Auction tag, a countdown and the current bid. `tone` "light" keeps it light
 * whatever the theme (the landing page); "auto" follows the app's light or dark theme. Illustration only: nothing real.
 */
export function AuctionCard({ tone = 'auto', outlet = 'Harbor Ledger', listing = 'Homepage Takeover', bid = '35,000', seconds = 134 }:
  { tone?: 'auto' | 'light'; outlet?: string; listing?: string; bid?: string; seconds?: number }) {
  const [left, setLeft] = useState(seconds)
  useEffect(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const k = setInterval(() => setLeft(s => s > 1 ? s - 1 : seconds), 1000)
    return () => clearInterval(k)
  }, [seconds])
  const clock = [Math.floor(left / 3600), Math.floor(left / 60) % 60, left % 60].map(n => String(n).padStart(2, '0')).join(':')
  return <div className={`ac ac-${tone}`} role="img" aria-label={t('A live auction: {listing} on {outlet}, current bid AED {bid}', { listing: t(listing), outlet, bid })}>
    <div className="ac-stage" aria-hidden>
      <div className="ac-card ac-back ac-up-2" />
      <div className="ac-card ac-back ac-up-1" />
      <div className="ac-card ac-back ac-down-2" />
      <div className="ac-card ac-back ac-down-1" />
      <div className="ac-card ac-front">
        <div className="ac-thumb">
          <img src="/landing/silk.webp" alt="" width={320} height={320} decoding="async" />
        </div>
        <div className="ac-what">
          <span className="ac-outlet"><i className="ac-mark"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round"><path d="M5 9c2.3-2 4.7-2 7 0s4.7 2 7 0M5 15c2.3-2 4.7-2 7 0s4.7 2 7 0" /></svg></i>{outlet}</span>
          <span className="ac-listing">{t(listing)}</span>
          <span className="ac-live"><i />{t('Live Auction')}</span>
        </div>
        <div className="ac-nums">
          <span className="ac-k">{t('Ends in')}</span><b className="ac-clock" dir="ltr">{clock}</b>
          <span className="ac-k">{t('Current Bid')}</span><b className="ac-bid" dir="ltr"><small>AED</small> {bid}</b>
        </div>
      </div>
    </div>
  </div>
}
