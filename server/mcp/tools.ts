import { site } from '../core/mail.js'

/*
 * The tools an AI app sees, by the person's role. Each one is a call to Nashr's own API, made as that person, so the API's
 * permission checks decide (role, team rights, terms, "not yours looks like not found"). 'read' tools only look;
 * 'act' tools make everyday changes. Nothing here moves money: bids, purchases, offers, payments, proof approvals,
 * refunds and payouts come back as a link to the page in Nashr where the person confirms with one click.
 */
export type Who = 'buyer' | 'seller' | 'staff'
type Call = { method: 'GET' | 'POST' | 'PUT'; path: string; query?: Record<string, unknown>; body?: unknown }
export type Tool = {
  name: string; title: string; description: string; who: Who[]; scope: 'read' | 'act'
  input: Record<string, any>; required?: string[]
  call?: (a: any) => Call                         // an API call made as the person
  link?: (a: any) => { path: string; note: string; check?: Call } // money: a page in Nashr to confirm, with an optional look first
}

const id = (what: string) => ({ type: 'string', description: `The ${what} id (from a list or search result).` })
const str = (description: string, extra: object = {}) => ({ type: 'string', description, ...extra })
const num = (description: string, extra: object = {}) => ({ type: 'number', description, ...extra })
const aed = (v: unknown) => v == null || v === '' ? undefined : Math.round(Number(v) * 100) // tools take AED; the API counts fils
const list = (v: unknown) => Array.isArray(v) ? v.join(',') : v
const CHANNELS = ['digital', 'newspaper', 'magazine', 'newsletter', 'radio', 'tv', 'podcast', 'social', 'other']
const ALL: Who[] = ['buyer', 'seller', 'staff']
const MONEY_NOTE = 'Nashr does not let AI apps move money. Give the person this link; they confirm in Nashr with one click.'

