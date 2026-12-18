import { useState } from 'react'
import { Modal } from '../Modal'
import { t } from '../i18n'
import { tm } from '../i18n-server'

/**
 * Delete with a box that asks first (owner's final touches, 17 Dec): Delete or Cancel. When the server says it cannot be deleted yet
 * (bids or bookings in progress), the box says why and stays open with Close.
 */
export function ConfirmDelete({ question, onDelete, onClose }: { question: string; onDelete: () => Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  async function go() {
    setBusy(true); setError('')
    try { await onDelete(); onClose() } catch (e: any) { setError(tm(e.message)) } finally { setBusy(false) }
  }
  return <Modal onClose={onClose} labelledBy="cd-q"><section className="cd-box card pad" role="alertdialog" aria-labelledby="cd-q">
    <p id="cd-q" className="cd-q" dir="auto">{question}</p>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="cd-acts"><button type="button" className="btn" onClick={onClose} autoFocus>{error ? t('Close') : t('Cancel')}</button>
      {!error && <button type="button" className="btn danger" disabled={busy} onClick={go}>{busy ? t('Deleting…') : t('Delete')}</button>}</div>
  </section></Modal>
}
