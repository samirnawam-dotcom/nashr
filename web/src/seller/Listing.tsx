import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { dayLabel } from '../format'
import { todayInDubai } from '../calendar/layout'
import { t } from '../i18n'
import { tm } from '../i18n-server'
import { CHANNEL_NAME } from '../media'
import { money } from './common'
import { formatLabel, joinName } from '../../../server/shared/products'

/*
 * Listing (owner's rules): put a product's media type or programme on sale for chosen dates. Four steps: the product (skipped when
 * it is already picked), the dates, how it is sold, and the price (pre-filled from its default price).
 */
export type Sellable = { id: string; kind: 'main' | 'programme'; name: string; days: number[]; startsAt: string | null; endsAt: string | null; breaks: { label: string; at?: string }[]
  format: string | null; saleType: string; startingPrice: number; defaultPrice: number | null; buyNowPrice: number | null; reservePrice: number | null; autoAccept?: boolean; description?: string | null; specs?: string | null
  anyBreakPrice: number | null; packagePrice: number | null; listing: string; horizonWeeks: number; creativeDays: number; closeDays: number; details: Record<string, any>
  openSlots: number; nextAt: string | null; sold: number }
export type Media = { nameAr?: string | null; website?: string | null; audiences?: string[]; blockedAdvertisers?: string[]; id: string; channel: string; channelOther: string | null; name: string; description: string | null; language: string | null; audience: string | null
  markets: string[]; reach: number | null; reachUnit: string | null; sectors: string[]; blocked: string[]; defaultPrice: number | null; creativeDays: number | null; closeDays: number | null
  specType: string | null; specDetail: string | null; notes: string | null; details: Record<string, any>; coverUrl: string | null; sellable: Sellable[] }
export type Product = { id: string; name: string; description: string | null; notes: string | null; logoUrl: string | null; media: Media[] }

export const mediaName = (m: Pick<Media, 'channel' | 'channelOther'>) => m.channel === 'other' ? m.channelOther || t('Other') : CHANNEL_NAME[m.channel] ?? m.channel
/** A title always starts with the outlet's name, then the programme or the format: "Skyline FM · Morning Markets", "The National · Custom". */
export const titleOf = (p: Pick<Product, 'name'>, s: Pick<Sellable, 'name'>) => s.name && s.name !== p.name ? `${p.name} · ${s.name}` : p.name
/** A product's title: "The National · Custom" when it is sold as one, its own name ("Skyline FM Radio") when it is sold by programme. */
/** Radio, TV and podcast products can be sold show by show (also true of products made before the tick-box existed). */
// a podcast is sold by its ad slots when it has any (owner's fixes, 4 Dec); radio and TV when set to sell by programme
export const byProgramme = (m: Media) => m.channel === 'podcast' ? m.sellable.some(s => s.kind === 'programme') : !!m.details?.programmes || m.sellable.some(s => s.kind === 'programme')
/** A product's name, without its outlet (owner's final touches): "Full Episode - Sponsorship / Partnership". */
export const productTitle = (_p: Pick<Product, 'name'> | null, m: Media) => { const main = byProgramme(m) ? undefined : m.sellable.find(s => s.kind === 'main')
  return joinName(m.name, main ? main.name : formatLabel(m.channel, m.details)) }
/** One sellable thing named without its outlet: the product's own name, or "Full Episode - Pre-roll" for an ad slot or programme. */
export const sellableTitle = (m: Media, s: Sellable) => s.kind === 'main' ? productTitle(null, m) : joinName(m.name, s.name)
/** Every sellable thing the publisher can list, named the way the owner wrote it (no outlet in front). */
export function choices(products: Product[]) {
  return products.flatMap(p => p.media.flatMap(m => m.sellable.map(s => ({ id: s.id, s, m, p, label: sellableTitle(m, s) }))))
}

const LENGTHS: [string, string, number][] = [['once', 'One time only', 0], ['4', '4 weeks', 4], ['8', '8 weeks', 8], ['12', '12 weeks', 12], ['rolling', 'Keep it on sale', 8], ['other', 'Other', 0]]
const SOLD: [string, string, string][] = [
  ['auction', 'Auction', 'Buyers bid against each other; you accept the best bid.'],
  ['fixed', 'Fixed price', 'One price. Several buyers can make offers at that price; you pick one.'],
  ['quick_sale', 'Quick sale', 'Buyers can offer lower, higher or the same as the price; you pick one.'],
]

/**
 * List it. One product, or (owner's final touches, 17 Dec) several ad slots of one product at once: step 1 shows them as tick boxes,
 * the dates and the way it is sold apply to each ticked one, and step 4 has a price line for each. One listing a date: dates already
 * listed are left alone and named. The button turns off on the first click until the answer comes back.
 */
