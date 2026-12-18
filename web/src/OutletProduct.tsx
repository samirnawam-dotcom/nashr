import type { ReactNode } from 'react'
import { OutletMark } from './LogoPicker'
import { tmTitle } from './i18n-server'

/**
 * Where products of several outlets sit together (owner's final touches, 17 Dec): the outlet on its own line, with its picture where
 * there is room, and the product's name under it, "Full Episode - Sponsorship / Partnership".
 */
export function OutletProduct({ outlet, product, logoUrl, size = 28, extra, className = '' }: { outlet: string; product?: string | null; logoUrl?: string | null; size?: number; extra?: ReactNode; className?: string }) {
  const name = product && product !== outlet ? product : null
  return <span className={`op ${className}`}>
    {logoUrl !== undefined && <OutletMark name={outlet} url={logoUrl} size={size} />}
    <span className="op-t">{name ? <><span className="op-o" dir="auto">{outlet}</span><b className="op-p" dir="auto">{tmTitle(name)}</b></> : <b className="op-p" dir="auto">{outlet}</b>}{extra}</span>
  </span>
}
