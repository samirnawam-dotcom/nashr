/**
 * Text with its web links clickable (owner's request, 18 Dec): a link someone sends in a message
 * opens in a new tab. Only http(s) and www. links; the rest stays plain text (no HTML is ever injected).
 */
const URL_RE = /\b((?:https?:\/\/|www\.)[^\s<>"']+)/gi
import type { ReactNode } from 'react'
const TRAIL = /[.,;:!?)\]}'"»”’]+$/

export function Linkify({ text }: { text: string }) {
  const out: ReactNode[] = []
  let last = 0
  for (const m of text.matchAll(URL_RE)) {
    let url = m[1]
    const trail = url.match(TRAIL)?.[0] ?? ''
    if (trail) url = url.slice(0, -trail.length)
    if (!url) continue
    const at = m.index!
    if (at > last) out.push(text.slice(last, at))
    const href = /^https?:\/\//i.test(url) ? url : `https://${url}`
    out.push(<a key={at} href={href} target="_blank" rel="noopener noreferrer nofollow" className="msg-link" dir="ltr">{url}</a>)
    last = at + url.length
  }
  if (last < text.length) out.push(text.slice(last))
  return <>{out}</>
}
