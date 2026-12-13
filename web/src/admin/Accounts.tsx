import { navigate } from '../nav'
import { tm } from '../i18n-server'
import { useState } from 'react'
import { api } from '../api'
import { DealStatus, Loading, csv, date, money, useAct, useLoad } from './common'
import { PhotoBand } from '../PhotoBand'
import { ltr, sep, t } from '../i18n'
import { OutletMark } from '../LogoPicker'

type C = { id: string; name: string; type: string; trn: string | null; vatRegistered: boolean; payoutsEnabled: boolean; invoiceMode: string; createdAt: string
  users: number; suspended: number; accountSuspended?: boolean; gmv: number; commissionBp: number | null }

export function AccountsPage() {
  const [type, setType] = useState(''), [q, setQ] = useState(() => new URLSearchParams(location.search).get('q') ?? '')
  const { data, error } = useLoad<C[]>(`/admin/companies${type ? `?type=${type}` : ''}`, [type])
  if (!data) return <Loading error={error} />
  const shown = data.filter(c => !q || c.name.toLowerCase().includes(q.toLowerCase()))
  return (
    <main>
      <PhotoBand img="/brand/dash-seller.jpg" title={t("Accounts")} sub={t("Every buyer and publisher company on Nashr, with their people, outlets and bookings.")} />
      <div className="toolbar"><input className="search" type="search" aria-label={t("Search")} placeholder={t("Search companies")} value={q} onChange={e => setQ(e.target.value)} />
        <div className="seg" role="group" aria-label={t("Type")}>{[['', t("All")], ['buyer', t("Buyers")], ['publisher', t("Publishers")]].map(([v, l]) =>
          <button key={v} className={type === v ? 'on' : ''} onClick={() => setType(v)}>{t(l)}</button>)}</div><div className="spacer" />
        <button className="btn" disabled={!shown.length} onClick={() => csv('nashr-accounts.csv', shown.map(c => ({ company: c.name, type: c.type, users: c.users, suspended: c.suspended,
          payoutsVerified: c.type === 'publisher' ? c.payoutsEnabled : '', vatRegistered: c.vatRegistered, trn: c.trn ?? '', commissionPct: c.commissionBp != null ? c.commissionBp / 100 : '',
          bookedAed: (Number(c.gmv) / 100).toFixed(2), joined: c.createdAt })))}>{t('Download CSV')}</button></div>
      <div className="table-wrap card"><table className="table"><thead><tr><th>{t("Company")}</th><th>{t("Type")}</th><th>{t("Users")}</th><th>{t("Payouts")}</th><th>{t("VAT")}</th><th className="r">{t("Commission")}</th><th className="r">{t("Booked value")}</th><th>{t("Joined")}</th></tr></thead>
        <tbody>{shown.map(c => <tr key={c.id} onClick={() => (navigate(`/accounts/${c.id}`))}>
          <td><b>{c.name}</b>{c.accountSuspended && <span className="outbid small"> · {t('Account suspended')}</span>}</td><td>{c.type === 'buyer' ? t('Buyer') : t("Publisher")}</td><td>{c.users}{c.suspended ? <span className="outbid small"> · {t('{n} suspended', { n: c.suspended })}</span> : ''}</td>
          <td className="small">{c.type === 'publisher' ? (c.payoutsEnabled ? <span className="lead">{t("Verified")}</span> : <span className="soon">{t("Not verified")}</span>) : '—'}</td>
          <td className="small">{c.type === 'publisher' ? (c.vatRegistered ? `${t('Registered')} · ${c.trn ?? t('no TRN')}` : t('Not registered')) : '—'}</td>
          <td className="r num small">{c.type === 'publisher' ? (c.commissionBp != null ? t('{pct} (own)', { pct: ltr(`${c.commissionBp / 100}%`) }) : t('Default')) : ''}</td>
          <td className="r num">{money(c.gmv)}</td><td className="small num">{date(c.createdAt)}</td></tr>)}</tbody></table></div>
    </main>
  )
}

type Detail = Omit<C, 'users' | 'suspended' | 'accountSuspended' | 'gmv' | 'commissionBp'> & { suspendedAt: string | null; suspendedReason: string | null; runningBookings: number } & { providerAccount: string | null; rateCard: { fileId: string; name: string } | null; balance: { payable: number; owed: number } | null
  users: { id: string; name: string; email: string; phone: string | null; role: string; status: string; twoFactor: boolean; createdAt: string; resetRequested?: boolean }[]
  outlets: { id: string; name: string; channel: string; sectors: string[]; logoUrl: string | null }[]
  deals: { id: string; ref: string; status: string; amount: number; createdAt: string; label: string; outlet: string }[]
  commissionHistory: { bp: number; from: string; by: string }[]; typeChangeBlocked: string | null; paymentsTestMode: boolean }