export function ListingPanel({ products, placementId, date, onClose, onDone }: { products: Product[]; placementId?: string; date?: string; onClose: () => void; onDone?: () => void }) {
  const all = choices(products)
  // a single product whose ad slots or programmes are sold on their own: tick boxes
  const media = products.length === 1 && products[0].media.length === 1 ? products[0].media[0] : null
  const multi = !placementId && !!media && media.sellable.length > 1 && media.sellable.every(x => x.kind === 'programme')
  const [ticked, setTicked] = useState<string[]>(placementId ? [placementId] : multi ? [] : all[0] ? [all[0].id] : [])
  const picks = ticked.map(id => all.find(x => x.id === id)).filter(Boolean) as ReturnType<typeof choices>
  const pick = picks[0], s = pick?.s, one = picks.length === 1
  const today = todayInDubai()
  const [from, setFrom] = useState(date && date >= today ? date : today), [len, setLen] = useState('4'), [weeks, setWeeks] = useState('6')
  const [sold, setSold] = useState(s?.saleType ?? 'auction'), [prices, setPrices] = useState<Record<string, string>>({}), [buyNow, setBuyNow] = useState(''), [reserve, setReserve] = useState('')
  const [anyBreak, setAnyBreak] = useState(''), [allBreaks, setAllBreaks] = useState('')
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [note, setNote] = useState(''), sending = useRef(false)
  const priceOf = (x: Sellable) => prices[x.id] ?? String((x.defaultPrice ?? x.startingPrice) / 100)
  useEffect(() => { if (!s) return; setSold(s.saleType); setBuyNow(''); setReserve(''); setAnyBreak(''); setAllBreaks('') }, [ticked.join()])
  const fils = (v: string) => v.trim() ? Math.round(Number(v.replace(/,/g, '')) * 100) : null
  const isMagazine = pick?.m.channel === 'magazine'
  const closeDays = Math.max(0, ...picks.map(x => x.s.closeDays))
  const ready = picks.length > 0 && picks.every(x => fils(priceOf(x.s))! >= 100)
  async function save() {
    if (!picks.length || sending.current) return
    sending.current = true; setBusy(true); setError(''); setNote('')
    const L = LENGTHS.find(x => x[0] === len)!, made: number[] = [], problems: string[] = []
    try {
      for (const x of picks) {
        try {
          const r = await api<{ slots: number }>('/seller/listings', { method: 'POST', body: { placementId: x.s.id, from, length: len === 'once' ? 'once' : len === 'rolling' ? 'rolling' : 'weeks',
            ...(len === 'once' ? {} : { weeks: len === 'other' ? Math.max(1, Math.min(26, Number(weeks) || 1)) : L[2] }), saleType: sold, startingPrice: fils(priceOf(x.s)),
            ...(sold === 'auction' && one ? { buyNowPrice: fils(buyNow), reservePrice: fils(reserve) } : {}),
            ...(one && x.s.breaks.length ? { anyBreakPrice: fils(anyBreak), packagePrice: fils(allBreaks) } : {}) } })
          made.push(r.slots)
        } catch (e: any) { problems.push(picks.length > 1 ? `${x.s.name}: ${tm(e.message)}` : tm(e.message)) }
      }
      const n = made.reduce((a, b) => a + b, 0)
      if (n) setNote(t('Listed: {n} new slots on sale from {date}.', { n, date: dayLabel(from, { day: 'numeric', month: 'short' }) }))
      else if (!problems.length) setNote(t('Nothing new went on sale: those dates are already listed, or too close to sell (bidding closes {n} days before).', { n: closeDays }))
      if (problems.length) setError(problems.join(' '))
      if (n) onDone?.()
    } finally { sending.current = false; setBusy(false) }
  }
  return <section className="card pad form lst" aria-label={t('List it')}>
    <div className="lst-h"><h2>{t('List it')}</h2><span className="spacer" /><button type="button" className="btn" onClick={onClose}>{t('Close')}</button></div>
    {!all.length ? <p className="muted">{t('Add an outlet and a product first; then list it here.')} <a href="/listings/new">{t('Add outlet')}</a></p> : <>
      <ol className="lst-steps">
        {multi && <li><span className="lst-n">1</span><div className="field"><span className="lbl">{t(media!.channel === 'podcast' ? 'Pick the ad slots' : 'Pick the programmes')}</span>
          <div className="lst-ticks" role="group" aria-label={t(media!.channel === 'podcast' ? 'Pick the ad slots' : 'Pick the programmes')}>{media!.sellable.map(x => { const on = ticked.includes(x.id)
            return <label key={x.id} className={`check lst-tick ${on ? 'on' : ''}`}><input type="checkbox" checked={on} onChange={() => setTicked(on ? ticked.filter(y => y !== x.id) : media!.sellable.map(y => y.id).filter(y => y === x.id || ticked.includes(y)))} />
              <span><b dir="auto">{x.name}</b><span className="small muted" dir="auto">{[x.details?.adType ?? x.format, x.details?.adLength, money(x.defaultPrice ?? x.startingPrice)].filter(Boolean).join(' · ')}</span></span></label> })}</div>
          <span className="small muted">{t('Tick one or more. The dates and the way it is sold apply to each.')}</span></div></li>}
        {!multi && !placementId && <li><span className="lst-n">1</span><div className="field"><label htmlFor="lst-p">{t('Pick the product')}</label>
          <select id="lst-p" value={ticked[0] ?? ''} onChange={e => setTicked([e.target.value])}>{all.map(x => <option key={x.id} value={x.id}>{x.label}</option>)}</select>
          <span className="small muted">{t('Not on the list?')} <a href="/listings/new">{t('Create a new one')}</a></span></div></li>}
        {placementId && pick && <li><span className="lst-n">1</span><div><span className="small muted">{t('Product')}</span><p className="lst-picked"><b dir="auto">{pick.label}</b></p></div></li>}
        <li><span className="lst-n">2</span><div className="field"><span className="lbl">{isMagazine ? t('Issue date') : t('Dates')}</span>
          <div className="lst-dates"><input type="date" aria-label={t('From')} min={today} value={from} onChange={e => setFrom(e.target.value)} />
            <div className="seg" role="radiogroup" aria-label={t('For how long')}>{LENGTHS.map(([k, l]) =>
              <button type="button" key={k} role="radio" aria-checked={len === k} className={len === k ? 'on' : ''} onClick={() => setLen(k)}>{t(l)}</button>)}</div>
            {len === 'other' && <label className="lst-weeks"><input inputMode="numeric" value={weeks} onChange={e => setWeeks(e.target.value.replace(/\D/g, ''))} aria-label={t('Number of weeks')} /> {t('weeks')}</label>}</div>
          <span className="small muted">{len === 'rolling' ? t('Always open 8 weeks ahead, topped up every day until you stop it.') : t('Only the days it runs go on sale. Bidding closes {n} days before each one.', { n: closeDays })}</span></div></li>
        <li><span className="lst-n">3</span><div className="field"><span className="lbl">{t('How it is sold')}</span>
          <div className="lst-sold" role="radiogroup" aria-label={t('How it is sold')}>{SOLD.map(([k, l, about]) =>
            <button type="button" key={k} role="radio" aria-checked={sold === k} className={sold === k ? 'on' : ''} onClick={() => setSold(k)}><b>{t(l)}</b><span className="small">{t(about)}</span></button>)}</div></div></li>
        <li><span className="lst-n">4</span><div className="field"><span className="lbl">{t('Price')}</span>
          {!picks.length && <p className="small muted">{t('Tick an ad slot first.')}</p>}
          {picks.length > 1 && <div className="lst-prices">{picks.map(x => <div key={x.id} className="lst-pline"><label htmlFor={`lst-sp-${x.id}`} dir="auto">{x.s.name}</label>
            <span className="lst-pin"><span className="small muted">{sold === 'auction' ? t('Starting price (AED)') : t('Price (AED)')}</span>
              <input id={`lst-sp-${x.id}`} inputMode="decimal" value={priceOf(x.s)} onChange={e => setPrices({ ...prices, [x.id]: e.target.value })} /></span></div>)}</div>}
          {one && s && <div className="grid2">
            <div className="field"><label htmlFor="lst-sp">{sold === 'auction' ? t('Starting price (AED)') : t('Price (AED)')}</label><input id="lst-sp" inputMode="decimal" value={priceOf(s)} onChange={e => setPrices({ ...prices, [s.id]: e.target.value })} />
              {s.defaultPrice != null && <span className="small muted">{t('Default price: {amount}', { amount: money(s.defaultPrice) })}</span>}</div>
            {sold === 'auction' && <div className="field"><label htmlFor="lst-bn">{t('Buy-now price (AED, optional)')}</label><input id="lst-bn" inputMode="decimal" value={buyNow} onChange={e => setBuyNow(e.target.value)} /></div>}
            {sold === 'auction' && <div className="field"><label htmlFor="lst-mn">{t('Minimum accepted (AED, optional)')}</label><input id="lst-mn" inputMode="decimal" value={reserve} onChange={e => setReserve(e.target.value)} />
              <span className="small muted">{t('Private: buyers never see it.')}</span></div>}
            {!!s.breaks.length && <div className="field"><label htmlFor="lst-ab">{t('Any break package (AED, optional)')}</label><input id="lst-ab" inputMode="decimal" value={anyBreak} onChange={e => setAnyBreak(e.target.value)} />
              <span className="small muted">{t('You choose which break the ad plays in.')}</span></div>}
            {!!s.breaks.length && <div className="field"><label htmlFor="lst-al">{t('All breaks package (AED, optional)')}</label><input id="lst-al" inputMode="decimal" value={allBreaks} onChange={e => setAllBreaks(e.target.value)} />
              <span className="small muted">{t('The ad plays in every break that day.')}</span></div>}
          </div>}</div></li>
      </ol>
      <div className="row-flex"><button type="button" className="btn primary" disabled={busy || !ready} onClick={save}>{busy ? t('Saving…') : t('Save listing')}</button>
        {error && <p className="error" role="alert">{error}</p>}{note && <p className="ok" role="status">{note}</p>}</div>
    </>}
  </section>
}