export const TOOLS: Tool[] = [
  // ---- everyone ----------------------------------------------------------------------------------------------------
  { name: 'get_my_account', title: 'My account', who: ALL, scope: 'read',
    description: 'Who is connected: name, company, role (buyer, publisher or Nashr staff) and what this connection may do. Call this first.',
    input: {}, call: () => ({ method: 'GET', path: '/api/me' }) },
  { name: 'search_nashr', title: 'Quick search', who: ALL, scope: 'read',
    description: 'Find outlets, products, bookings, campaigns or companies by name or reference (for example "Skyline", "NSH-2026-000357"). Arabic works too.',
    input: { query: str('What to look for, 2 to 80 characters.') }, required: ['query'],
    call: a => ({ method: 'GET', path: '/api/athena/find', query: { q: a.query } }) },
  { name: 'list_notifications', title: 'Notifications', who: ALL, scope: 'read',
    description: 'The person\'s latest notifications (new requests, bids won or lost, payments, proofs, messages), newest first.',
    input: {}, call: () => ({ method: 'GET', path: '/api/notifications' }) },
  { name: 'mark_notifications_read', title: 'Mark notifications read', who: ALL, scope: 'act',
    description: 'Mark all of the company\'s notifications as read.', input: {}, call: () => ({ method: 'POST', path: '/api/notifications/read' }) },

  // ---- buyers and publishers ---------------------------------------------------------------------------------------
  { name: 'list_conversations', title: 'Conversations', who: ['buyer', 'seller'], scope: 'read',
    description: 'Booking conversations with the other side, with unread counts.', input: {}, call: () => ({ method: 'GET', path: '/api/messages' }) },
  { name: 'read_booking_messages', title: 'Read a booking\'s messages', who: ['buyer', 'seller'], scope: 'read',
    description: 'The messages on one booking, oldest first.', input: { bookingId: id('booking') }, required: ['bookingId'],
    call: a => ({ method: 'GET', path: `/api/deals/${a.bookingId}/messages` }) },
  { name: 'send_booking_message', title: 'Send a booking message', who: ['buyer', 'seller'], scope: 'act',
    description: 'Send a message to the other side of a booking. Nashr checks it for contact details (all contact goes through Nashr). Show the person the text before sending.',
    input: { bookingId: id('booking'), message: str('The message, up to 2000 characters.', { maxLength: 2000 }) }, required: ['bookingId', 'message'],
    call: a => ({ method: 'POST', path: `/api/deals/${a.bookingId}/messages`, body: { body: a.message } }) },
  { name: 'list_documents', title: 'Documents', who: ['buyer', 'seller'], scope: 'read',
    description: 'Order confirmations, receipts, invoices and statements.', input: {}, call: () => ({ method: 'GET', path: '/api/documents' }) },
  { name: 'contact_nashr_support', title: 'Contact Nashr support', who: ['buyer', 'seller'], scope: 'act',
    description: 'Open a request with Nashr\'s team. Use the person\'s own words; at least 10 characters.',
    input: { topic: { enum: ['booking', 'payment', 'listing', 'account', 'other'] }, message: str('What the person needs.', { maxLength: 4000 }), bookingId: { ...id('booking'), description: 'Optional: the booking it is about.' } },
    required: ['topic', 'message'], call: a => ({ method: 'POST', path: '/api/support', body: { topic: a.topic, message: a.message, ...(a.bookingId ? { dealId: a.bookingId } : {}) } }) },

  // ---- buyers ------------------------------------------------------------------------------------------------------
  { name: 'search_media', title: 'Search media for sale', who: ['buyer', 'staff'], scope: 'read',
    description: 'Search dates on sale across UAE media (radio, TV, print, digital, podcasts, social): what, when, price, sale type, closing time and the buyer\'s standing. Prices are in AED here; results are in fils (divide by 100).',
    input: {
      query: str('Words to match: outlet, programme or product name.'),
      channels: { type: 'array', items: { enum: CHANNELS }, description: 'Media types.' },
      saleTypes: { type: 'array', items: { enum: ['auction', 'fixed', 'quick_sale'] }, description: 'auction (bids), fixed (buy now), quick_sale (make an offer).' },
      from: str('First day, YYYY-MM-DD (Dubai time). Default: today.'), to: str('Last day, YYYY-MM-DD. Default: 5 weeks ahead.'),
      maxPriceAED: num('Highest current price in AED.'), minPriceAED: num('Lowest current price in AED.'),
      sector: str('An industry the outlet serves, e.g. "Banking", "Real estate".'), audiences: { type: 'array', items: { type: 'string' }, description: 'Audience tags, e.g. "families", "professionals".' },
      closingWithinHours: num('Only auctions closing within this many hours.'),
      sort: { enum: ['time', 'price', 'closing'], description: 'Order (default: air time).' }, limit: num('Up to 50 (default 20).', { minimum: 1, maximum: 50 }) },
    call: a => ({ method: 'GET', path: '/api/slots/list', query: {
      open: '1', q: a.query, ch: list(a.channels), sale: list(a.saleTypes), max: aed(a.maxPriceAED), min: aed(a.minPriceAED), sector: a.sector, aud: list(a.audiences),
      soon: a.closingWithinHours, sort: a.sort, limit: Math.min(50, Number(a.limit ?? 20)),
      from: a.from ? `${a.from}T00:00:00+04:00` : undefined, to: a.to ? `${a.to}T23:59:59+04:00` : undefined } }) },
  { name: 'list_outlets', title: 'Directory of outlets', who: ['buyer', 'staff'], scope: 'read',
    description: 'Every outlet on Nashr with its media type, sectors, audience and starting price.', input: {}, call: () => ({ method: 'GET', path: '/api/directory' }) },
  { name: 'get_outlet', title: 'Outlet profile', who: ['buyer', 'staff'], scope: 'read',
    description: 'One outlet\'s profile: about, audience figures (labelled audited or reported), products and ratings.',
    input: { outlet: str('The outlet\'s key or id from list_outlets or search_nashr.') }, required: ['outlet'],
    call: a => ({ method: 'GET', path: `/api/directory/${encodeURIComponent(a.outlet)}` }) },
  { name: 'get_listing', title: 'One date on sale', who: ['buyer', 'staff'], scope: 'read',
    description: 'Everything about one date on sale: price, minimum next bid, closing time, bids, what the publisher needs (brief, creative), and the buyer\'s own bid.',
    input: { listingId: id('listing (slot)') }, required: ['listingId'], call: a => ({ method: 'GET', path: `/api/slots/${a.listingId}` }) },
  { name: 'get_bid_advice', title: 'Athena\'s bid advice', who: ['buyer'], scope: 'read',
    description: 'Athena\'s rules-based advice for one listing: what similar dates sold for and a sensible bid.',
    input: { listingId: id('listing (slot)') }, required: ['listingId'], call: a => ({ method: 'GET', path: `/api/slots/${a.listingId}/advice` }) },
  { name: 'plan_campaign', title: 'Plan a campaign with Athena', who: ['buyer'], scope: 'read',
    description: 'Turn a sentence ("radio and podcasts for a bank in March, 50,000 AED") into a suggested media plan of dates on sale. Nothing is booked.',
    input: { request: str('The plan in plain words.', { maxLength: 500 }), campaignId: { ...id('campaign'), description: 'Optional: plan for this campaign\'s dates, budget and brief.' } },
    required: ['request'], call: a => ({ method: 'POST', path: '/api/athena/plan', body: { text: a.request, ...(a.campaignId ? { campaignId: a.campaignId } : {}) } }) },
  { name: 'list_my_bids', title: 'My bids', who: ['buyer'], scope: 'read',
    description: 'The buyer\'s live bids and offers: leading or outbid, current price, closing time.', input: {}, call: () => ({ method: 'GET', path: '/api/buyer/my-bids' }) },
  { name: 'list_bookings', title: 'My bookings', who: ['buyer'], scope: 'read',
    description: 'The buyer\'s bookings and where each one stands (waiting for the publisher, to pay, creative due, on air, proof, completed).',
    input: {}, call: () => ({ method: 'GET', path: '/api/deals' }) },
  { name: 'get_booking', title: 'One booking', who: ['buyer'], scope: 'read',
    description: 'One booking in full: dates, price and fees, brief, creative, proof, documents and next step.',
    input: { bookingId: id('booking') }, required: ['bookingId'], call: a => ({ method: 'GET', path: `/api/deals/${a.bookingId}` }) },
  { name: 'buyer_dashboard', title: 'Buyer dashboard', who: ['buyer'], scope: 'read',
    description: 'Spend, live bids, bookings by stage and what needs the buyer\'s attention.', input: {}, call: () => ({ method: 'GET', path: '/api/buyer/dashboard' }) },
  { name: 'campaign_results', title: 'Results', who: ['buyer'], scope: 'read',
    description: 'Results across completed bookings: spend by media type and outlet, proofs, ratings.', input: {}, call: () => ({ method: 'GET', path: '/api/buyer/results' }) },
  { name: 'list_campaigns', title: 'Campaigns', who: ['buyer'], scope: 'read',
    description: 'The buyer\'s campaigns with budget, committed and remaining spend.', input: {}, call: () => ({ method: 'GET', path: '/api/campaigns' }) },
  { name: 'get_campaign', title: 'One campaign', who: ['buyer'], scope: 'read',
    description: 'One campaign: brief, dates, budget and every product and booking in it.', input: { campaignId: id('campaign') }, required: ['campaignId'],
    call: a => ({ method: 'GET', path: `/api/campaigns/${a.campaignId}` }) },
  { name: 'add_to_campaign', title: 'Add a product to a campaign', who: ['buyer'], scope: 'act',
    description: 'Add a product (and optionally one of its dates) to a campaign\'s plan. Nothing is bid on or bought.',
    input: { campaignId: id('campaign'), productId: id('product (placement)'), listingId: { ...id('listing (slot)'), description: 'Optional: a specific date.' } },
    required: ['campaignId', 'productId'], call: a => ({ method: 'POST', path: `/api/campaigns/${a.campaignId}/lines`, body: { placementId: a.productId, ...(a.listingId ? { slotId: a.listingId } : {}) } }) },
  { name: 'list_saved_searches', title: 'Saved searches', who: ['buyer'], scope: 'read',
    description: 'The buyer\'s saved searches and alerts.', input: {}, call: () => ({ method: 'GET', path: '/api/searches' }) },
  { name: 'prepare_purchase', title: 'Prepare a bid, purchase or offer', who: ['buyer'], scope: 'read',
    description: `Get a listing ready for the buyer to bid on, buy or make an offer, and return the link that opens it in Nashr with the bid form. ${MONEY_NOTE}`,
    input: { listingId: id('listing (slot)'), amountAED: num('Optional: the amount the buyer has in mind, in AED, to mention to them.') }, required: ['listingId'],
    link: a => ({ path: `/calendar?slot=${encodeURIComponent(a.listingId)}`, check: { method: 'GET', path: `/api/slots/${a.listingId}` },
      note: `${MONEY_NOTE}${a.amountAED ? ` Amount discussed: AED ${Number(a.amountAED).toLocaleString('en')}.` : ''}` }) },
  { name: 'prepare_payment', title: 'Prepare a payment or proof approval', who: ['buyer'], scope: 'read',
    description: `For a booking that is waiting for the buyer to pay, counter, cancel or approve the proof: return the link to that booking in Nashr. ${MONEY_NOTE}`,
    input: { bookingId: id('booking') }, required: ['bookingId'],
    link: a => ({ path: `/bookings/${encodeURIComponent(a.bookingId)}`, check: { method: 'GET', path: `/api/deals/${a.bookingId}` }, note: MONEY_NOTE }) },

  // ---- publishers --------------------------------------------------------------------------------------------------
  { name: 'publisher_overview', title: 'Publisher overview', who: ['seller'], scope: 'read',
    description: 'Sales, requests waiting, dates on sale and what needs the publisher\'s attention.', input: {}, call: () => ({ method: 'GET', path: '/api/seller/overview' }) },
  { name: 'list_requests', title: 'Requests to decide', who: ['seller'], scope: 'read',
    description: 'Booking requests and offers waiting for the publisher\'s answer, with each one\'s deadline, brief and price.', input: {}, call: () => ({ method: 'GET', path: '/api/seller/inbox' }) },
  { name: 'list_sales', title: 'Bookings sold', who: ['seller'], scope: 'read',
    description: 'The publisher\'s bookings and where each one stands.', input: {}, call: () => ({ method: 'GET', path: '/api/seller/deals' }) },
  { name: 'get_sale', title: 'One booking sold', who: ['seller'], scope: 'read',
    description: 'One booking in full for the publisher: buyer, brief, creative, schedule, what they receive, next step.',
    input: { bookingId: id('booking') }, required: ['bookingId'], call: a => ({ method: 'GET', path: `/api/seller/deals/${a.bookingId}/detail` }) },
  { name: 'accept_booking', title: 'Accept a booking request', who: ['seller'], scope: 'act',
    description: 'Accept a booking request (the buyer then pays). Only for someone allowed to decide on bookings. Confirm with the person first.',
    input: { bookingId: id('booking') }, required: ['bookingId'], call: a => ({ method: 'POST', path: `/api/seller/deals/${a.bookingId}/accept` }) },
  { name: 'decline_booking', title: 'Decline a booking request', who: ['seller'], scope: 'act',
    description: 'Decline a booking request with a reason the buyer will see. Confirm with the person first.',
    input: { bookingId: id('booking'), reason: str('Why, in a sentence.', { maxLength: 1000 }) }, required: ['bookingId', 'reason'],
    call: a => ({ method: 'POST', path: `/api/seller/deals/${a.bookingId}/decline`, body: { reason: a.reason } }) },
  { name: 'review_creative', title: 'Review the buyer\'s creative', who: ['seller'], scope: 'act',
    description: 'Approve the creative, or ask for changes (content or technical) with a reason, or reject it.',
    input: { bookingId: id('booking'), decision: { enum: ['approve', 'changes', 'technical', 'reject'] }, reason: str('Needed unless approving.', { maxLength: 1000 }) },
    required: ['bookingId', 'decision'], call: a => ({ method: 'POST', path: `/api/seller/deals/${a.bookingId}/creative-review`, body: { decision: a.decision, ...(a.reason ? { reason: a.reason } : {}) } }) },
  { name: 'list_products', title: 'My products', who: ['seller'], scope: 'read',
    description: 'The publisher\'s products (media and programmes) with how each one sells.', input: {}, call: () => ({ method: 'GET', path: '/api/seller/products' }) },
  { name: 'list_my_listings', title: 'My dates', who: ['seller'], scope: 'read',
    description: 'The publisher\'s dates: on sale, waiting, booked or blocked.',
    input: { from: str('First day, YYYY-MM-DD.'), to: str('Last day, YYYY-MM-DD.'), status: { type: 'array', items: { enum: ['open', 'pending', 'booked', 'blocked', 'unsold'] } } },
    call: a => ({ method: 'GET', path: '/api/seller/slots/list', query: { from: a.from ? `${a.from}T00:00:00+04:00` : undefined, to: a.to ? `${a.to}T23:59:59+04:00` : undefined, st: list(a.status), limit: 100 } }) },
  { name: 'block_date', title: 'Take a date off sale', who: ['seller'], scope: 'act',
    description: 'Take one date off sale (or put it back on). Dates with bids or bookings cannot be taken off.',
    input: { listingId: id('listing (slot)'), blocked: { type: 'boolean', description: 'true to take off sale, false to put back.' } }, required: ['listingId', 'blocked'],
    call: a => ({ method: 'POST', path: `/api/seller/slots/${a.listingId}/block`, body: { blocked: a.blocked } }) },
  { name: 'earnings', title: 'Earnings', who: ['seller'], scope: 'read',
    description: 'What the publisher has earned, what is held until proof, and payouts.', input: {}, call: () => ({ method: 'GET', path: '/api/seller/earnings' }) },
  { name: 'sales_insights', title: 'Sales insights', who: ['seller'], scope: 'read',
    description: 'Which products and sale types sell best, sell-through, and dates at risk of going unsold.', input: {}, call: () => ({ method: 'GET', path: '/api/seller/insights' }) },
  { name: 'prepare_counter_offer', title: 'Prepare a counter offer or cancellation', who: ['seller'], scope: 'read',
    description: `For a booking where the publisher wants to propose another price, cancel, or upload proof: return the link to that booking in Nashr. ${MONEY_NOTE}`,
    input: { bookingId: id('booking') }, required: ['bookingId'],
    link: a => ({ path: `/deals/${encodeURIComponent(a.bookingId)}`, check: { method: 'GET', path: `/api/seller/deals/${a.bookingId}/detail` }, note: MONEY_NOTE }) },

  // ---- Nashr staff -------------------------------------------------------------------------------------------------
  { name: 'admin_overview', title: 'Nashr overview', who: ['staff'], scope: 'read',
    description: 'Today on Nashr: requests, bookings by stage, money held, alerts and what needs the team.', input: {}, call: () => ({ method: 'GET', path: '/api/admin/overview' }) },
  { name: 'list_alerts', title: 'Alerts', who: ['staff'], scope: 'read',
    description: 'System and risk alerts (open and recently cleared) and background job runs.', input: {}, call: () => ({ method: 'GET', path: '/api/admin/alerts' }) },
  { name: 'list_access_requests', title: 'Access requests', who: ['staff'], scope: 'read',
    description: 'Requests to join Nashr, pending first: name, company, type, email, phone.', input: {}, call: () => ({ method: 'GET', path: '/api/admin/access-requests' }) },
  { name: 'approve_access_request', title: 'Approve an access request', who: ['staff'], scope: 'act',
    description: 'Approve a request to join: Nashr creates the account and emails the person an invitation. Confirm with the staff member first.',
    input: { requestId: id('access request') }, required: ['requestId'], call: a => ({ method: 'POST', path: `/api/admin/access-requests/${a.requestId}/approve` }) },
  { name: 'answer_access_request', title: 'Reject or ask for information', who: ['staff'], scope: 'act',
    description: 'Reject an access request, or ask the person for more information, with a reason they will see.',
    input: { requestId: id('access request'), decision: { enum: ['rejected', 'info'] }, reason: str('What to tell them.', { maxLength: 1000 }) },
    required: ['requestId', 'decision', 'reason'], call: a => ({ method: 'POST', path: `/api/admin/access-requests/${a.requestId}/decide`, body: { decision: a.decision, reason: a.reason } }) },
  { name: 'list_all_bookings', title: 'All bookings', who: ['staff'], scope: 'read',
    description: 'Every booking on Nashr, filtered: status, media type, kind, dates, or a reference / company name.',
    input: { query: str('Reference or company.'), status: { type: 'array', items: { type: 'string' }, description: 'Statuses, e.g. pending_seller, awaiting_payment, secured, live, completed, cancelled.' },
      channel: { enum: CHANNELS }, from: str('Air date from, YYYY-MM-DD.'), to: str('Air date to, YYYY-MM-DD.') },
    call: a => ({ method: 'GET', path: '/api/admin/deals', query: { query: a.query, status: list(a.status), channel: a.channel, from: a.from, to: a.to } }) },
  { name: 'get_any_booking', title: 'One booking (staff)', who: ['staff'], scope: 'read',
    description: 'One booking with both sides, money, timeline and evidence.', input: { bookingId: id('booking') }, required: ['bookingId'],
    call: a => ({ method: 'GET', path: `/api/admin/deals/${a.bookingId}` }) },
  { name: 'list_disputes', title: 'Disputes', who: ['staff'], scope: 'read',
    description: 'Open and recent disputes with their decision deadlines.', input: {}, call: () => ({ method: 'GET', path: '/api/admin/disputes' }) },
  { name: 'list_accounts', title: 'Accounts', who: ['staff'], scope: 'read',
    description: 'Buyer and publisher companies, searchable by name.', input: { query: str('Company name.') },
    call: a => ({ method: 'GET', path: '/api/admin/companies', query: { query: a.query } }) },
  { name: 'get_account', title: 'One account', who: ['staff'], scope: 'read',
    description: 'One company: details, team, bookings and activity.', input: { companyId: id('company') }, required: ['companyId'],
    call: a => ({ method: 'GET', path: `/api/admin/companies/${a.companyId}` }) },
  { name: 'list_users', title: 'Users', who: ['staff'], scope: 'read',
    description: 'People on Nashr, by name or email, role and status.',
    input: { query: str('Name or email.'), role: { enum: ['buyer', 'seller', 'admin', 'founder'] }, status: { enum: ['active', 'invited', 'suspended'] } },
    call: a => ({ method: 'GET', path: '/api/admin/users', query: { q: a.query, role: a.role, status: a.status } }) },
  { name: 'list_support_requests', title: 'Support requests', who: ['staff'], scope: 'read',
    description: 'Questions from buyers and publishers, open first.', input: {}, call: () => ({ method: 'GET', path: '/api/admin/support' }) },
  { name: 'reply_to_support', title: 'Reply to a support request', who: ['staff'], scope: 'act',
    description: 'Answer a support request (the person is notified), optionally closing it. Show the reply to the staff member first.',
    input: { requestId: id('support request'), reply: str('The answer.', { maxLength: 4000 }), close: { type: 'boolean' } }, required: ['requestId', 'reply'],
    call: a => ({ method: 'POST', path: `/api/admin/support/${a.requestId}/reply`, body: { reply: a.reply, ...(a.close != null ? { close: a.close } : {}) } }) },
  { name: 'funds', title: 'Funds', who: ['staff'], scope: 'read',
    description: 'Money held, released, refunded and paid out, and whether the books reconcile with the payment provider.', input: {}, call: () => ({ method: 'GET', path: '/api/admin/funds' }) },
  { name: 'list_emails', title: 'Emails sent', who: ['staff'], scope: 'read',
    description: 'Nashr\'s outgoing emails and whether each was sent, held or failed.', input: {}, call: () => ({ method: 'GET', path: '/api/admin/emails' }) },
  { name: 'prepare_intervention', title: 'Prepare a refund, release or dispute decision', who: ['staff'], scope: 'read',
    description: `For a booking that needs a refund, a release of funds, a cancellation or a dispute decision: return the link to it in Nashr, where the staff member confirms with a written reason. ${MONEY_NOTE}`,
    input: { bookingId: id('booking') }, required: ['bookingId'],
    link: a => ({ path: `/deals/${encodeURIComponent(a.bookingId)}`, check: { method: 'GET', path: `/api/admin/deals/${a.bookingId}` }, note: MONEY_NOTE }) },
]

export const whoFor = (role: string): Who | null => role === 'buyer' ? 'buyer' : role === 'seller' ? 'seller' : ['admin', 'founder'].includes(role) ? 'staff' : null

/** Every API call an AI app can make, as "METHOD /path-pattern": the API refuses anything else on an AI connection. */
export const ALLOWED_CALLS = new Set<string>()
for (const t of TOOLS) {
  const c = t.call?.(new Proxy({}, { get: (_o, k) => `:${String(k)}` })) ?? t.link?.(new Proxy({}, { get: (_o, k) => `:${String(k)}` })).check
  if (c) ALLOWED_CALLS.add(`${c.method} ${c.path.replace(/\/:[A-Za-z]+/g, '/:id').replace(/\/%3A[A-Za-z]+/g, '/:id')}`)
}
export const pageUrl = (path: string) => `${site()}${path}`