export function AccountPage({ id, isFounder }: { id: string; isFounder: boolean }) {
  const { data: c, error, load } = useLoad<Detail>(`/admin/companies/${id}`)
  const { act, busy, msg } = useAct(load)
  const [rate, setRate] = useState(''), [reset, setReset] = useState<Record<string, string>>({})
  const [stateWhy, setStateWhy] = useState('') // suspending or reactivating the account needs a reason too
  const [typeWhy, setTypeWhy] = useState('') // changing buyer <-> publisher needs a reason, kept in the audit log
  // Sign in as one user to help them: a reason first; the session then is that user for an hour.
  const [asUser, setAsUser] = useState<string | null>(null), [why, setWhy] = useState(''), [asError, setAsError] = useState('')
  async function signInAs(u: { id: string; role: string }) {
    setAsError('')
    try { await api(`/admin/users/${u.id}/sign-in-as`, { method: 'POST', body: { reason: why.trim() } }); location.href = u.role === 'seller' ? '/home' : '/dashboard' }
    catch (e: any) { setAsError(e.message) }
  }
  if (!c) return <Loading error={error} />
  async function viewAs() { await api(`/admin/view-as/${c!.id}`, { method: 'POST' }); location.href = c!.type === 'publisher' ? '/home' : '/calendar' }
  return (
    <main className="narrow wide">
      <p className="small"><a href="/accounts">{t("Accounts")}</a> › {c.name}</p>
      <div className="profile-h"><div><h1>{c.name}</h1><p className="muted">{c.type === 'buyer' ? t('Buyer') : t("Publisher")} · {t('joined {date}', { date: date(c.createdAt) })}</p></div><div className="spacer" />
        <button className="btn" onClick={viewAs}>{t("View as this account (read only)")}</button></div>
      {msg}
      {c.suspendedAt && <p className="warn" role="status"><b>{t('Account suspended on {date}.', { date: date(c.suspendedAt) })}</b> {c.suspendedReason}
        {' '}{t('Its people cannot sign in and it is not in the directory. Its records below stay as they were.')}</p>}
      {(c.type === 'buyer' || c.type === 'publisher') && <section className="card pad section form">
        <h2>{t('Account status')}</h2>
        <p className="muted">{c.suspendedAt
          ? t('Reactivate to let its people sign in again and to put the same products and slots back in the directory. Bids withdrawn at suspension stay withdrawn.')
          : t('Suspending signs out everyone in this account and stops them signing in. Its products and slots leave the directory, and its open bids (and bids on its slots) are withdrawn. Bookings, documents and history stay, visible to Nashr\'s team.')}</p>
        {!c.suspendedAt && c.runningBookings > 0 && <p className="warn">{t('It has bookings still in progress ({n}). They stay open: finish, release or refund them from Bookings.', { n: c.runningBookings })}</p>}
        <div className="field"><label htmlFor="state-why">{t('Reason')}</label><input id="state-why" dir="auto" maxLength={500} value={stateWhy} onChange={e => setStateWhy(e.target.value)} /></div>
        <button className={c.suspendedAt ? 'btn primary' : 'btn danger'} style={{ justifySelf: 'start' }} disabled={busy || stateWhy.trim().length < 3}
          onClick={() => act('POST', `/admin/companies/${c.id}/${c.suspendedAt ? 'reactivate' : 'suspend'}`, { reason: stateWhy.trim() },
            c.suspendedAt ? t('Account reactivated.') : t('Account suspended.')).then(() => setStateWhy(''))}>
          {c.suspendedAt ? t('Reactivate account') : t('Suspend account')}</button>
      </section>}
      {(c.type === 'buyer' || c.type === 'publisher') && <section className="card pad section form">
        <h2>{t('Account type')}</h2>
        <p className="muted">{c.type === 'buyer'
          ? t('Switch this account to a publisher (media). Its past bookings stay on record. Its people sign in again to see the publisher side.')
          : t('Switch this account to a buyer. Its products leave the directory and its slots on sale come off sale; switching back brings them back. Past bookings stay on record. Its people sign in again to see the buyer side.')}</p>
        {c.typeChangeBlocked && <p className="warn">{tm(c.typeChangeBlocked)}</p>}
        <div className="field"><label htmlFor="type-why">{t('Reason')}</label><input id="type-why" dir="auto" maxLength={500} value={typeWhy} onChange={e => setTypeWhy(e.target.value)} placeholder={t('For example: approved as a buyer by mistake')} /></div>
        <button className="btn" style={{ justifySelf: 'start' }} disabled={busy || !!c.typeChangeBlocked || typeWhy.trim().length < 3}
          onClick={() => act('POST', `/admin/companies/${c.id}/type`, { type: c.type === 'buyer' ? 'publisher' : 'buyer', reason: typeWhy.trim() }, c.type === 'buyer' ? t('Changed to a publisher account.') : t('Changed to a buyer account.')).then(() => setTypeWhy(''))}>
          {c.type === 'buyer' ? t('Change to a publisher account') : t('Change to a buyer account')}</button>
      </section>}
      {c.type === 'publisher' && <section className="card pad section">
        <h2>{t("Publisher")}</h2>
        <dl className="kv">
          <dt>{t("Payout account")}</dt><dd>{c.payoutsEnabled ? <span className="lead">{t("Verified")}</span> : <span className="soon">{t("Not verified")}</span>}{c.providerAccount && <span className="mono muted"> · {c.providerAccount}</span>}
            {!c.payoutsEnabled && c.paymentsTestMode && <> <button className="btn sm" disabled={busy} onClick={() => act('POST', `/admin/companies/${c.id}/test-payouts`, {}, t('Payouts switched on (test mode). They can list and sell now.'))}>{t('Switch payouts on (test mode)')}</button></>}</dd>
          <dt>{t("VAT")}</dt><dd>{c.vatRegistered ? `${t('Registered')} · ${t('TRN {trn}', { trn: c.trn ?? t('missing') })}` : t('Not registered')}</dd>
          <dt>{t("Tax invoices")}</dt><dd>{c.invoiceMode === 'generate' ? t('Nashr issues them on their behalf') : t('They upload their own')}</dd>
          <dt>{t("Released, not yet paid out")}</dt><dd className="num">{money(c.balance!.payable)}</dd>
          <dt>{t('Rate card')}</dt><dd>{c.rateCard ? <a href={`/api/files/${c.rateCard.fileId}`}><bdi>{c.rateCard.name}</bdi></a> : <span className="muted">{t('Not shared yet')}</span>}</dd>
          <dt>{t("Owed to Nashr")}</dt><dd className="num">{money(c.balance!.owed)}</dd>
          <dt>{t("Commission")}</dt><dd>{c.commissionHistory.length ? t('{pct} (own rate)', { pct: ltr(`${c.commissionHistory[0].bp / 100}%`) }) : t('Default rate')}
            {c.commissionHistory.length > 1 && <div className="small muted">{c.commissionHistory.slice(1).map(h => t('{pct} from {date}', { pct: ltr(`${h.bp / 100}%`), date: date(h.from) })).join(' · ')}</div>}</dd>
        </dl>
        {isFounder && <div className="row-flex" style={{ marginTop: 12 }}>
          <input className="search" style={{ minWidth: 0, width: 140 }} aria-label={t("Commission %")} inputMode="decimal" placeholder={t("e.g. 10")} value={rate} onChange={e => setRate(e.target.value)} />
          <button className="btn" disabled={busy || !(Number(rate) > 0 && Number(rate) < 50)} onClick={() => act('PUT', `/admin/settings/commission:${c.id}`, { value: Math.round(Number(rate) * 100) }, t("Commission saved. It applies to deals accepted from now on."))}>{t("Set founding commission")}</button>
          <span className="small muted">{t("Founder only. Deals already accepted keep their rate.")}</span></div>}
      </section>}
      <section className="card pad section" id="users"><h2>{t("Users")}</h2>
        <div className="table-wrap"><table className="table"><tbody>{c.users.map(u => <tr key={u.id}>
          <td><b><a href={`/users/${u.id}`}>{u.name}</a></b><div className="small muted"><bdi>{u.email}</bdi>{u.phone ? <> · <bdi>{u.phone}</bdi></> : ''}</div></td><td className="small">{t(u.role)}{u.twoFactor && <div className="muted">{t('Two-step on')}</div>}</td>
          <td className={`small ${u.status === 'suspended' ? 'outbid' : ''}`}>{t(u.status)}{u.resetRequested && <div className="soon">{t('Asked for a password reset')}</div>}
            {reset[u.id] && <div className="small">{t('Reset link (valid 24 hours, send it to {email}):', { email: u.email })}<input className="search mono" style={{ width: '100%' }} readOnly value={location.origin + reset[u.id]} onFocus={e => e.target.select()} /></div>}</td>
          <td className="r">{u.status === 'active' && <button className="btn" disabled={busy} onClick={() => confirm(t('Suspend {name}? They are signed out at once.', { name: u.name })) && act('POST', `/admin/users/${u.id}/status`, { status: 'suspended' }, t('{name} suspended.', { name: u.name }))}>{t("Suspend")}</button>}
            {u.status === 'suspended' && <button className="btn" disabled={busy} onClick={() => act('POST', `/admin/users/${u.id}/status`, { status: 'active' }, t('{name} restored.', { name: u.name }))}>{t("Restore")}</button>}
            {u.status === 'active' && ['buyer', 'seller'].includes(u.role) && <button className={`btn ${u.resetRequested ? 'primary' : ''}`} disabled={busy} onClick={() => act('POST', `/admin/users/${u.id}/reset-link`, {},
              x => { setReset({ ...reset, [u.id]: x.link }); return t('Reset link ready for {name}. Older links no longer work.', { name: u.name }) })}>{t('Password reset link')}</button>}
            {u.twoFactor && ['buyer', 'seller'].includes(u.role) && <button className="btn" disabled={busy} onClick={() => {
              const why = prompt(t('Why is two-step sign-in being turned off for {name}? (lost phone, identity checked…) Their company sees this.', { name: u.name }))
              if (why) act('POST', `/admin/users/${u.id}/two-step-reset`, { reason: why }, t('Two-step sign-in is off for {name}. They have been signed out.', { name: u.name })) }}>{t('Turn off two-step')}</button>}
            {u.status === 'active' && ['buyer', 'seller'].includes(u.role) && <button className="btn" aria-expanded={asUser === u.id} onClick={() => { setAsUser(asUser === u.id ? null : u.id); setWhy(''); setAsError('') }}>{t('Sign in as {name}', { name: u.name.split(' ')[0] })}</button>}
            {asUser === u.id && <div className="sign-in-as">
              <label htmlFor={`why-${u.id}`} className="small">{t('Why are you signing in as {name}? They see this on their bell.', { name: u.name })}</label>
              <textarea id={`why-${u.id}`} rows={2} maxLength={500} value={why} onChange={e => setWhy(e.target.value)} />
              <p className="small muted">{t('For one hour you act as this person. Every change is logged under your name. Their password, email choices, card payments and bank details stay theirs.')}</p>
              {asError && <p className="error">{asError}</p>}
              <button className="btn primary" disabled={why.trim().length < 5} onClick={() => signInAs(u)}>{t('Sign in as {name}', { name: u.name.split(' ')[0] })}</button></div>}</td></tr>)}</tbody></table></div></section>
      {c.type !== 'nashr' && <AddColleague companyId={c.id} onDone={load} />}
      {c.outlets.length > 0 && <section className="card pad section"><h2>{t("Outlets")}</h2>
        <ul className="timeline">{c.outlets.map(o => <li key={o.id}><span className="small muted">{t(o.channel)}</span><span className="row-flex"><OutletMark name={o.name} url={o.logoUrl} size={28} /><b>{o.name}</b> · <span className="small muted">{o.sectors.map(s => t(s)).join(sep)}</span></span></li>)}</ul></section>}
      <section className="card pad section"><h2>{t("Recent deals")}</h2>
        {!c.deals.length ? <p className="muted">{t("None yet.")}</p> : <div className="table-wrap"><table className="table"><tbody>{c.deals.map(d => <tr key={d.id} onClick={() => (navigate(`/deals/${d.id}`))}>
          <td className="num">{d.ref}</td><td><b>{d.outlet}</b> · {tm(d.label)}</td><td className="r num">{money(d.amount)}</td><td><DealStatus s={d.status} /></td></tr>)}</tbody></table></div>}</section>
    </main>
  )
}

