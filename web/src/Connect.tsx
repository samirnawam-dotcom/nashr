import { useEffect, useState } from 'react'
import { api } from './api'
import { t } from './i18n'
import { Logo } from './Logo'

type Req = { error?: string; app: { name: string; returnTo: string }; scope: string; you: { name: string; email: string; company: string; role: string } }

/** What each role's AI connection can see and do: the same as the person in Nashr, never money. */
const SEES: Record<string, string> = {
  buyer: 'Search media on sale, your bids, bookings, campaigns, results, messages and documents.',
  seller: 'Your requests, bookings sold, products, dates, earnings, insights, messages and documents.',
  admin: 'Nashr\'s overview, alerts, access requests, every booking, disputes, accounts, users, support, funds and emails.',
}
const DOES: Record<string, string> = {
  buyer: 'Send booking messages, add products to your campaign plans and contact support.',
  seller: 'Accept or decline requests, review creative, take dates off sale, send messages and contact support.',
  admin: 'Approve or answer access requests and reply to support requests.',
}
const roleKey = (r: string) => r === 'founder' ? 'admin' : r

/**
 * An AI app (Claude, ChatGPT, ...) asks to connect to the person's Nashr account (OAuth consent for Nashr's MCP connector).
 * The person sees who is asking, as whom, what it may see and do, and that money always stays with them.
 */
export function ConnectPage() {
  const q = new URLSearchParams(location.search)
  const [r, setR] = useState<Req | null>(null), [error, setError] = useState(''), [act, setAct] = useState(true), [busy, setBusy] = useState(false)
  useEffect(() => {
    const p = new URLSearchParams({ client_id: q.get('client_id') ?? '', redirect_uri: q.get('redirect_uri') ?? '', scope: q.get('scope') ?? '' })
    api<Req>(`/oauth/request?${p}`).then(x => { if (x.error) setError(x.error); else { setR(x); setAct(x.scope.includes('act')) } }, e => setError(e.message))
  }, [])
  async function decide(approve: boolean) {
    setBusy(true); setError('')
    try {
      const body: Record<string, unknown> = { client_id: q.get('client_id'), redirect_uri: q.get('redirect_uri'), approve, scope: act ? 'read act' : 'read' }
      for (const k of ['code_challenge', 'state', 'resource']) if (q.get(k)) body[k] = q.get(k)
      const x = await api<{ redirect?: string; error?: string }>('/oauth/decide', { method: 'POST', body })
      if (x.error) { setError(x.error); setBusy(false); return }
      location.assign(x.redirect!)
    } catch (e: any) { setError(e.message); setBusy(false) }
  }
  const role = r ? roleKey(r.you.role) : 'buyer'
  return <main className="connect">
    <div className="connect-card card pad">
      <Logo href="/" height={24} />
      {error && !r && <><h1>{t('This connection cannot go ahead')}</h1><p className="error" role="alert">{error}</p>
        <a className="btn" href="/">{t('Back to Nashr')}</a></>}
      {!r && !error && <p className="muted">{t('Loading…')}</p>}
      {r && <>
        <h1>{t('{app} wants to use your Nashr account', { app: r.app.name })}</h1>
        <p className="muted">{t('Signed in as {name}, {company}.', { name: r.you.name, company: r.you.company })} <bdi dir="ltr">{r.you.email}</bdi></p>
        <ul className="connect-list">
          <li className="yes"><b>{t('See what you can see')}</b><span>{t(SEES[role])}</span></li>
          <li className={act ? 'yes' : 'off'}>
            <label className="switch"><input type="checkbox" role="switch" checked={act} onChange={e => setAct(e.target.checked)} />
              <span className="switch-track" aria-hidden><span /></span>
              <span><b>{t('Make everyday changes for you')}</b><span className="small muted" style={{ display: 'block' }}>{t(DOES[role])}</span></span></label></li>
          <li className="no"><b>{t('Never move money')}</b><span>{t('Bids, purchases, offers, payments, refunds and payouts always need you, in Nashr. The app can only give you the link.')}</span></li>
        </ul>
        <p className="small muted">{t('It works with your access only: your role and your team rights. Disconnect it at any time under Account, AI apps.')}</p>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row-flex">
          <button className="btn primary" disabled={busy} onClick={() => decide(true)}>{t('Allow')}</button>
          <button className="btn" disabled={busy} onClick={() => decide(false)}>{t('Cancel')}</button>
        </div>
        <p className="small muted">{t('You will go back to {where}.', { where: r.app.returnTo })}</p>
      </>}
    </div>
  </main>
}

type AiApp = { id: string; name: string; canAct: boolean; connectedAt: string; lastUsedAt: string | null }

/** Account page: the AI apps connected to this account, the address to connect a new one, and disconnecting. */
export function AiApps() {
  const [apps, setApps] = useState<AiApp[] | null>(null), [error, setError] = useState(''), [copied, setCopied] = useState(false)
  const load = () => api<AiApp[]>('/me/ai-apps').then(setApps, e => setError(e.message))
  useEffect(() => { load() }, [])
  const url = `${location.origin}/mcp`
  const day = (s: string) => new Date(s).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
  async function off(id: string) {
    try { await api(`/me/ai-apps/${id}/disconnect`, { method: 'POST' }); load() } catch (e: any) { setError(e.message) }
  }
  return <section className="card pad section form" id="ai-apps"><h2>{t('AI apps')}</h2>
    <p className="muted">{t('Use Nashr from Claude, ChatGPT or another AI app that supports MCP connectors. It works with your access only, and never moves money.')}</p>
    <div className="field"><label htmlFor="mcp-url">{t('Connector address')}</label>
      <div className="row-flex"><input id="mcp-url" className="mono" dir="ltr" readOnly value={url} onFocus={e => e.target.select()} />
        <button type="button" className="btn" onClick={() => { navigator.clipboard?.writeText(url).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500) }, () => {}) }}>{copied ? t('Copied') : t('Copy')}</button></div>
      <span className="small muted">{t('In the AI app, add a custom connector with this address, then sign in to Nashr and choose Allow.')}</span></div>
    {error && <p className="error" role="alert">{error}</p>}
    {apps && !apps.length && <p className="small muted">{t('No AI apps are connected.')}</p>}
    {apps && apps.length > 0 && <ul className="ai-apps">{apps.map(a => <li key={a.id}>
      <span><b>{a.name}</b><span className="small muted" style={{ display: 'block' }}>
        {a.canAct ? t('Can look and make everyday changes') : t('Can look only')} · {t('Connected {date}', { date: day(a.connectedAt) })}{a.lastUsedAt ? ` · ${t('Last used {date}', { date: day(a.lastUsedAt) })}` : ''}</span></span>
      <button type="button" className="btn" onClick={() => off(a.id)}>{t('Disconnect')}</button></li>)}</ul>}
  </section>
}
