/**
 * Wide tables scroll sideways on a phone (.table-wrap). A keyboard user can only scroll an area that can take focus, so
 * while a wrapper actually scrolls it becomes a named, focusable region; when it fits again it goes back to normal.
 * (Accessibility check, 18 Dec: "Scrollable region must have keyboard access".)
 */
import { t } from './i18n'

const SEL = '.table-wrap'

function update(el: HTMLElement) {
  const scrolls = el.scrollWidth > el.clientWidth + 1
  if (scrolls && !el.hasAttribute('tabindex')) {
    el.tabIndex = 0; el.setAttribute('role', 'region'); el.dataset.scrollRegion = '1'
    if (!el.hasAttribute('aria-label')) {
      const cap = el.querySelector('caption')?.textContent?.trim()
      const head = el.closest('section, .card, main')?.querySelector('h1, h2, h3')?.textContent?.trim()
      el.setAttribute('aria-label', cap || head || t('Table'))
    }
  } else if (!scrolls && el.dataset.scrollRegion) {
    el.removeAttribute('tabindex'); el.removeAttribute('role'); el.removeAttribute('aria-label'); delete el.dataset.scrollRegion
  }
}

export function installScrollRegions() {
  if (typeof ResizeObserver === 'undefined') return
  const sizes = new ResizeObserver(entries => { for (const e of entries) update(e.target as HTMLElement) })
  const seen = new WeakSet<Element>()
  const scan = () => document.querySelectorAll<HTMLElement>(SEL).forEach(el => { if (!seen.has(el)) { seen.add(el); sizes.observe(el) } update(el) })
  let queued = false
  new MutationObserver(() => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; scan() }) } })
    .observe(document.body, { childList: true, subtree: true })
  scan()
}