/** Add a colleague to this company: Nashr creates the account and hands over an invite link (they set a password and accept the terms). */
function AddColleague({ companyId, onDone }: { companyId: string; onDone: () => void }) {
  const [f, setF] = useState({ name: '', email: '' }), [link, setLink] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  async function add(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setError(''); setLink('')
    try { const r = await api<{ inviteLink: string }>(`/admin/companies/${companyId}/users`, { method: 'POST', body: { name: f.name.trim(), email: f.email.trim() } }); setLink(r.inviteLink); setF({ name: '', email: '' }); onDone() }
    catch (err: any) { setError(err.message) } finally { setBusy(false) }
  }
  return <form className="card pad section form" onSubmit={add}><h2>{t('Add a colleague')}</h2>
    <div className="grid2"><div className="field"><label htmlFor="ac-n">{t('Name')}</label><input id="ac-n" value={f.name} onChange={e => setF({ ...f, name: e.target.value })} required /></div>
      <div className="field"><label htmlFor="ac-e">{t('Work email')}</label><input id="ac-e" type="email" value={f.email} onChange={e => setF({ ...f, email: e.target.value })} required /></div></div>
    <button className="btn primary" style={{ justifySelf: 'start' }} disabled={busy}>{t('Create and get the invite link')}</button>
    {error && <p className="error" role="alert">{error}</p>}
    {link && <p className="ok">{t('Invite link (send it to them; it works once):')} <input className="search mono" style={{ width: '100%' }} readOnly value={location.origin + link} onFocus={e => e.target.select()} /></p>}
  </form>
}

