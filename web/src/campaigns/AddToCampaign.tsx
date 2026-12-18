import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { useCampaigns, useCurrentCampaign } from '../calendar/CampaignDrawer'
import { tm } from '../i18n-server'
import { t } from '../i18n'

/**
 * "+ Add to campaign" (owner's final touches, 17 Dec): the buyer always picks the campaign. The button opens a short list of all
 * their campaigns with "+ New campaign" at the bottom; nothing is added until one is picked, even with one campaign or one just used.
 * The row then says "Added to [campaign]".
 */
export function AddToCampaign({ placementId, slotId, small, onAdded }: { placementId: string; slotId?: string; small?: boolean; onAdded?: (campaignId: string) => void }) {
  const [, setCurrent] = useCurrentCampaign(), { list, reload } = useCampaigns()
  const [open, setOpen] = useState(false), [added, setAdded] = useState<{ id: string; name: string } | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const box = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!open) return
    const out = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false) }
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', out); document.addEventListener('keydown', esc)
    return () => { document.removeEventListener('mousedown', out); document.removeEventListener('keydown', esc) }
  }, [open])
  async function add(cid: string) {
    setError(''); setBusy(true)
    try { await api(`/campaigns/${cid}/lines`, { method: 'POST', body: { placementId, ...(slotId ? { slotId } : {}) } }); setCurrent(cid); setOpen(false)
      setAdded({ id: cid, name: list.find(c => c.id === cid)?.name ?? '' }); reload(); onAdded?.(cid) } catch (e: any) { setError(tm(e.message)) } finally { setBusy(false) }
  }
  return <span className="atc" ref={box}>
    <button type="button" className={`btn ${small ? 'sm' : ''}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>+ {t('Add to campaign')}</button>
    {open && <span className="atc-menu" role="menu" aria-label={t('Add to campaign')}>
      {list.length ? list.map(c => <button key={c.id} type="button" role="menuitem" disabled={busy} onClick={() => add(c.id)}><span dir="auto">{c.name}</span></button>)
        : <span className="small muted atc-none">{t('No campaign yet.')}</span>}
      <a role="menuitem" className="atc-new" href="/campaigns?new=1">+ {t('New campaign')}</a>
    </span>}
    {added && <span className="small ok" role="status">{t('Added to {name}', { name: added.name })} <a href={`/campaigns/${added.id}`}>{t('Open the campaign')}</a></span>}
    {error && <span className="small error" role="alert">{error}</span>}
  </span>
}
