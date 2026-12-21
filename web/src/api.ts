import { tm } from './i18n-server'
// Thin wrapper over the API. The server decides everything; the screens only show what it returns.
/** `message` is shown to the person (in their language); `raw` is the server's English text, for code that checks what went wrong. */
export class ApiError extends Error { constructor(message: string, public status: number, public raw = message) { super(message) } }

/**
 * "Please sign in." while the page thinks someone is signed in means their session ended (it expired, they signed out in another
 * tab, or the account was removed). The app listens for that and sends them to sign in, then back to the same page, instead of
 * leaving a page that looks signed in while every request and background check fails. Sign-in requests themselves are left alone.
 */
let ended: (() => void) | null = null
export function onSessionEnded(f: (() => void) | null) { ended = f }
const check401 = (r: Response, path: string) => { if (r.status === 401 && ended && !path.startsWith('/auth/')) ended() }

export async function api<T = any>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const r = await fetch(`/api${path}`, {
    method: init?.method ?? 'GET', credentials: 'same-origin',
    headers: init?.body ? { 'content-type': 'application/json' } : undefined,
    body: init?.body ? JSON.stringify(init.body) : undefined,
  })
  const data = await r.json().catch(() => ({}))
  check401(r, path)
  if (!r.ok) throw new ApiError(tm(data.error ?? notOurs(r)), r.status, data.error ?? '')
  return data
}
/**
 * A failed reply with no message of ours did not come from Nashr's API, which always says what went wrong. It came from what sits
 * in front of it: the network's security check (it stops a background request until the page is loaded again), or the web server
 * while the API is restarting. Say which, so the person knows what to do.
 */
function notOurs(r: Response) {
  if (r.headers.get('cf-mitigated') || (r.status === 403 && /text\/html/.test(r.headers.get('content-type') ?? ''))) return 'A security check stopped this request. Reload the page and try again.'
  if (r.status >= 502 && r.status <= 504) return 'Nashr is not answering right now. Try again in a minute.'
  return 'Something went wrong.'
}

export type Slot = { brand?: string; title?: string; reach?: number | null; reachUnit?: string | null; notes?: string | null; outletId?: string; logoUrl?: string | null;
  id: string; outlet: string; channel: string; sectors: string[]; audience: string | null; placement: string; label: string; kind: 'single' | 'any' | 'package'
  saleType: 'auction' | 'quick_sale' | 'fixed'; startsAt: string; endsAt: string | null; closesAt: string; currency: string
  startingPrice: number; buyNowPrice: number | null; topBid: number | null; bids: number; available: boolean; youLead: boolean; youBid: boolean
}

/** Upload a file's bytes; the server records who owns it and returns its id. */
export async function upload(file: File): Promise<{ id: string; name: string; size: number }> {
  const r = await fetch('/api/files', { method: 'POST', credentials: 'same-origin', body: file,
    headers: { 'content-type': file.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name) } })
  const data = await r.json().catch(() => ({}))
  check401(r, '/files')
  if (!r.ok) throw new ApiError(tm(data.error ?? 'Upload failed.'), r.status, data.error ?? '')
  return data
}

export type Rating = { id?: string; score: number; comment: string | null; hidden?: boolean; at: string }
export type RatingSummary = { average: number | null; count: number }
export type Price = { level: 'typical' | 'rate' | 'estimate'; label: string; from: number; to: number; currency: string } | null
export type Outlet = { id: string; slug?: string; name: string; nameAr: string | null; channel: string; sectors: string[]; logoUrl: string | null; coverUrl?: string | null; rating?: RatingSummary
  tier: string | null; audience: string | null; market: string; comingSoon: boolean; onNashr: boolean; price: Price }
/** The brief a campaign sends with every bid tagged to it (what the publisher sees before deciding). */
export type CampaignBrief = { advertiser: string; industry: string; message: string; language: 'english' | 'arabic' | 'bilingual' | 'other'; languageOther?: string
  draftFileKey?: string; creativeToFollow?: boolean; disclaimer?: string; landingUrl?: string }
/** The campaign is the plan (owner's buyer-side fixes). Amounts in fils, excl. VAT; the budget is the buyer's only. */
export type Campaign = { id: string; name: string; budget: number | null; startDate: string | null; endDate: string | null; objective: string | null
  brief: CampaignBrief | null; status: 'active' | 'completed'; lines: number; estimated: number; committed: number; pending: number; remaining: number | null
  clientId?: string | null; client?: string | null; clientLogoUrl?: string | null
  counts?: { added: number; bids: number; pay: number; paid: number; ran: number }; next?: { kind: 'pay' | 'closes' | 'proof'; outlet: string; due: string | null } | null }
/** A client an agency books for. Budget and amounts in fils, excl. VAT; remaining counts requests still waiting on publishers. */
export type Client = { id: string; name: string; industry: string | null; trn: string | null; address: string | null; billingEmail: string | null; logoUrl: string | null
  status: 'active' | 'archived'; committed: number; pending: number; paid: number; bookings: number }
