import type { ReactNode } from 'react'
import { OutletMark } from './LogoPicker'
import { tmTitle } from './i18n-server'

/**
 * Where products of several outlets sit together (owner's final touches, 17 Dec): the outlet on its own line, with its picture where
 * there is room, and the product's name under it, "Full Episode - Sponsorship / Partnership".
 */
/** The product's line under its outlet: the outlet is already said above, so "Skyline FM - Drive Home" reads "Drive Home". Null when it is the outlet itself. */
export function productLine(outlet: string | null | undefined, product: string | null | undefined) {
  if (!product || !outlet || product === outlet) return product && !outlet ? product : null
  return product.startsWith(`${outlet} - `) ? product.slice(outlet.length + 3) : product
}

export function OutletProduct({ outlet, product, logoUrl, size = 28, extra, className = '' }: { outlet: string; product?: string | null; logoUrl?: string | null; size?: number; extra?: ReactNode; className?: string }) {
  const name = productLine(outlet, product)
  return <span className={`op ${className}`}>
    {logoUrl !== undefined && <OutletMark name={outlet} url={logoUrl} size={size} />}
    <span className="op-t">{name ? <><span className="op-o" dir="auto">{outlet}</span><b className="op-p" dir="auto">{tmTitle(name)}</b></> : <b className="op-p" dir="auto">{outlet}</b>}{extra}</span>
  </span>
}
