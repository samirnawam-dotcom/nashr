import { beforeEach, describe, expect, test } from 'vitest'
import { matches } from '../shared/slot-filter.js'
import { pool, tx } from '../core/db.js'
import { buildApp, resetRateLimits } from './app.js'
import { FakeProvider } from '../payments/provider.js'
import { acceptInvite, approveAccess, enableTestPayouts, inviteStaff, requestAccess } from '../auth/access.js'
import { totp } from '../auth/crypto.js'
import { createPlacement, generateSlots } from '../catalog/placements.js'
import { AED, BRIEF, briefFor, T, reset } from '../test/helpers.js'
import { DiskStorage } from '../files/storage.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sweep } from '../marketplace/sweeper.js'
import { handleProviderEvent } from '../payments/payments.js'
import { reconcile, runMoneyOps } from '../payments/payments.js'
import { balance } from '../payments/ledger.js'
import { addWorkingDays } from '../core/market.js'
import { createHmac } from 'node:crypto'
import { StripeProvider } from '../payments/stripe.js'

let now = T('2026-11-01T08:00:00Z')
const provider = new FakeProvider()
const app = buildApp({ provider, clock: () => now, storage: new DiskStorage(mkdtempSync(join(tmpdir(), 'nashr-files-'))) })
const PASS = 'correct horse battery staple'

type Who = { cookie: string; companyId: string }
let founder: Who, admin: Who, buyerA: Who, buyerB: Who, sellerX: Who, sellerY: Who, slotX: string, slotY: string

async function signIn(email: string, totpCode?: string) {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PASS, totpCode } })
  expect(r.statusCode, r.body).toBe(200)
  return String(r.headers['set-cookie']).split(';')[0]
}
async function member(company: string, email: string, type: 'brand' | 'media_outlet'): Promise<Who> {
  const id = await tx(c => requestAccess(c, { name: 'Sara', email, phone: '+971500000000', role: 'Manager', company, companyType: type }, now))
  const { companyId, inviteToken } = await tx(c => approveAccess(c, id, 'admin:test', now))
  await tx(c => acceptInvite(c, { token: inviteToken, password: PASS, acceptTerms: true }, now))
  return { cookie: await signIn(email), companyId }
}
async function staff(email: string, role: 'admin' | 'founder'): Promise<Who> {
  const { inviteToken, userId } = await tx(c => inviteStaff(c, { email, name: role, role }, 'system', now))
  const first = await tx(c => acceptInvite(c, { token: inviteToken, password: PASS, acceptTerms: true }, now))
  expect(first.needsTotp).toBe(true)
  const secret = (first as any).totpSecret
  await tx(c => acceptInvite(c, { token: inviteToken, password: PASS, acceptTerms: true, totpCode: totp(secret, now) }, now))
  const companyId = (await pool.query(`select company_id from users where id = $1`, [userId])).rows[0].company_id
  return { cookie: await signIn(email, totp(secret, now)), companyId, secret } as Who & { secret: string }
}
async function listSlot(seller: Who, name: string) {
  await pool.query(`update companies set payouts_enabled = true, vat_registered = true where id = $1`, [seller.companyId])
  const outlet = (await pool.query(`insert into outlets (company_id, name, channel) values ($1, $2, 'radio') returning id`, [seller.companyId, name])).rows[0].id
  const placement = await tx(c => createPlacement(c, { outletId: outlet, name: 'Morning Markets', saleType: 'auction', days: [1, 2, 3, 4, 5],
    startsAt: '06:30', endsAt: '09:00', breaks: [{ label: 'Break 2', at: '07:15', seconds: 30 }], startingPrice: AED(3_500), buyNowPrice: AED(5_500),
    reservePrice: AED(4_000), creativeLeadHours: 48, closeLeadHours: 120 }, 'seller', now))
  await tx(c => generateSlots(c, placement, '2026-11-09', 1, now))
  return (await pool.query(`select id from slots where placement_id = $1`, [placement])).rows[0].id
}
const call = (who: Who | null, method: any, url: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as any, headers: who ? { cookie: who.cookie } : {} })

beforeEach(async () => {
  now = T('2026-11-01T08:00:00Z')
  await reset()
  await resetRateLimits()
  provider.reset()
  founder = await staff('omar@nashr.ae', 'founder')
  admin = await staff('ops@nashr.ae', 'admin')
  buyerA = await member('Northwind Fintech', 'sara@northwind.ae', 'brand')
  buyerB = await member('Al Futtaim', 'ali@alfuttaim.ae', 'brand')
  sellerX = await member('Skyline FM', 'sales@skyline.ae', 'media_outlet')
  sellerY = await member('Gulf Radio', 'sales@gulfradio.ae', 'media_outlet')
  slotX = await listSlot(sellerX, 'Skyline FM')
  slotY = await listSlot(sellerY, 'Gulf Radio')
})

describe('invite-only access (scenario 14)', () => {
  test('personal emails are welcome (freelance buyers); requests reach the admin', async () => {
    const body = { name: 'Huda', phone: '+971501112222', role: 'Media buyer', company: 'Brand Co', companyType: 'brand' }
    // Gmail and the like are accepted (owner, 7 Dec); the landing page's form sends no phone, and a message
    const g = await call(null, 'POST', '/api/access-requests', { name: 'Rana', email: 'rana@gmail.com', company: 'Rana Media', companyType: 'brand', message: 'Freelance buyer.' })
    expect(g.statusCode).toBe(200)
    expect((await pool.query(`select phone, message from access_requests where id = $1`, [g.json().id])).rows[0]).toEqual({ phone: null, message: 'Freelance buyer.' })
    expect((await call(null, 'POST', '/api/access-requests', { ...body, email: 'huda@brandco.ae' })).statusCode).toBe(200)
    // five fields only: anything else is dropped before it reaches the database
    expect((await call(null, 'POST', '/api/access-requests', { ...body, email: 'x@brandco.ae', status: 'approved' })).statusCode).toBe(200)
    expect((await pool.query(`select status from access_requests where email = 'x@brandco.ae'`)).rows[0].status).toBe('pending')
    const list = (await call(admin, 'GET', '/api/admin/access-requests')).json()
    expect(list.find((r: any) => r.email === 'huda@brandco.ae').status).toBe('pending')
  })

  test('approval gives a working invite link; staff cannot sign in without the authenticator code', async () => {
    const id = (await call(null, 'POST', '/api/access-requests', { name: 'Huda', email: 'huda@brandco.ae', phone: '+971501112222', role: 'Buyer', company: 'Brand Co', companyType: 'brand' })).json().id
    const link = (await call(admin, 'POST', `/api/admin/access-requests/${id}/approve`)).json().inviteLink
    const token = link.split('#')[1]
    expect((await call(null, 'POST', '/api/auth/invite', { token, password: 'short', acceptTerms: true })).json().error).toMatch('12 characters')
    expect((await call(null, 'POST', '/api/auth/invite', { token, password: PASS, acceptTerms: true })).statusCode).toBe(200)
    expect((await call(null, 'POST', '/api/auth/invite', { token, password: PASS, acceptTerms: true })).json().error).toMatch('expired')
    expect((await call(null, 'POST', '/api/auth/login', { email: 'huda@brandco.ae', password: 'wrong password!!' })).json().error).toBe('Email or password is not right.')
    expect((await call(null, 'POST', '/api/auth/login', { email: 'omar@nashr.ae', password: PASS })).json().error).toMatch('authenticator')
  })

  test("staff fix an account made with the wrong type; test-mode payouts; a suspended, unused account can be approved again (owner, 7 Dec)", async () => {
    const body = { name: 'Sami', email: 'sami@radio.ae', role: 'Sales', company: 'Sami Radio', companyType: 'brand' }
    const first = (await call(null, 'POST', '/api/access-requests', body)).json().id
    const ok = (await call(admin, 'POST', `/api/admin/access-requests/${first}/approve`)).json()
    let c = (await call(admin, 'GET', `/api/admin/companies/${ok.companyId}`)).json()
    expect(c).toMatchObject({ type: 'buyer', typeChangeBlocked: null, paymentsTestMode: true })
    // approved as a buyer by mistake: staff switch it, with a reason; the person's role follows
    expect((await call(admin, 'POST', `/api/admin/companies/${ok.companyId}/type`, { type: 'publisher' })).statusCode).toBe(400) // a reason is required
    expect((await call(buyerA, 'POST', `/api/admin/companies/${ok.companyId}/type`, { type: 'publisher', reason: 'Mistake' })).statusCode).toBe(403)
    expect((await call(admin, 'POST', `/api/admin/companies/${ok.companyId}/type`, { type: 'publisher', reason: 'Approved as a buyer by mistake' })).statusCode).toBe(200)
    c = (await call(admin, 'GET', `/api/admin/companies/${ok.companyId}`)).json()
    expect(c).toMatchObject({ type: 'publisher', payoutsEnabled: true }) // test mode: they can list straight away
    expect(c.users[0].role).toBe('seller')
    const sellerC = sellerX.companyId // has a slot on sale
    // test-mode payouts for a publisher that has none
    await pool.query(`update companies set payouts_enabled = false where id = $1`, [sellerC])
    expect((await call(admin, 'POST', `/api/admin/companies/${sellerC}/test-payouts`, {})).statusCode).toBe(200)
    expect((await pool.query(`select payouts_enabled from companies where id = $1`, [sellerC])).rows[0].payouts_enabled).toBe(true)
    // publishers made before test mode (owner, 13 Dec): switched on at start-up, and Connect needs no two-step while no money moves
    await pool.query(`update companies set payouts_enabled = false where id = $1`, [sellerC])
    expect(await enableTestPayouts(pool, new Date())).toBeGreaterThanOrEqual(1)
    expect((await pool.query(`select payouts_enabled from companies where id = $1`, [sellerC])).rows[0].payouts_enabled).toBe(true)
    expect((await call(sellerX, 'GET', '/api/seller/profile')).json().company.paymentsTestMode).toBe(true)
    await pool.query(`insert into settings (key, value, valid_from, changed_by) values ('two_step_for_money', 'true', '2000-01-03', 'test')`)
    await pool.query(`update companies set payouts_enabled = false where id = $1`, [sellerC])
    expect((await call(sellerX, 'POST', '/api/seller/payouts/connect', {})).statusCode).toBe(200)
    await pool.query(`delete from settings where key = 'two_step_for_money' and changed_by = 'test'`)

    // suspended and unused: a new request for the same email is approved, reusing the account with the requested type
    const u = (await pool.query(`select id from users where email = 'sami@radio.ae'`)).rows[0].id
    expect((await call(null, 'POST', '/api/auth/invite', { token: ok.inviteLink.split('#')[1], password: PASS, acceptTerms: true })).statusCode).toBe(200)
    expect((await call(admin, 'POST', `/api/admin/users/${u}/status`, { status: 'suspended', reason: 'Wrong type' })).statusCode).toBe(200)
    const again = (await call(null, 'POST', '/api/access-requests', { ...body, company: 'Sami FM', companyType: 'brand' })).json().id
    const re = (await call(admin, 'POST', `/api/admin/access-requests/${again}/approve`)).json()
    expect(re.companyId).toBe(ok.companyId)
    expect((await pool.query(`select c.name, c.type, u.status, u.role from users u join companies c on c.id = u.company_id where u.id = $1`, [u])).rows[0])
      .toEqual({ name: 'Sami FM', type: 'buyer', status: 'invited', role: 'buyer' })
    expect((await call(null, 'POST', '/api/auth/invite', { token: re.inviteLink.split('#')[1], password: PASS, acceptTerms: true })).statusCode).toBe(200)

    // owner, 13 Dec: any account can change side without signing up again, unless something is in progress
    const openSlots = async () => (await pool.query(`select count(*)::int n from slots s join placements p on p.id = s.placement_id join outlets o on o.id = p.outlet_id
      where o.company_id = $1 and s.status = 'open'`, [sellerC])).rows[0].n
    await call(buyerB, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(3_600), brief: briefFor(buyerB.companyId) })
    expect((await call(admin, 'GET', `/api/admin/companies/${sellerC}`)).json().typeChangeBlocked).toMatch('Buyers are bidding')
    expect((await call(admin, 'POST', `/api/admin/companies/${buyerB.companyId}/type`, { type: 'publisher', reason: 'Testing' })).json().error).toMatch('open bids')
    await pool.query(`update bids set status = 'withdrawn' where slot_id = $1`, [slotX])
    const before = await openSlots()
    expect(before).toBeGreaterThan(0)
    expect((await call(admin, 'POST', `/api/admin/companies/${sellerC}/type`, { type: 'buyer', reason: 'Is a media buyer really' })).statusCode).toBe(200)
    expect(await openSlots()).toBe(0) // off sale and out of the directory while a buyer
    expect((await pool.query(`select count(*)::int n from outlets where company_id = $1 and not archived`, [sellerC])).rows[0].n).toBe(0)
    expect((await pool.query(`select role from users where company_id = $1`, [sellerC])).rows.every((u: any) => u.role === 'buyer')).toBe(true)
    expect((await call(admin, 'POST', `/api/admin/companies/${sellerC}/type`, { type: 'publisher', reason: 'Back to selling' })).statusCode).toBe(200)
    expect(await openSlots()).toBe(before) // the same slots and products come back
    expect((await pool.query(`select type, payouts_enabled from companies where id = $1`, [sellerC])).rows[0]).toEqual({ type: 'publisher', payouts_enabled: true })
  })

  test('suspend a whole account: out of the directory, nobody signs in, records kept; reactivate brings it back (owner, 13 Dec)', async () => {
    const co = sellerX.companyId
    const outlet = (await pool.query(`select id from outlets where company_id = $1 and not archived limit 1`, [co])).rows[0].id
    const email = (await pool.query(`select email from users where company_id = $1 and status = 'active' limit 1`, [co])).rows[0].email
    const inDirectory = async () => (await call(buyerA, 'GET', '/api/directory')).json().some((o: any) => o.id === outlet)
    expect(await inDirectory()).toBe(true)
    await call(buyerB, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(3_600), brief: briefFor(buyerB.companyId) })
    expect((await call(admin, 'POST', `/api/admin/companies/${co}/suspend`, {})).statusCode).toBe(400) // a reason is required
    expect((await call(buyerA, 'POST', `/api/admin/companies/${co}/suspend`, { reason: 'Fraud check' })).statusCode).toBe(403)
    expect((await call(admin, 'POST', `/api/admin/companies/${co}/suspend`, { reason: 'Fraud check' })).statusCode).toBe(200)
    expect(await inDirectory()).toBe(false)
    expect((await pool.query(`select status from slots where id = $1`, [slotX])).rows[0].status).toBe('unsold')
    expect((await pool.query(`select status from bids where slot_id = $1`, [slotX])).rows.every((b: any) => b.status === 'not_selected')).toBe(true)
    expect((await call(null, 'POST', '/api/auth/login', { email, password: PASS })).statusCode).not.toBe(200)
    // the records stay for Nashr's team
    const seen = (await call(admin, 'GET', `/api/admin/companies/${co}`)).json()
    expect(seen.suspendedReason).toBe('Fraud check')
    expect(seen.outlets.length).toBeGreaterThan(0)
    expect((await call(admin, 'GET', '/api/admin/companies')).json().find((c: any) => c.id === co).accountSuspended).toBe(true)
    // one person cannot be let back in alone
    const u = (await pool.query(`select id from users where email = $1`, [email])).rows[0].id
    expect((await call(admin, 'POST', `/api/admin/users/${u}/status`, { status: 'active' })).json().error).toMatch('Reactivate the account')
    // a buyer: open bids are withdrawn
    await call(buyerB, 'POST', `/api/slots/${slotY}/bids`, { amount: AED(3_600), brief: briefFor(buyerB.companyId) })
    expect((await call(admin, 'POST', `/api/admin/companies/${buyerB.companyId}/suspend`, { reason: 'Unpaid invoices' })).statusCode).toBe(200)
    expect((await pool.query(`select status from bids where buyer_id = $1 and slot_id = $2`, [buyerB.companyId, slotY])).rows[0].status).toBe('withdrawn')

    expect((await call(admin, 'POST', `/api/admin/companies/${co}/reactivate`, { reason: 'Cleared' })).statusCode).toBe(200)
    expect(await inDirectory()).toBe(true)
    expect((await pool.query(`select status from slots where id = $1`, [slotX])).rows[0].status).toBe('open')
    expect((await call(null, 'POST', '/api/auth/login', { email, password: PASS })).statusCode).toBe(200)
    expect((await call(admin, 'GET', `/api/admin/companies/${co}`)).json().suspendedAt).toBe(null)
  })

  test('a lost invite link can be replaced until the person signs up; the old link stops working', async () => {
    const id = (await call(null, 'POST', '/api/access-requests', { name: 'Huda', email: 'huda@brandco.ae', phone: '+971501112222', role: 'Buyer', company: 'Brand Co', companyType: 'brand' })).json().id
    const first = (await call(admin, 'POST', `/api/admin/access-requests/${id}/approve`)).json().inviteLink.split('#')[1]
    expect((await call(admin, 'GET', '/api/admin/access-requests')).json().find((r: any) => r.id === id).invite_pending).toBe(true)
    const second = (await call(admin, 'POST', `/api/admin/access-requests/${id}/invite`)).json().inviteLink.split('#')[1]
    expect((await call(null, 'POST', '/api/auth/invite', { token: first, password: PASS })).json().error).toMatch('expired')
    expect((await call(null, 'POST', '/api/auth/invite', { token: second, password: PASS, acceptTerms: true })).statusCode).toBe(200)
    expect((await call(admin, 'GET', '/api/admin/access-requests')).json().find((r: any) => r.id === id).invite_pending).toBe(false)
    expect((await call(admin, 'POST', `/api/admin/access-requests/${id}/invite`)).json().error).toMatch('already set their password')
    expect((await call(buyerA, 'POST', `/api/admin/access-requests/${id}/invite`)).statusCode).toBe(403)
    // the same person asks again: approving the second request explains, instead of failing
    const again = (await call(null, 'POST', '/api/access-requests', { name: 'Huda', email: 'HUDA@brandco.ae', phone: '+971501112222', role: 'Buyer', company: 'Brand Co', companyType: 'brand' })).json().id
    const r = await call(admin, 'POST', `/api/admin/access-requests/${again}/approve`)
    expect(r.statusCode).toBe(400)
    expect(r.json().error).toBe('huda@brandco.ae already has a Nashr account. Find them under Users to send a new invite link, and reject this request as a duplicate.')
    expect((await call(admin, 'POST', `/api/admin/access-requests/${again}/decide`, { decision: 'rejected', reason: 'Duplicate request.' })).statusCode).toBe(200)
  })

  test('for testing, STAFF_TWO_STEP=off lets staff sign in and accept invites with a password only; the wrong password still fails', async () => {
    process.env.STAFF_TWO_STEP = 'off'
    try {
      expect((await call(null, 'POST', '/api/auth/login', { email: 'omar@nashr.ae', password: 'wrong password!!' })).json().error).toBe('Email or password is not right.')
      const r = await call(null, 'POST', '/api/auth/login', { email: 'omar@nashr.ae', password: PASS })
      expect(r.statusCode).toBe(200)
      const cookie = String(r.headers['set-cookie']).split(';')[0]
      expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json().role).toBe('founder')
      const link = (await call(founder, 'POST', '/api/admin/staff', { email: 'ops2@nashr.ae', name: 'Ops', role: 'admin' })).json().inviteLink
      const accepted = (await call(null, 'POST', '/api/auth/invite', { token: link.split('#')[1], password: PASS, acceptTerms: true })).json()
      expect(accepted.needsTotp).toBe(false)
      expect((await call(null, 'POST', '/api/auth/login', { email: 'ops2@nashr.ae', password: PASS })).statusCode).toBe(200)
    } finally { delete process.env.STAFF_TWO_STEP }
    expect((await call(null, 'POST', '/api/auth/login', { email: 'omar@nashr.ae', password: PASS })).json().error).toMatch('authenticator') // back on by default
  })
})

describe('who can see what (SPEC 5.5, scenario 15)', () => {
  test('every route refuses the wrong role, and other companies\' records look like they do not exist', async () => {
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    const cases: [Who | null, string, string, number][] = [
      [null, 'GET', '/api/slots', 200],                          // visitors can browse before they sign in
      [null, 'POST', `/api/slots/${slotX}/bids`, 401],           // but must sign in to act
      [null, 'POST', `/api/slots/${slotX}/buy-now`, 401],
      [null, 'GET', '/api/deals', 401],
      [null, 'GET', '/api/campaigns', 401],
      [null, 'GET', '/api/waitlist', 401],
      [sellerX, 'GET', '/api/slots', 403],                       // sellers see only their own calendar
      [sellerX, 'GET', '/api/directory', 403],                   // and not the directory
      [buyerA, 'GET', '/api/seller/deals', 403],
      [buyerA, 'GET', '/api/admin/deals', 403],
      [sellerX, 'PUT', '/api/admin/settings/min_step_bp', 403],
      [buyerB, 'GET', `/api/deals/${deal}`, 404],                // another buyer's booking
      [buyerB, 'POST', `/api/deals/${deal}/pay`, 404],
      [buyerB, 'POST', `/api/deals/${deal}/cancel`, 404],
      [sellerY, 'GET', `/api/seller/deals/${deal}`, 404],        // another seller's booking
      [sellerY, 'POST', `/api/seller/deals/${deal}/accept`, 404],
      [sellerY, 'POST', `/api/seller/slots/${slotX}/choose`, 404],
      [buyerA, 'GET', '/api/deals/not-a-uuid', 404],
    ]
    for (const [who, method, url, code] of cases) {
      const payload = method === 'GET' ? undefined : url.endsWith('pay') ? { paymentMethod: 'pm_card_4242' } : url.endsWith('choose') ? { bidId: deal } : url.includes('settings') ? { value: 1 } : url.endsWith('bids') ? { amount: AED(4_000) } : {}
      expect((await call(who, method, url, payload)).statusCode, `${method} ${url}`).toBe(code)
    }
    expect((await call(sellerX, 'GET', `/api/seller/deals/${deal}`)).statusCode).toBe(200)
  })

  test('visitors browse the calendar, a slot, the directory and an outlet with no per-buyer fields', async () => {
    await call(buyerB, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(3_600), maxAmount: AED(4_200), brief: briefFor(buyerB.companyId) })
    const slots = (await call(null, 'GET', '/api/slots?from=2026-11-01&to=2026-12-01')).json()
    expect(slots.length).toBeGreaterThan(0)
    for (const s of slots) expect(s).toMatchObject({ youLead: false, youBid: false })   // an unbid slot must not read as "you lead"
    const one = (await call(null, 'GET', `/api/slots/${slotX}`)).json()
    expect(one).toMatchObject({ topBid: AED(4_000), youLead: false, yourMax: null, briefOnFile: false }) // B's maximum covers the reserve
    expect(JSON.stringify(slots) + JSON.stringify(one)).not.toMatch(/reserve|4200|420000|alfuttaim|Al Futtaim/i)
    const dir = (await call(null, 'GET', '/api/directory')).json()
    const outlet = dir.find((o: any) => o.name === 'Skyline FM')
    expect((await call(null, 'GET', `/api/outlets/${outlet.id}`)).json().placements.length).toBe(1)
    expect((await call(null, 'POST', `/api/outlets/${outlet.id}/quote`, { message: 'Hi' })).statusCode).toBe(401)
    expect((await call(sellerX, 'GET', `/api/outlets/${outlet.id}`)).statusCode).toBe(403)        // signed-in sellers still cannot
  })

  test('buyers never see reserve prices, commission, other bidders or contact details; sellers see the company, never contacts', async () => {
    await call(buyerB, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(3_600), brief: briefFor(buyerB.companyId) })
    const slots = (await call(buyerA, 'GET', '/api/slots?from=2026-11-01&to=2026-12-01')).body
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json()
    const mine = (await call(buyerA, 'GET', `/api/deals/${deal.id}`)).body
    for (const body of [slots, mine]) expect(body).not.toMatch(/reserve|commission|"fee"|youReceive|@|\+971|Al Futtaim|top_buyer/i)
    expect(JSON.parse(mine)).toMatchObject({ status: 'awaiting_publisher', price: AED(5_500), vat: AED(275), total: AED(5_775) })
    const seller = (await call(sellerX, 'GET', `/api/seller/deals/${deal.id}`)).json()
    expect(seller).toMatchObject({ buyer: { company: 'Northwind Fintech' }, money: { fee: AED(660), youReceive: AED(5_115) } })
    expect(seller.otherBids).toEqual([expect.objectContaining({ label: 'Bidder B', company: 'Al Futtaim', amount: AED(3_600) })])
    expect(JSON.stringify(seller)).not.toMatch(/@|\+971/)
  })
})

describe('admin', () => {
  test('view an account read-only; every page is logged; changes are blocked', async () => {
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    expect((await call(admin, 'POST', `/api/admin/view-as/${sellerX.companyId}`)).json()).toEqual({ viewing: 'Skyline FM', viewOnly: true })
    expect((await call(admin, 'GET', '/api/me')).json()).toMatchObject({ role: 'seller', company: { name: 'Skyline FM' } })
    expect((await call(admin, 'GET', `/api/seller/deals/${deal}`)).statusCode).toBe(200)
    expect((await call(admin, 'POST', `/api/seller/deals/${deal}/accept`)).json().error).toMatch('View only')
    const logged = (await pool.query(`select action from audit_log where entity_id = $1 and action like 'view_as.%'`, [sellerX.companyId])).rows.map(r => r.action)
    expect(logged).toEqual(['view_as.started', 'view_as.page', 'view_as.page'])
    expect((await call(admin, 'DELETE', '/api/admin/view-as')).statusCode).toBe(200)
    expect((await call(admin, 'GET', `/api/seller/deals/${deal}`)).statusCode).toBe(403)
  })

  test('sign in as a publisher user: acts as them for an hour, logged under the admin, own steps blocked, told on the bell', async () => {
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    const seller = (await pool.query(`select id from users where company_id = $1 limit 1`, [sellerX.companyId])).rows[0].id
    expect((await call(admin, 'POST', `/api/admin/users/${seller}/sign-in-as`, { reason: 'x' })).json().error).toMatch('why')
    expect((await call(admin, 'POST', `/api/admin/users/${(await pool.query(`select id from users where email = 'ops@nashr.ae'`)).rows[0].id}/sign-in-as`, { reason: 'Testing the staff guard' })).json().error).toMatch('buyer or publisher')
    expect((await call(buyerA, 'POST', `/api/admin/users/${seller}/sign-in-as`, { reason: 'Not staff, must fail' })).statusCode).toBe(403)
    expect((await call(admin, 'POST', `/api/admin/users/${seller}/sign-in-as`, { reason: 'Helping them accept a booking' })).statusCode).toBe(200)
    expect((await call(admin, 'GET', '/api/me')).json()).toMatchObject({ role: 'seller', company: { name: 'Skyline FM' }, signedInAs: { staff: expect.any(String) } })
    expect((await call(admin, 'POST', `/api/seller/deals/${deal}/accept`)).statusCode).toBe(200) // a real action, as the publisher
    expect((await call(admin, 'GET', '/api/admin/overview')).statusCode).toBe(403) // staff pages wait until they are back
    expect((await call(admin, 'PUT', '/api/me/password', { current: PASS, password: 'a brand new long password' })).json().error).toMatch('themselves')
    const logged = (await pool.query(`select actor, action from audit_log where entity_id = $1 and action like 'sign_in_as.%' order by id`, [seller])).rows
    expect(logged.map(r => r.action)).toEqual(['sign_in_as.started', 'sign_in_as.page', 'sign_in_as.action']) // what was read is logged, as well as what was done
    expect(logged.every(r => r.actor.startsWith('admin:'))).toBe(true)
    expect((await pool.query(`select count(*)::int n from notifications where company_id = $1 and kind = 'access.staff_signed_in'`, [sellerX.companyId])).rows[0].n).toBe(1)
    expect((await call(admin, 'DELETE', '/api/admin/sign-in-as')).json()).toEqual({ companyId: sellerX.companyId })
    expect((await call(admin, 'GET', '/api/admin/overview')).statusCode).toBe(200)
    // the hour runs out: the session is the admin again
    await call(admin, 'POST', `/api/admin/users/${seller}/sign-in-as`, { reason: 'Second visit to check' })
    await pool.query(`update sessions set act_as_until = act_as_until - interval '61 minutes' where act_as_user_id = $1`, [seller])
    expect((await call(admin, 'GET', '/api/me')).json()).toMatchObject({ role: 'admin', signedInAs: null })
  })

  test('financial settings are the founder\'s; commission per publisher is a setting with history', async () => {
    expect((await call(admin, 'PUT', '/api/admin/settings/nashr_vat_registered', { value: true })).statusCode).toBe(403)
    expect((await call(admin, 'PUT', '/api/admin/settings/seller_window_hours', { value: 36 })).statusCode).toBe(200)
    expect((await call(founder, 'PUT', `/api/admin/settings/commission:${sellerX.companyId}`, { value: 1000 })).statusCode).toBe(200)
    expect((await call(admin, 'PUT', '/api/admin/settings/made_up', { value: 1 })).json().error).toBe('Unknown setting.')
  })
})

test('a booking end to end through the API: request, accept, pay; fees frozen from the founder\'s rate', async () => {
  await call(founder, 'PUT', `/api/admin/settings/commission:${sellerX.companyId}`, { value: 1000 })
  now = T('2026-11-01T09:00:00Z')
  expect((await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, {})).json().error).toMatch('booking brief is required')
  const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
  expect((await call(sellerX, 'POST', `/api/seller/deals/${deal}/accept`)).json()).toMatchObject({ status: 'awaiting_payment', money: { commissionBp: 1000 } })
  expect((await call(buyerA, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_0002' })).json()).toMatchObject({ status: 'failed' })
  expect((await call(buyerA, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_4242' })).json()).toMatchObject({ status: 'succeeded' })
  expect((await call(buyerA, 'GET', `/api/deals/${deal}`)).json().status).toBe('payment_secured')
  const docs = (await pool.query(`select type from documents where deal_id = $1 order by ctid`, [deal])).rows.map(r => r.type)
  expect(docs).toEqual(['order', 'receipt', 'media_invoice'])
})

describe('buyer screens', () => {
  const upload = (who: Who, bytes: string, type: string, name = 'spot.mp3') =>
    app.inject({ method: 'POST', url: '/api/files', payload: Buffer.from(bytes), headers: { cookie: who.cookie, 'content-type': type, 'x-file-name': name } })

  test('directory: outlets first with "From" their lowest default price, popularity order, saved outlets; off-platform outlets ask for a quote', async () => {
    const off = (await pool.query(`insert into outlets (name, channel, est_low, est_high) values ('Arabian Business', 'magazine', $1, $2) returning id`, [AED(8_000), AED(12_000)])).rows[0].id
    const outletX = (await pool.query(`select o.id from outlets o where company_id = $1`, [sellerX.companyId])).rows[0].id
    // three completed sales on Nashr make a typical price
    const bid = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json()
    const bidId = (await pool.query(`select bid_id from deals where id = $1`, [bid.id])).rows[0].bid_id
    for (const amount of [AED(4_000), AED(5_000), AED(6_000)])
      await pool.query(`insert into deals (slot_id, bid_id, buyer_id, seller_id, kind, status, amount, currency, created_at) values ($1, $2, $3, $4, 'auction', 'paid_out', $5, 'AED', now())`,
        [slotX, bidId, buyerA.companyId, sellerX.companyId, amount])
    const dir = (await call(buyerA, 'GET', '/api/directory')).json()
    // not on Nashr: no price of ours, "Request a quote"; on Nashr: from the lowest default price of its products
    expect(dir.find((o: any) => o.id === off)).toMatchObject({ onNashr: false, fromPrice: null })
    const sky = dir.find((o: any) => o.id === outletX)
    expect(sky).toMatchObject({ onNashr: true, channels: ['radio'], saved: false })
    expect(sky.fromPrice).toBe(Number((await pool.query(`select min(starting_price) m from placements where outlet_id = $1 and not archived`, [outletX])).rows[0].m))
    expect(dir.find((o: any) => o.name === 'Gulf Radio')).toMatchObject({ fromPrice: AED(3_500) })
    // most popular first (bookings and bids in 90 days); buyers see the order, never the counts
    expect(dir[0].id).toBe(outletX)
    expect(JSON.stringify(dir)).not.toMatch(/"popular"|"bids"/)
    // a star saves an outlet for this buyer only
    expect((await call(buyerA, 'PUT', `/api/directory/${outletX}/saved`)).json()).toEqual({ saved: true })
    expect((await call(buyerA, 'GET', '/api/directory')).json().find((o: any) => o.id === outletX).saved).toBe(true)
    expect((await call(buyerB, 'GET', '/api/directory')).json().find((o: any) => o.id === outletX).saved).toBe(false)
    expect((await call(null, 'PUT', `/api/directory/${outletX}/saved`)).statusCode).toBe(401)
    // the outlet page lists its products with what they sell, and the same summary fields the publisher filled in
    const page = (await call(buyerA, 'GET', `/api/directory/${sky.slug}`)).json()
    expect(page).toMatchObject({ id: outletX, name: 'Skyline FM', products: [{ id: outletX, channel: 'radio', sellable: [{ name: 'Morning Markets' }] }] })
    expect((await call(buyerA, 'GET', `/api/directory/${outletX}`)).json().name).toBe('Skyline FM') // by id too
    expect((await call(sellerX, 'GET', `/api/directory/${outletX}`)).statusCode).toBe(403)
    expect((await call(buyerA, 'DELETE', `/api/directory/${outletX}/saved`)).json()).toEqual({ saved: false })
    expect((await call(buyerA, 'GET', `/api/outlets/${outletX}`)).json()).toMatchObject({ completedSales: 3, placements: [{ name: 'Morning Markets', openSlots: 1 }] })
    expect((await call(sellerX, 'GET', `/api/outlets/${outletX}`)).statusCode).toBe(403)

    expect((await call(buyerA, 'POST', `/api/outlets/${off}/quote`, { message: 'Call me on 050 123 4567' })).json().error).toMatch('not allowed')
    expect((await call(buyerA, 'POST', `/api/outlets/${off}/quote`, { message: 'Full page in December?' })).statusCode).toBe(200)
    expect((await call(admin, 'GET', '/api/notifications')).json().items[0]).toMatchObject({ kind: 'quote.requested', data: { outlet: 'Arabian Business' } })
  })

  test('campaigns are the plan: one brief sent with every tagged bid, products costed at their default price, stages, totals against the budget', async () => {
    const CB = { advertiser: 'Northwind', industry: 'Banking', message: 'Business cards with no fees.', language: 'other', languageOther: 'Hindi', draftFileKey: `files/${buyerA.companyId}` }
    const make = (who: Who, body: object) => call(who, 'POST', '/api/campaigns', { name: 'Q4 launch', startDate: '2026-11-15', endDate: '2026-12-31', brief: CB, ...body })
    expect((await make(buyerA, { brief: { ...CB, message: '' } })).json().error).toMatch('what the ad will say')
    expect((await make(buyerA, { brief: { ...CB, languageOther: '' } })).json().error).toMatch('which language')
    expect((await make(buyerA, { endDate: '2026-11-01' })).json().error).toMatch('end date')
    expect((await call(buyerA, 'POST', '/api/campaigns', { name: 'No dates', brief: CB })).statusCode).toBe(400)
    const free = (await make(buyerA, { name: 'No budget' })).json().id // the budget is optional
    expect((await call(buyerA, 'GET', `/api/campaigns/${free}`)).json()).toMatchObject({ budget: null, remaining: null })
    const c = (await make(buyerA, { budget: AED(50_000) })).json().id
    const other = (await make(buyerB, { name: 'Theirs', brief: { ...CB, draftFileKey: `files/${buyerB.companyId}` } })).json().id
    expect((await call(buyerA, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(3_500), brief: briefFor(buyerA.companyId), campaignId: other })).json().error).toMatch('your active campaigns')
    // the plan lists products, each at its default price (the product's own, else the listing's starting price)
    const placement = (await pool.query(`select placement_id from slots where id = $1`, [slotX])).rows[0].placement_id
    expect((await call(buyerA, 'POST', `/api/campaigns/${c}/lines`, { placementId: placement })).statusCode).toBe(200)
    expect((await call(buyerA, 'POST', `/api/campaigns/${c}/lines`, { placementId: placement })).statusCode).toBe(200) // once
    expect((await call(buyerB, 'POST', `/api/campaigns/${c}/lines`, { placementId: placement })).statusCode).toBe(404)
    let got = (await call(buyerA, 'GET', `/api/campaigns/${c}`)).json()
    expect(got.plan).toHaveLength(1)
    expect(got.plan[0]).toMatchObject({ placementId: placement, stage: 'added' })
    expect(got.estimated).toBe(got.plan[0].estimated)
    // no brief with the request: the campaign's goes with it, and the publisher sees it
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { campaignId: c })).json().id
    expect((await pool.query(`select b.brief from deals d join bids b on b.id = d.bid_id where d.id = $1`, [deal])).rows[0].brief).toMatchObject({ message: CB.message, languageOther: 'Hindi' })
    got = (await call(buyerA, 'GET', `/api/campaigns/${c}`)).json()
    expect(got).toMatchObject({ committed: 0, pending: AED(5_500), remaining: AED(44_500), plan: [{ stage: 'bid' }] })
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/accept`)
    expect((await call(buyerA, 'GET', `/api/campaigns/${c}`)).json()).toMatchObject({ committed: AED(5_500), pending: 0, remaining: AED(44_500),
      plan: [{ stage: 'accepted', committed: AED(5_500) }], bookings: [{ id: deal }] })
    expect((await call(buyerA, 'DELETE', `/api/campaigns/${c}/lines/${placement}`)).statusCode).toBe(200)
    expect((await call(buyerA, 'GET', `/api/campaigns/${c}`)).json().plan).toHaveLength(0)
    expect((await call(buyerB, 'GET', `/api/campaigns/${c}`)).statusCode).toBe(404)
    expect((await call(buyerB, 'PUT', `/api/campaigns/${c}`, { budget: 1 })).statusCode).toBe(404)
  })

  test('every bid carries its brief and creative; the publisher sees them all before deciding, nobody else does', async () => {
    const base = { advertiser: 'Northwind', industry: 'Banking', message: 'Business cards with no fees.', language: 'english' }
    // no creative, or "creative to follow": refused (a seller never accepts something blind)
    expect((await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: base })).json().error).toMatch('Upload the creative.')
    expect((await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: { ...base, creativeToFollow: true } })).json().error).toMatch('Upload the creative.')
    // someone else's file cannot be attached
    const theirs = (await upload(buyerB, 'their file', 'image/png')).json()
    expect((await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: { ...base, draftFileKey: theirs.key } })).json().error).toMatch('not found')
    // the buyer's own creative, for a client with a name: the publisher sees the whole brief and the file
    const mine = (await upload(buyerA, 'ID3 draft spot', 'audio/mpeg')).json()
    const client = (await call(buyerA, 'POST', '/api/clients', { name: 'Gulf Bank', industry: 'Banking' })).json().id
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { clientId: client, brief: { ...base, language: 'bilingual', disclaimer: 'Licensed by the CBUAE', draftFileKey: mine.key } })).json().id
    const view = (await call(sellerX, 'GET', `/api/seller/deals/${deal}`)).json()
    expect(view.status).toBe('awaiting_seller')
    expect(view.briefView).toMatchObject({ advertiser: 'Northwind', industry: 'Banking', message: 'Business cards with no fees.', language: 'bilingual', disclaimer: 'Licensed by the CBUAE',
      client: { name: 'Gulf Bank' }, creative: { fileId: mine.id, type: 'audio/mpeg' } })
    expect(JSON.stringify(view.briefView)).not.toMatch(/budget|objective|campaign/i)
    expect((await call(sellerX, 'GET', `/api/files/${mine.id}`)).body).toBe('ID3 draft spot') // before accepting
    for (const who of [sellerY, buyerB]) expect((await call(who, 'GET', `/api/files/${mine.id}`)).statusCode).toBe(404)
    // the same brief on the slot page, where the publisher chooses or accepts bids
    const slotPage = (await call(sellerX, 'GET', `/api/seller/slots/${slotX}`)).json()
    expect(slotPage.bids[0].brief).toMatchObject({ client: { name: 'Gulf Bank' }, creative: { fileId: mine.id } })
  })

  test('creative upload: private file, seen by the publisher on the deal, nobody else; booking page and documents', async () => {
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/accept`)
    const f = (await upload(buyerA, 'ID3 fake audio', 'audio/mpeg')).json()
    expect((await call(buyerB, 'POST', `/api/deals/${deal}/creative`, { fileId: f.id })).statusCode).toBe(404)
    expect((await call(buyerA, 'POST', `/api/deals/${deal}/creative`, { fileId: f.id })).json()).toMatchObject({ version: 1, status: 'pending' })
    expect((await call(sellerX, 'GET', `/api/files/${f.id}`)).body).toBe('ID3 fake audio')
    for (const who of [sellerY, buyerB]) expect((await call(who, 'GET', `/api/files/${f.id}`)).statusCode).toBe(404)
    expect((await call(sellerX, 'GET', '/api/notifications')).json()).toMatchObject({ unread: expect.any(Number), items: expect.arrayContaining([expect.objectContaining({ kind: 'creative.sent' })]) })
    await call(sellerX, 'POST', '/api/notifications/read')
    expect((await call(sellerX, 'GET', '/api/notifications')).json().unread).toBe(0)

    await call(buyerA, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_4242' })
    const page = (await call(buyerA, 'GET', `/api/deals/${deal}`)).json()
    expect(page).toMatchObject({ status: 'payment_secured', channel: 'radio', creatives: [{ version: 1, status: 'pending', fileId: f.id }],
      timeline: [{ event: 'opened' }, { event: 'accept' }, { event: 'pay' }], proof: null })
    expect(JSON.stringify(page.timeline)).not.toMatch(/seller:|buyer:/)
    expect(page.documents.map((d: any) => d.type)).toEqual(['order', 'receipt', 'media_invoice'])
    const inv = (await call(buyerA, 'GET', `/api/documents/${page.documents[2].id}`)).json()
    expect(inv).toMatchObject({ type: 'media_invoice', onBehalf: true, taxDocument: true, issuer: { name: 'Skyline FM' }, total: AED(5_775) })
    expect((await call(buyerB, 'GET', `/api/documents/${inv.id}`)).statusCode).toBe(404)
    // the same document as a PDF, for the same readers only
    const pdf = await call(buyerA, 'GET', `/api/documents/${inv.id}/pdf`)
    expect(pdf.headers['content-type']).toBe('application/pdf')
    expect(pdf.body.startsWith('%PDF-1.4')).toBe(true)
    expect(pdf.body).toContain('(Tax invoice)')
    expect(pdf.body).toContain('(AED 5,775.00)')
    expect((await call(buyerB, 'GET', `/api/documents/${inv.id}/pdf`)).statusCode).toBe(404)
    const arabic = await call(buyerA, 'GET', `/api/documents/${inv.id}/pdf?lang=ar`) // the whole document in Arabic
    expect(arabic.headers['content-disposition']).toContain('-ar.pdf')
    expect(arabic.body).toContain('IBMPlexSansArabic')
    // the registered address is the company's to keep, and goes on documents issued from now on
    expect((await call(buyerA, 'PUT', '/api/buyer/company', { trn: '', address: 'Level 9, Gate Building, DIFC, Dubai' })).statusCode).toBe(200)
    expect((await call(buyerA, 'GET', '/api/buyer/company')).json()).toMatchObject({ address: 'Level 9, Gate Building, DIFC, Dubai' })
    expect((await call(buyerA, 'PUT', '/api/buyer/company', { trn: '' })).statusCode).toBe(200) // an older client sending only the TRN keeps it
    expect((await call(buyerA, 'GET', '/api/buyer/company')).json()).toMatchObject({ address: 'Level 9, Gate Building, DIFC, Dubai' })
  })
})

describe('seller screens', () => {
  test('onboarding: outlet, payout account, tax details, first placement, live', async () => {
    const z = await member('Pearl Radio', 'sales@pearl.ae', 'media_outlet')
    // with Stripe connected a publisher starts unverified (in test mode they start ready); this checks the live-payments gate
    await pool.query(`update companies set payouts_enabled = false where id = $1`, [z.companyId])
    expect((await call(z, 'GET', '/api/seller/overview')).json().onboarding).toEqual({ outlet: false, payouts: false, tax: false, placement: false, live: false })
    expect((await call(z, 'POST', '/api/seller/outlets', { name: 'Pearl FM', channel: 'radio', description: 'Call 050 123 4567' })).json().error).toMatch('not allowed')
    const outletId = (await call(z, 'POST', '/api/seller/outlets', { name: 'Pearl FM', channel: 'radio', sectors: ['Retail', 'Pets'] })).json().id
    const placement = { outletId, name: 'Breakfast', saleType: 'auction', days: [1, 2, 3, 4, 5], startsAt: '07:00', endsAt: '09:00',
      breaks: [{ label: 'Break 1', at: '07:30', seconds: 30 }], startingPrice: AED(2_000), creativeLeadHours: 48, closeLeadHours: 120, listFrom: '2026-11-09', listDays: 5 }
    expect((await call(z, 'POST', '/api/seller/placements', placement)).json().error).toMatch('payout account')
    expect((await call(z, 'POST', '/api/seller/payouts/connect')).statusCode).toBe(200)
    expect((await call(z, 'PUT', '/api/seller/company', { vatRegistered: true, invoiceMode: 'generate' })).json().error).toMatch('TRN')
    expect((await call(z, 'PUT', '/api/seller/company', { vatRegistered: true, trn: '100200300400500', invoiceMode: 'generate' })).statusCode).toBe(200)
    expect((await call(z, 'POST', '/api/seller/placements', placement)).json().slots).toBe(5)
    expect((await call(z, 'GET', '/api/seller/overview')).json().onboarding).toEqual({ outlet: true, payouts: true, tax: true, placement: true, live: true })
    expect((await call(z, 'GET', '/api/seller/profile')).json().outlets[0].sectors).toEqual(['Retail', 'Pets'])
  })

  test('inbox, slot panel, block; deal page through proof; earnings and statement', async () => {
    expect((await call(sellerX, 'POST', `/api/seller/slots/${slotY}/block`, { blocked: true })).statusCode).toBe(400) // not theirs
    expect((await call(sellerY, 'POST', `/api/seller/slots/${slotY}/block`, { blocked: true })).statusCode).toBe(200)
    expect((await call(buyerA, 'POST', `/api/slots/${slotY}/bids`, { amount: AED(3_500), brief: briefFor(buyerA.companyId) })).statusCode).toBe(400)
    expect((await call(sellerY, 'POST', `/api/seller/slots/${slotY}/block`, { blocked: false })).statusCode).toBe(200)

    await call(buyerB, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(3_600), brief: briefFor(buyerB.companyId) })
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    expect((await call(sellerX, 'GET', '/api/seller/inbox')).json()).toEqual([expect.objectContaining({ type: 'decide', dealId: deal, buyer: 'Northwind Fintech' })])
    const panel = (await call(sellerX, 'GET', `/api/seller/slots/${slotX}`)).json()
    expect(panel).toMatchObject({ reservePrice: AED(4_000), bids: [{ kind: 'buy_now', company: 'Northwind Fintech' }, { kind: 'bid', company: 'Al Futtaim' }] })
    expect((await call(sellerY, 'GET', `/api/seller/slots/${slotX}`)).statusCode).toBe(404)
    expect((await call(sellerY, 'GET', `/api/seller/deals/${deal}/detail`)).statusCode).toBe(404)

    await call(sellerX, 'POST', `/api/seller/deals/${deal}/accept`)
    await call(buyerA, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_4242' })
    const f = (await app.inject({ method: 'POST', url: '/api/files', payload: Buffer.from('ID3'), headers: { cookie: buyerA.cookie, 'content-type': 'audio/mpeg' } })).json()
    await call(buyerA, 'POST', `/api/deals/${deal}/creative`, { fileId: f.id })
    expect((await call(sellerX, 'GET', '/api/seller/inbox')).json().map((t: any) => t.type)).toEqual(['creative'])
    expect((await call(sellerX, 'GET', '/api/seller/overview')).json().money).toEqual({ available: 0, held: AED(5_115), owed: 0 })
    const page = (await call(sellerX, 'GET', `/api/seller/deals/${deal}/detail`)).json()
    expect(page).toMatchObject({ channel: 'radio', creatives: [{ version: 1, status: 'pending', fileId: f.id }], adHasRun: false,
      proofChecklist: [{ key: 'as_run_log' }, { key: 'audio_clip' }] })
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/creative-review`, { decision: 'approve' })

    now = T('2026-11-09T04:00:00Z') // the ad has run; sessions last 12 hours, so sign in again
    sellerX.cookie = await signIn('sales@skyline.ae'); buyerA.cookie = await signIn('sara@northwind.ae')
    expect((await call(sellerX, 'GET', '/api/seller/inbox')).json().map((t: any) => t.type)).toEqual(['proof'])
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/proof`, { items: { as_run_log: 'log', audio_clip: 'clip' } })
    await call(buyerA, 'POST', `/api/deals/${deal}/approve`)
    const earn = (await call(sellerX, 'GET', '/api/seller/earnings')).json()
    expect(earn.deals[0]).toMatchObject({ id: deal, held: false, price: AED(5_500), mediaVat: AED(275) })
    expect(earn.available + earn.payouts.reduce((n: number, p: any) => n + p.amount, 0)).toBe(earn.deals[0].payout)
    const csv = await call(sellerX, 'GET', '/api/seller/statement/2026-11')
    expect(csv.headers['content-type']).toMatch('text/csv')
    expect(csv.body).toMatch('Released to you')
  })
})

describe('admin screens', () => {
  async function paidDeal() {
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/accept`)
    await call(buyerA, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_4242' })
    return deal
  }

  test('overview, funds and reports agree with the ledger; buyers and sellers are kept out', async () => {
    const deal = await paidDeal()
    for (const who of [buyerA, sellerX]) expect((await call(who, 'GET', '/api/admin/overview')).statusCode).toBe(403)
    const o = (await call(admin, 'GET', '/api/admin/overview')).json()
    expect(o).toMatchObject({ bookings_month: 1, gmv_month: AED(5_500), held: AED(5_775), revenue: 0, reconcile: { ok: true }, byStatus: { secured: 1 } })
    const f = (await call(admin, 'GET', '/api/admin/funds')).json()
    expect(f.accounts).toMatchObject({ cash: AED(5_775), held: AED(5_775), sellerPayable: 0 })
    const file = (await call(admin, 'GET', `/api/admin/deals/${deal}`)).json()
    expect(file).toMatchObject({ buyer: { name: 'Northwind Fintech' }, seller: { name: 'Skyline FM' }, ratesFrozen: true, money: { buyerPays: AED(5_775), held: AED(5_775) } })
    expect(file.events.map((e: any) => e.actor)).toEqual([`buyer:${buyerA.companyId}`, `seller:${sellerX.companyId}`, `buyer:${buyerA.companyId}`])
    const r = (await call(admin, 'GET', '/api/admin/reports?from=2026-11-01&to=2026-11-30')).json()
    expect(r.byChannel).toEqual([{ channel: 'radio', bookings: 1, gmv: AED(5_500), commission: AED(660) }])
    expect((await call(admin, 'GET', '/api/admin/deals?q=northwind')).json()).toMatchObject({ total: 1, items: [expect.anything()] })
    const csvText = (await call(admin, 'GET', '/api/admin/deals?q=northwind&format=csv')).body
    expect(csvText.split('\r\n').filter(Boolean)).toHaveLength(2) // header and the one deal
    expect((await call(buyerA, 'GET', '/api/admin/deals?format=csv')).statusCode).toBe(403)
  })

  test('disputes: the buyer declines the fix, Nashr decides a partial refund', async () => {
    const deal = await paidDeal()
    now = T('2026-11-09T04:00:00Z')
    for (const w of [buyerA, sellerX, admin]) w.cookie = await signIn(w === buyerA ? 'sara@northwind.ae' : w === sellerX ? 'sales@skyline.ae' : 'ops@nashr.ae', w === admin ? totp((admin as any).secret, now) : undefined)
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/proof`, { items: { as_run_log: 'log', audio_clip: 'clip' } })
    await call(buyerA, 'POST', `/api/deals/${deal}/issues`, { reason: 'wrong_time', note: 'Aired at 08:30' })
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/issues/offer`, { type: 'partial_refund', amount: AED(500) })
    await call(buyerA, 'POST', `/api/deals/${deal}/issues/respond`, { accept: false })
    expect((await call(admin, 'GET', '/api/admin/disputes')).json()).toEqual([expect.objectContaining({ id: deal, status: 'disputed', reason: 'wrong_time', offer: { type: 'partial_refund', amount: AED(500) } })])
    expect((await call(admin, 'POST', `/api/admin/deals/${deal}/dispute`, { outcome: 'partial_refund', amount: AED(1_000) })).json().status).toBe('released')
    expect((await call(admin, 'GET', '/api/admin/disputes')).json()).toEqual([])
  })

  test('a dispute has a decision date; each side puts its case, sees the other\'s, and Nashr sees both', async () => {
    const deal = await paidDeal()
    now = T('2026-11-09T04:00:00Z')
    for (const w of [buyerA, sellerX, admin]) w.cookie = await signIn(w === buyerA ? 'sara@northwind.ae' : w === sellerX ? 'sales@skyline.ae' : 'ops@nashr.ae', w === admin ? totp((admin as any).secret, now) : undefined)
    buyerB.cookie = await signIn('ali@alfuttaim.ae')
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/proof`, { items: { as_run_log: 'log', audio_clip: 'clip' } })
    await call(buyerA, 'POST', `/api/deals/${deal}/issues`, { reason: 'wrong_time', note: 'Aired at 08:30' })
    expect((await call(buyerA, 'POST', `/api/deals/${deal}/statements`, { text: 'It aired an hour late, here is why.' })).json().error).toMatch('only while Nashr is deciding')
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/issues/offer`, { type: 'partial_refund', amount: AED(500) })
    await call(buyerA, 'POST', `/api/deals/${deal}/issues/respond`, { accept: false })
    const decideBy = (await pool.query(`select decide_by from deals where id = $1`, [deal])).rows[0].decide_by
    expect(decideBy.getTime()).toBeGreaterThan(now.getTime())                                     // Nashr commits to a date, told to both
    expect((await pool.query(`select count(*)::int n from notifications where deal_id = $1 and kind = 'dispute.opened' and data ? 'decideBy'`, [deal])).rows[0].n).toBe(2)
    expect((await call(buyerA, 'POST', `/api/deals/${deal}/statements`, { text: 'Call me on 050 123 4567 about it' })).json().error).toMatch('not allowed')
    const { id: fileId } = (await app.inject({ method: 'POST', url: '/api/files', payload: Buffer.from('%PDF-1.4 as-run log'), headers: { cookie: sellerX.cookie, 'content-type': 'application/pdf', 'x-file-name': 'log.pdf' } })).json()
    expect((await call(sellerX, 'POST', `/api/seller/deals/${deal}/statements`, { text: 'The as-run log shows 07:30, as booked.', files: [`files/${fileId}`] })).statusCode).toBe(200)
    expect((await call(buyerA, 'POST', `/api/deals/${deal}/statements`, { text: 'Our monitoring recorded it at 08:30.' })).statusCode).toBe(200)
    expect((await call(buyerB, 'POST', `/api/deals/${deal}/statements`, { text: 'Not my booking but writing anyway' })).statusCode).toBe(404)
    const seen = (await call(buyerA, 'GET', `/api/deals/${deal}`)).json().dispute
    expect(seen.statements.map((x: any) => x.side).sort()).toEqual(['buyer', 'publisher'])   // open both ways (same instant here: the test clock stands still)
    expect((await app.inject({ method: 'GET', url: `/api/files/${fileId}`, headers: { cookie: buyerA.cookie } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: `/api/files/${fileId}`, headers: { cookie: buyerB.cookie } })).statusCode).toBe(404)
    expect((await call(admin, 'GET', `/api/admin/deals/${deal}`)).json().dispute.statements).toHaveLength(2)
    expect((await call(admin, 'GET', '/api/admin/disputes')).json()[0]).toMatchObject({ statements: 2, decideBy: expect.any(String) })
  })

  test('terms: joining needs them accepted; a new version must be accepted before acting again', async () => {
    expect((await call(buyerA, 'GET', '/api/me')).json().terms).toMatchObject({ accepted: true })
    await pool.query(`insert into settings (key, value, valid_from, changed_by) values ('terms_version', '"2026-12-01"', '2000-01-03', 'test')`)
    expect((await call(buyerA, 'GET', '/api/me')).json().terms).toEqual({ version: '2026-12-01', accepted: false })
    expect((await call(buyerA, 'GET', '/api/slots')).statusCode).toBe(200)                    // can still look
    expect((await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().error).toMatch('updated terms')
    expect((await call(buyerA, 'POST', '/api/me/accept-terms', { version: '2026-11-09' })).json().error).toMatch('changed')
    expect((await call(buyerA, 'POST', '/api/me/accept-terms', { version: '2026-12-01' })).statusCode).toBe(200)
    expect((await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).statusCode).toBe(200)
  })

  test('accounts: suspend signs the user out; staff invites; payouts retry; settings history; directory outlets', async () => {
    const c = (await call(admin, 'GET', `/api/admin/companies/${buyerB.companyId}`)).json()
    expect(c).toMatchObject({ type: 'buyer', users: [{ email: 'ali@alfuttaim.ae', status: 'active' }] })
    expect((await call(admin, 'POST', `/api/admin/users/${c.users[0].id}/status`, { status: 'suspended', reason: 'Card fraud check' })).statusCode).toBe(200)
    expect((await call(buyerB, 'GET', '/api/me')).statusCode).toBe(401)
    expect((await call(admin, 'POST', `/api/admin/users/${c.users[0].id}/status`, { status: 'active' })).statusCode).toBe(200)

    expect((await call(admin, 'POST', '/api/admin/staff', { email: 'cfo@nashr.ae', name: 'CFO', role: 'founder' })).statusCode).toBe(403)
    expect((await call(founder, 'POST', '/api/admin/staff', { email: 'cfo@nashr.ae', name: 'CFO', role: 'founder' })).json().inviteLink).toMatch('/invite#')
    expect((await call(admin, 'GET', '/api/admin/staff')).json().map((s: any) => s.role)).toEqual(['founder', 'admin', 'founder'])

    const deal = await paidDeal()
    const op = (await pool.query(`insert into money_ops (deal_id, company_id, kind, amount, currency, status, failure, idempotency_key, created_at, updated_at)
      values ($1, $2, 'transfer', 100, 'AED', 'failed', 'No payout account', 'test-op', now(), now()) returning id`, [deal, sellerX.companyId])).rows[0].id
    expect((await call(admin, 'GET', '/api/admin/money-ops?status=failed')).json()[0]).toMatchObject({ id: op, company: 'Skyline FM', failure: 'No payout account' })
    expect((await call(admin, 'POST', `/api/admin/money-ops/${op}/retry`)).statusCode).toBe(200)
    expect((await call(admin, 'POST', `/api/admin/money-ops/${op}/retry`)).statusCode).toBe(400)

    await call(admin, 'PUT', '/api/admin/settings/seller_window_hours', { value: 36 })
    const s = (await call(admin, 'GET', '/api/admin/settings')).json().find((x: any) => x.key === 'seller_window_hours')
    expect(s.value).toBe(36); expect(s.history.map((h: any) => h.value)).toEqual([36, 24])

    const off = (await call(admin, 'POST', '/api/admin/outlets', { name: 'Time Out Dubai', channel: 'digital', estLow: AED(5_000), estHigh: AED(8_000) })).json().id
    expect((await call(admin, 'PUT', `/api/admin/outlets/${off}`, { estHigh: AED(9_000), tier: 'Tier 1' })).statusCode).toBe(200)
    const onNashr = (await pool.query(`select id from outlets where company_id = $1`, [sellerX.companyId])).rows[0].id
    expect((await call(admin, 'PUT', `/api/admin/outlets/${onNashr}`, { name: 'Hacked' })).json().error).toMatch('not on Nashr')
    expect((await call(buyerA, 'GET', `/api/outlets/${off}`)).json().price).toMatchObject({ level: 'estimate', to: AED(9_000) })
  })
})

describe('publisher ratings', () => {
  async function releasedDeal(buyer: Who, slot: string, seller: Who) {
    const deal = (await call(buyer, 'POST', `/api/slots/${slot}/buy-now`, { brief: briefFor(buyer.companyId) })).json().id
    await call(seller, 'POST', `/api/seller/deals/${deal}/accept`)
    await call(buyer, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_4242' })
    return deal
  }

  test('only the buyer of a released booking rates it, once (and may change it); outlets show the average without naming buyers', async () => {
    const deal = await releasedDeal(buyerA, slotX, sellerX)
    expect((await call(buyerA, 'POST', `/api/deals/${deal}/rating`, { score: 5 })).json().error).toMatch('after the booking is complete')
    await pool.query(`update deals set status = 'released' where id = $1`, [deal]) // the ad ran and the money was released

    expect((await call(buyerB, 'POST', `/api/deals/${deal}/rating`, { score: 1 })).statusCode).toBe(404)
    expect((await call(sellerX, 'POST', `/api/deals/${deal}/rating`, { score: 5 })).statusCode).toBe(403)
    expect((await call(buyerA, 'POST', `/api/deals/${deal}/rating`, { score: 6 })).statusCode).toBe(400)
    expect((await call(buyerA, 'POST', `/api/deals/${deal}/rating`, { score: 4, comment: 'Call me on 050 123 4567' })).json().error).toMatch('not allowed')
    expect((await call(buyerA, 'POST', `/api/deals/${deal}/rating`, { score: 3, comment: 'Aired on time.' })).statusCode).toBe(200)
    await pool.query(`update deals set status = 'paid_out' where id = $1`, [deal]) // still rateable once the publisher is paid
    expect((await call(buyerA, 'POST', `/api/deals/${deal}/rating`, { score: 5, comment: 'Aired on time, great reach.' })).statusCode).toBe(200) // changed, not added
    expect((await call(buyerA, 'GET', `/api/deals/${deal}`)).json().rating).toMatchObject({ score: 5, comment: 'Aired on time, great reach.' })

    const outlet = (await pool.query(`select id from outlets where company_id = $1`, [sellerX.companyId])).rows[0].id
    const page = (await call(null, 'GET', `/api/outlets/${outlet}`)).json()
    expect(page.rating).toMatchObject({ average: 5, count: 1 })
    expect(page.rating.recent[0]).toMatchObject({ score: 5, comment: 'Aired on time, great reach.' })
    expect(JSON.stringify(page.rating)).not.toMatch(/Northwind|sara@/)
    expect((await call(null, 'GET', '/api/directory')).json().find((o: any) => o.id === outlet).rating).toMatchObject({ average: 5, count: 1 })
    expect((await call(sellerX, 'GET', `/api/seller/deals/${deal}`)).json().rating).toMatchObject({ score: 5 })

    // Nashr hides an abusive rating: it leaves the average and the page
    const id = (await pool.query(`select id from ratings where deal_id = $1`, [deal])).rows[0].id
    expect((await call(buyerA, 'POST', `/api/admin/ratings/${id}/hidden`, { hidden: true })).statusCode).toBe(403)
    expect((await call(admin, 'POST', `/api/admin/ratings/${id}/hidden`, { hidden: true })).statusCode).toBe(200)
    expect((await call(null, 'GET', `/api/outlets/${outlet}`)).json().rating).toMatchObject({ average: null, count: 0, recent: [] })
  })
})

describe('saved searches and alerts', () => {
  const matchesFor = async (who: Who) => (await call(who, 'GET', '/api/notifications')).json().items.filter((n: any) => n.kind === 'search.match')

  test('a buyer saves searches; new matching slots raise one alert per run; nobody else sees or changes them', async () => {
    const mornings = { name: 'Radio mornings', filter: { channels: ['radio'], dayparts: ['morning'], maxPrice: AED(5_000) } }
    expect((await call(null, 'POST', '/api/searches', mornings)).statusCode).toBe(401)
    expect((await call(sellerX, 'POST', '/api/searches', mornings)).statusCode).toBe(403)
    expect((await call(buyerA, 'POST', '/api/searches', { name: 'Bad', filter: { maxPrice: -5 } })).statusCode).toBe(400)
    expect((await call(buyerA, 'POST', '/api/searches', { name: 'Bad', filter: { channels: ['cinema'] } })).statusCode).toBe(400)
    const s = (await call(buyerA, 'POST', '/api/searches', mornings)).json()
    await call(buyerA, 'POST', '/api/searches', { name: 'TV only', filter: { channels: ['tv'] } })
    expect((await call(buyerA, 'GET', '/api/searches')).json().map((x: any) => [x.name, x.alerts])).toEqual([['Radio mornings', true], ['TV only', true]])
    expect((await call(buyerB, 'GET', '/api/searches')).json()).toEqual([])
    expect((await call(buyerB, 'DELETE', `/api/searches/${s.id}`)).statusCode).toBe(404)
    expect((await call(buyerB, 'PUT', `/api/searches/${s.id}`, { alerts: false })).statusCode).toBe(404)

    await sweep(now)
    expect(await matchesFor(buyerA)).toEqual([]) // slots listed before the search was saved never alert

    now = T('2026-11-01T09:00:00Z'); await listSlot(sellerX, 'Skyline Breakfast') // radio, 07:15 Dubai, AED 3,500
    await sweep(now); await sweep(now)
    const alerts = await matchesFor(buyerA)
    expect(alerts).toHaveLength(1) // one alert, not one per run or per slot
    expect(alerts[0].data).toMatchObject({ searchId: s.id, name: 'Radio mornings', count: 1 })
    expect(await matchesFor(buyerB)).toEqual([])

    expect((await call(buyerA, 'PUT', `/api/searches/${s.id}`, { alerts: false })).statusCode).toBe(200)
    now = T('2026-11-01T10:00:00Z'); await listSlot(sellerY, 'Gulf Breakfast')
    await sweep(now)
    expect(await matchesFor(buyerA)).toHaveLength(1)

    expect((await call(buyerA, 'DELETE', `/api/searches/${s.id}`)).statusCode).toBe(200)
    expect((await call(buyerA, 'GET', '/api/searches')).json().map((x: any) => x.name)).toEqual(['TV only'])
    for (let i = 0; i < 19; i++) await call(buyerA, 'POST', '/api/searches', { name: `S${i}`, filter: {} })
    expect((await call(buyerA, 'POST', '/api/searches', { name: 'One too many', filter: {} })).json().error).toMatch('20')
  })
})

describe('outlet cover photos', () => {
  const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(64, 7)])
  const put = (who: Who | null, url: string, bytes: Buffer, type = 'image/png') =>
    app.inject({ method: 'PUT', url, payload: bytes, headers: { ...(who ? { cookie: who.cookie } : {}), 'content-type': type } })

  test('a publisher sets and removes its own cover; visitors see it everywhere; nobody else can change it', async () => {
    const mine = (await pool.query(`select id from outlets where company_id = $1`, [sellerX.companyId])).rows[0].id
    expect((await put(sellerX, `/api/seller/outlets/${mine}/cover`, Buffer.from('%PDF-1.4 renamed'), 'image/png')).json().error).toMatch('JPEG or PNG')
    expect((await put(sellerX, `/api/seller/outlets/${mine}/cover`, Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024)]))).statusCode).toBe(413)
    expect((await put(sellerY, `/api/seller/outlets/${mine}/cover`, PNG)).statusCode).toBe(404)
    expect((await put(null, `/api/seller/outlets/${mine}/cover`, PNG)).statusCode).toBe(401)
    expect((await put(admin, `/api/admin/outlets/${mine}/cover`, PNG)).json().error).toMatch('not on Nashr')

    const { coverUrl } = (await put(sellerX, `/api/seller/outlets/${mine}/cover`, PNG)).json()
    expect(coverUrl).toMatch(new RegExp(`^/api/outlets/${mine}/cover\\?v=`))
    const img = await app.inject({ method: 'GET', url: coverUrl }) // a visitor, not signed in
    expect(img.statusCode).toBe(200)
    expect(img.headers).toMatchObject({ 'content-type': 'image/png', 'x-content-type-options': 'nosniff' })
    expect(img.rawPayload.equals(PNG)).toBe(true)
    expect((await call(null, 'GET', `/api/outlets/${mine}`)).json().coverUrl).toBe(coverUrl)
    expect((await call(null, 'GET', '/api/directory')).json().find((o: any) => o.id === mine).coverUrl).toBe(coverUrl)
    expect((await call(sellerX, 'GET', '/api/seller/profile')).json().outlets[0].coverUrl).toBe(coverUrl)

    expect((await call(sellerY, 'DELETE', `/api/seller/outlets/${mine}/cover`)).statusCode).toBe(404)
    expect((await call(sellerX, 'DELETE', `/api/seller/outlets/${mine}/cover`)).statusCode).toBe(200)
    expect((await call(null, 'GET', `/api/outlets/${mine}`)).json().coverUrl).toBeNull()
    expect((await app.inject({ method: 'GET', url: coverUrl })).statusCode).toBe(404)
  })

  test('Nashr sets covers for outlets not on Nashr; buyers and publishers cannot', async () => {
    const off = (await call(admin, 'POST', '/api/admin/outlets', { name: 'Time Out Dubai', channel: 'digital', estLow: AED(5_000), estHigh: AED(8_000) })).json().id
    expect((await put(buyerA, `/api/admin/outlets/${off}/cover`, PNG)).statusCode).toBe(403)
    expect((await put(sellerX, `/api/seller/outlets/${off}/cover`, PNG)).statusCode).toBe(404)
    const { coverUrl } = (await put(admin, `/api/admin/outlets/${off}/cover`, PNG)).json()
    expect((await call(admin, 'GET', '/api/admin/outlets')).json().find((o: any) => o.id === off).coverUrl).toBe(coverUrl)
    expect((await call(admin, 'DELETE', `/api/admin/outlets/${off}/cover`)).statusCode).toBe(200)
    expect((await call(buyerA, 'GET', '/api/directory')).json().find((o: any) => o.id === off).coverUrl).toBeNull()
  })
})

describe('brief scenarios closed in phase F', () => {
  /** Move the clock; sessions last 12 hours, so everyone signs in again. */
  async function jump(iso: string) {
    now = T(iso)
    buyerA.cookie = await signIn('sara@northwind.ae'); buyerB.cookie = await signIn('ali@alfuttaim.ae')
    sellerX.cookie = await signIn('sales@skyline.ae'); sellerY.cookie = await signIn('sales@gulfradio.ae')
    admin.cookie = await signIn('ops@nashr.ae', totp((admin as any).secret, now))
  }
  const kinds = async (who: Who) => (await call(who, 'GET', '/api/notifications')).json().items.map((n: any) => n.kind)
  const deadline = async (deal: string) => (await call(buyerA, 'GET', `/api/deals/${deal}`)).json().nextDeadlineAt as string
  const hoursBefore = (iso: string, h: number) => new Date(new Date(iso).getTime() - h * 3_600_000).toISOString()

  test('scenarios 2 and 20: a bid below the reserve is flagged to the seller only; a decline shows the buyer the reason', async () => {
    await call(buyerB, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(3_600), brief: briefFor(buyerB.companyId) })
    expect(JSON.stringify((await call(buyerB, 'GET', `/api/slots/${slotX}`)).json())).not.toMatch(/reserve/i)
    await jump('2026-11-04T04:00:00Z'); await sweep(now) // bidding closed
    const [task] = (await call(sellerX, 'GET', '/api/seller/inbox')).json()
    expect(task).toMatchObject({ type: 'decide', belowReserve: true, buyer: 'Al Futtaim' })
    await call(sellerX, 'POST', `/api/seller/deals/${task.dealId}/decline`, { reason: 'The break was sold off-platform' })
    expect((await call(buyerB, 'GET', '/api/deals')).json()[0]).toMatchObject({ status: 'not_selected', reason: 'The break was sold off-platform' })
  })

  test('scenarios 3 and 5: reminders before the deadline; a declined card shows "payment pending" to the seller, then lapses with a reason', async () => {
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    const due = await deadline(deal)
    await jump(hoursBefore(due, 11)); await sweep(now); await sweep(now)
    expect((await kinds(sellerX)).filter((k: string) => k === 'reminder.decide')).toHaveLength(1) // once, however often the sweeper runs
    await jump(hoursBefore(due, 1)); await sweep(now)
    expect((await kinds(sellerX)).filter((k: string) => k === 'reminder.decide')).toHaveLength(2)
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/accept`)
    expect((await call(buyerA, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_0002' })).json()).toMatchObject({ status: 'failed' })
    expect((await call(sellerX, 'GET', `/api/seller/deals/${deal}`)).json()).toMatchObject({ status: 'awaiting_payment', paymentFailed: true })
    await jump(new Date(new Date(await deadline(deal)).getTime() + 60_000).toISOString()); await sweep(now)
    expect((await call(buyerA, 'GET', `/api/deals/${deal}`)).json()).toMatchObject({ status: 'lapsed', reason: 'Payment was not made in time' })
  })

  test('scenarios 11, 17 and 25: review reminders on day 3 and day 1, auto-release; the money always adds up; cancellation is previewed exactly', async () => {
    // one booking runs to auto-release, another is cancelled by the buyer outside the free window
    const run = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    const cancel = (await call(buyerB, 'POST', `/api/slots/${slotY}/buy-now`, { brief: briefFor(buyerB.companyId) })).json().id
    await call(sellerX, 'POST', `/api/seller/deals/${run}/accept`); await call(sellerY, 'POST', `/api/seller/deals/${cancel}/accept`)
    await call(buyerA, 'POST', `/api/deals/${run}/pay`, { paymentMethod: 'pm_card_4242' }); await call(buyerB, 'POST', `/api/deals/${cancel}/pay`, { paymentMethod: 'pm_card_4242' })

    await jump('2026-11-03T08:00:00Z') // two days later: outside the 24-hour free window, before the creative deadline
    const terms = (await call(buyerB, 'GET', `/api/deals/${cancel}/cancel-preview`)).json()
    expect(terms).toMatchObject({ allowed: true, free: false, paid: AED(5_775), publisherKeeps: AED(866.25) })
    expect(terms.refund).toBe(terms.paid - terms.publisherKeeps - terms.processing)
    await call(buyerB, 'POST', `/api/deals/${cancel}/cancel`)
    const refundOp = (await pool.query(`select amount from money_ops where deal_id = $1 and kind = 'refund'`, [cancel])).rows[0]
    expect(refundOp.amount).toBe(terms.refund) // what the buyer saw is what they get

    await jump('2026-11-09T04:00:00Z')
    await call(sellerX, 'POST', `/api/seller/deals/${run}/proof`, { items: { as_run_log: 'log', audio_clip: 'clip' } })
    const release = await deadline(run)
    await jump(hoursBefore(release, 71)); await sweep(now)
    await jump(hoursBefore(release, 23)); await sweep(now)
    expect((await kinds(buyerA)).filter((k: string) => k === 'reminder.review')).toHaveLength(2) // day 3 and day 1
    await jump(new Date(new Date(release).getTime() + 60_000).toISOString()); await sweep(now)
    expect((await call(buyerA, 'GET', `/api/deals/${run}`)).json()).toMatchObject({ status: 'released' })
    await runMoneyOps(provider, now)

    // Scenario 17: received = held + released (not yet paid out) + paid out + refunded + card costs kept
    const b = (a: string) => balance(pool, a, 'AED')
    const sum = async (sql: string) => Number((await pool.query(sql)).rows[0].n)
    const received = await sum(`select coalesce(sum(amount), 0) n from money_ops where kind = 'charge' and status = 'succeeded'`)
    const paidOut = await sum(`select coalesce(sum(amount), 0) n from money_ops where kind = 'transfer' and status = 'succeeded'`)
    const refunded = await sum(`select coalesce(sum(amount), 0) n from money_ops where kind = 'refund' and status = 'succeeded'`)
    const held = -(await b('held'))
    const released = -(await b(`seller_payable:${sellerX.companyId}`)) - (await b(`seller_payable:${sellerY.companyId}`)) - (await b('nashr_revenue')) - (await b('vat_payable'))
    const costsKept = -(await b('refund_costs')) - (await b(`seller_receivable:${sellerX.companyId}`)) - (await b(`seller_receivable:${sellerY.companyId}`))
    expect(received).toBe(AED(5_775) * 2)
    expect(held + released + paidOut + refunded + costsKept).toBe(received)
    expect(Math.abs(held)).toBe(0) // nothing is left held for a deal that is released or cancelled
    expect((await call(admin, 'GET', '/api/admin/funds')).json().reconcile.ok).toBe(true)
    expect((await call(admin, 'GET', '/api/admin/reports?from=2026-11-01&to=2026-11-30')).json().refundLosses).toMatchObject({ refunds: 1, from_buyers: terms.processing })
  })

  test('scenario 18: overnight programmes, overlap warnings, podcast release times', async () => {
    const outletId = (await pool.query(`select id from outlets where company_id = $1`, [sellerX.companyId])).rows[0].id
    const base = { outletId, saleType: 'auction', days: [1], startingPrice: AED(1_000), creativeLeadHours: 48, closeLeadHours: 120, listFrom: '2026-11-16', listDays: 1 }
    expect((await call(sellerX, 'POST', '/api/seller/placements', { ...base, name: 'Backwards', startsAt: '09:00', endsAt: '08:00' })).json().error).toMatch('after the start')
    const late = (await call(sellerX, 'POST', '/api/seller/placements', { ...base, name: 'Late Night', startsAt: '23:00', endsAt: '02:00',
      breaks: [{ label: 'Break 1', at: '23:30', seconds: 30 }, { label: 'Break 2', at: '00:30', seconds: 30 }] })).json()
    expect(late.slots).toBe(2)
    const slots = (await pool.query(`select label, starts_at from slots where placement_id = $1 order by starts_at`, [late.id])).rows
    expect(slots.map(r => [r.label, r.starts_at.toISOString()])).toEqual([['Break 1', '2026-11-16T19:30:00.000Z'], ['Break 2', '2026-11-16T20:30:00.000Z']]) // 00:30 is Tuesday
    const clash = (await call(sellerX, 'POST', '/api/seller/placements', { ...base, name: 'After Hours', startsAt: '01:00', endsAt: '03:00' })).json()
    expect(clash.warnings).toEqual([]) // 01:00 Monday is not 01:00 Tuesday: the overnight show runs into Tuesday
    const overlap = (await call(sellerX, 'POST', '/api/seller/placements', { ...base, name: 'Midnight Mix', startsAt: '22:00', endsAt: '23:45' })).json()
    expect(overlap.warnings).toEqual(['This overlaps Late Night on 1 of the same days.'])
    const pod = (await call(sellerX, 'POST', '/api/seller/placements', { ...base, name: 'Weekly episode', days: [4], startsAt: '06:00', breaks: [{ label: 'Pre-roll' }], listFrom: '2026-11-19' })).json()
    expect((await pool.query(`select starts_at from slots where placement_id = $1`, [pod.id])).rows[0].starts_at.toISOString()).toBe('2026-11-19T02:00:00.000Z') // Thursday 06:00 Dubai
  })

  test('scenarios 16 and 19: KSA is coming soon: listed and plannable, never bookable; waiting lists work', async () => {
    const ksa = (await pool.query(`insert into companies (name, type, payouts_enabled) values ('Rotana Media', 'publisher', true) returning id`)).rows[0].id
    const outlet = (await pool.query(`insert into outlets (company_id, name, channel, market, est_currency) values ($1, 'Rotana FM', 'radio', 'SA', 'SAR') returning id`, [ksa])).rows[0].id
    const placement = await tx(c => createPlacement(c, { outletId: outlet, name: 'Drive', saleType: 'auction', days: [1, 2, 3, 4, 5, 6, 7], startsAt: '07:00', endsAt: '09:00',
      startingPrice: AED(3_000), creativeLeadHours: 48, closeLeadHours: 120 }, 'seller', now))
    await tx(c => generateSlots(c, placement, '2026-11-16', 7, now))
    const slots = (await pool.query(`select id, currency, air_date::text d from slots where placement_id = $1 order by air_date`, [placement])).rows
    expect(slots).toHaveLength(7) // programmes air on the days the seller picks, weekend or not
    expect(slots[0].currency).toBe('SAR')
    // KSA deadlines count working days around a Friday-Saturday weekend: Thursday + 1 working day is Sunday (UAE: Monday)
    const thu = T('2026-11-19T09:00:00Z')
    expect((await addWorkingDays(pool, thu, 1, 'SA')).toISOString().slice(0, 10)).toBe('2026-11-22')
    expect((await addWorkingDays(pool, thu, 1, 'AE')).toISOString().slice(0, 10)).toBe('2026-11-20')
    expect((await call(buyerA, 'GET', '/api/slots?from=2026-11-15T00:00:00Z&to=2026-11-23T00:00:00Z')).json().some((s: any) => s.outlet === 'Rotana FM')).toBe(false)
    expect((await call(buyerA, 'POST', `/api/slots/${slots[0].id}/bids`, { amount: AED(3_000), brief: briefFor(buyerA.companyId) })).json().error).toMatch('coming soon')
    expect((await call(buyerA, 'GET', '/api/directory')).json().find((o: any) => o.id === outlet)).toMatchObject({ market: 'SA', comingSoon: true, onNashr: false })
    const c = (await call(buyerA, 'POST', '/api/campaigns', { name: 'GCC', budget: AED(10_000), startDate: '2026-12-01', endDate: '2026-12-31', brief: briefFor(buyerA.companyId) })).json().id
    expect((await call(buyerA, 'POST', `/api/campaigns/${c}/lines`, { placementId: placement })).statusCode).toBe(200) // planned now, booked when the market opens
    expect((await call(buyerA, 'GET', `/api/campaigns/${c}`)).json().plan).toHaveLength(1)
    for (const topic of ['KSA', 'Athena', 'KSA']) await call(buyerA, 'POST', '/api/waitlist', { topic })
    expect((await call(buyerA, 'GET', '/api/waitlist')).json().sort()).toEqual(['Athena', 'KSA'])
  })
})

test('health: green when the sweeper ran and money flows; red, without details, when a payout is stuck', async () => {
  await sweep(now)
  expect((await call(null, 'GET', '/api/health')).json()).toMatchObject({ ok: true, checks: { database: true, sweeper: true, moneyFlowing: true, noFailedPayouts: true, ledgerReconciles: true } })
  await pool.query(`insert into money_ops (kind, amount, currency, status, idempotency_key, created_at, updated_at) values ('refund', 100, 'AED', 'failed', 'h1', $1, $1)`, [now])
  const r = await call(null, 'GET', '/api/health')
  expect(r.statusCode).toBe(503)
  expect(r.json().checks.noFailedPayouts).toBe(false)
  expect(r.body).not.toMatch(/AED|100|h1/)
})

describe('security review fixes', () => {
  test('a body cannot redirect an action to someone else\'s deal (IDOR)', async () => {
    const victim = (await call(buyerB, 'POST', `/api/slots/${slotY}/buy-now`, { brief: briefFor(buyerB.companyId) })).json().id
    const mine = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    await call(sellerY, 'POST', `/api/seller/deals/${victim}/accept`); await call(sellerX, 'POST', `/api/seller/deals/${mine}/accept`)
    const f = (await app.inject({ method: 'POST', url: '/api/files', payload: Buffer.from('ID3 x'), headers: { cookie: buyerB.cookie, 'content-type': 'audio/mpeg' } })).json()
    await call(buyerB, 'POST', `/api/deals/${victim}/creative`, { fileId: f.id })
    // seller X reviews "their own" deal but names seller Y's deal and company in the body
    await call(sellerX, 'POST', `/api/seller/deals/${mine}/creative-review`, { decision: 'reject', reason: 'other', dealId: victim, sellerId: sellerY.companyId })
    expect((await pool.query(`select status from creatives where deal_id = $1`, [victim])).rows[0].status).toBe('pending')
    await call(buyerA, 'POST', `/api/deals/${mine}/issues`, { reason: 'other', note: 'x', dealId: victim, buyerId: buyerB.companyId })
    expect((await pool.query(`select count(*)::int n from issues where deal_id = $1`, [victim])).rows[0].n).toBe(0)
  })

  test('CSRF: forms and foreign origins cannot write; raw bytes only reach uploads, only when signed in', async () => {
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    const form = await app.inject({ method: 'POST', url: `/api/seller/deals/${deal}/accept`, payload: 'x=1', headers: { cookie: sellerX.cookie, 'content-type': 'text/plain' } })
    expect(form.statusCode).toBe(415)
    const foreign = await app.inject({ method: 'POST', url: `/api/seller/deals/${deal}/accept`, headers: { cookie: sellerX.cookie, origin: 'https://evil.example', host: 'nashr.ae' } })
    expect(foreign.statusCode).toBe(403)
    expect((await call(sellerX, 'GET', `/api/seller/deals/${deal}`)).json().status).toBe('awaiting_seller') // nothing happened
    const own = await app.inject({ method: 'POST', url: `/api/seller/deals/${deal}/accept`, headers: { cookie: sellerX.cookie, origin: 'https://nashr.ae', host: 'nashr.ae' } })
    expect(own.statusCode).toBe(200)
    const anon = await app.inject({ method: 'POST', url: '/api/files', payload: Buffer.alloc(1024), headers: { 'content-type': 'application/octet-stream' } })
    expect(anon.statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: Buffer.alloc(1024), headers: { 'content-type': 'application/octet-stream' } })).statusCode).toBe(415)
    expect(own.headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' })
  })

  test('a party cannot attach the other side\'s file to proof or an issue and then read it', async () => {
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/accept`)
    await call(buyerA, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_4242' })
    const up = async (who: Who, text: string) => (await app.inject({ method: 'POST', url: '/api/files', payload: Buffer.from(text), headers: { cookie: who.cookie, 'content-type': 'audio/mpeg' } })).json().id
    const sellersPrivate = await up(sellerX, 'ID3 seller private'), buyersPrivate = await up(buyerA, 'ID3 buyer private')
    now = T('2026-11-09T04:00:00Z'); sellerX.cookie = await signIn('sales@skyline.ae'); buyerA.cookie = await signIn('sara@northwind.ae')
    // the seller tries to smuggle the buyer's file into proof; the buyer tries the same with the seller's file in issue evidence
    expect((await call(sellerX, 'POST', `/api/seller/deals/${deal}/proof`, { items: { as_run_log: `files/${buyersPrivate}`, audio_clip: 'clip' } })).json().error).toMatch('your own')
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/proof`, { items: { as_run_log: 'log', audio_clip: 'clip' } })
    expect((await call(buyerA, 'POST', `/api/deals/${deal}/issues`, { reason: 'other', note: 'x', evidence: { shot: `files/${sellersPrivate}` } })).json().error).toMatch('your own')
    // and even if such a reference were in the database, the download check ties each kind of attachment to the side that sends it
    await pool.query(`update proofs set items = items || jsonb_build_object('extra', 'files/' || $2::text) where deal_id = $1`, [deal, buyersPrivate])
    expect((await call(sellerX, 'GET', `/api/files/${buyersPrivate}`)).statusCode).toBe(404)
    expect((await call(buyerA, 'GET', `/api/files/${sellersPrivate}`)).statusCode).toBe(404)
  })

  test('a slot in a market that is not open cannot be opened by id', async () => {
    const ksa = (await pool.query(`insert into companies (name, type, payouts_enabled) values ('Rotana Media', 'publisher', true) returning id`)).rows[0].id
    const outlet = (await pool.query(`insert into outlets (company_id, name, channel, market) values ($1, 'Rotana FM', 'radio', 'SA') returning id`, [ksa])).rows[0].id
    const placement = await tx(c => createPlacement(c, { outletId: outlet, name: 'Drive', saleType: 'auction', days: [1], startsAt: '07:00', endsAt: '09:00',
      startingPrice: AED(3_000), creativeLeadHours: 48, closeLeadHours: 120 }, 'seller', now))
    await tx(c => generateSlots(c, placement, '2026-11-16', 1, now))
    const id = (await pool.query(`select id from slots where placement_id = $1`, [placement])).rows[0].id
    expect((await call(buyerA, 'GET', `/api/slots/${id}`)).statusCode).toBe(404)
  })

  test('uploads are typed by their bytes; a renamed file is not a creative', async () => {
    const up = (bytes: Buffer, type: string) => app.inject({ method: 'POST', url: '/api/files', payload: bytes, headers: { cookie: buyerA.cookie, 'content-type': type } })
    const fake = (await up(Buffer.from('<script>alert(1)</script>'), 'audio/mpeg')).json()
    expect((await pool.query(`select type from files where id = $1`, [fake.id])).rows[0].type).toBe('application/octet-stream')
    const pdf = (await up(Buffer.from('%PDF-1.7 ...'), 'application/octet-stream')).json()
    expect((await pool.query(`select type from files where id = $1`, [pdf.id])).rows[0].type).toBe('application/pdf')
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/accept`)
    expect((await call(buyerA, 'POST', `/api/deals/${deal}/creative`, { fileId: fake.id })).json()).toMatchObject({ status: 'technical_issue' })
  })

  test('placements: prices must be positive whole amounts; settings keep their type; more of them are the founder\'s', async () => {
    const outletId = (await pool.query(`select id from outlets where company_id = $1`, [sellerX.companyId])).rows[0].id
    const base = { outletId, name: 'X', saleType: 'auction', days: [1], startingPrice: AED(1_000), creativeLeadHours: 48, closeLeadHours: 120 }
    expect((await call(sellerX, 'POST', '/api/seller/placements', { ...base, buyNowPrice: -500 })).statusCode).toBe(400)
    expect((await call(sellerX, 'POST', '/api/seller/placements', { ...base, packagePrice: 12.5 })).statusCode).toBe(400)
    await expect(pool.query(`update slots set buy_now_price = -1 where id = $1`, [slotX])).rejects.toThrow('slots_prices_positive')
    expect((await call(admin, 'PUT', '/api/admin/settings/free_cancel_hours', { value: 9999 })).statusCode).toBe(403)
    expect((await call(admin, 'PUT', '/api/admin/settings/nashr_trn', { value: '100000000000003' })).statusCode).toBe(403)
    expect((await call(admin, 'PUT', '/api/admin/settings/seller_window_hours', { value: 'soon' })).json().error).toMatch('takes a number')
    expect((await call(founder, 'PUT', '/api/admin/settings/nashr_trn', { value: '100000000000003' })).statusCode).toBe(200)
  })

  test('a payment waiting for the bank cannot be started again; an authenticator code signs in once', async () => {
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/accept`)
    expect((await call(buyerA, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_3155' })).json().status).toBe('requires_action')
    expect((await call(buyerA, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_4242' })).json().error).toMatch('waiting for you to confirm')
    expect((await pool.query(`select count(*)::int n from money_ops where deal_id = $1 and kind = 'charge'`, [deal])).rows[0].n).toBe(1)
    now = T('2026-11-01T09:00:00Z')
    const code = totp((admin as any).secret, now)
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'ops@nashr.ae', password: PASS, totpCode: code } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'ops@nashr.ae', password: PASS, totpCode: code } })).json().error).toMatch('authenticator')
  })
})

describe('Stripe (task B5) against an in-memory Stripe', () => {
  /** Behaves like Stripe's REST API with its test cards: 4242 succeeds, 0002 is declined, 3155 asks for 3-D Secure. */
  function fakeStripe() {
    const s = { pis: new Map<string, any>(), seen: new Map<string, any>(), accounts: new Map<string, any>(), refunded: 0, transferred: 0, n: 0, calls: [] as string[] }
    const fee = (amount: number) => Math.round(amount * 0.029) + 100
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    const http = async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(url)), method = init?.method ?? 'GET', b = new URLSearchParams(String(init?.body ?? ''))
      const key = (init?.headers as any)?.['idempotency-key']
      s.calls.push(`${method} ${u.pathname}`)
      if (key && s.seen.has(key)) return json(200, s.seen.get(key))
      const remember = (body: any) => { if (key) s.seen.set(key, body); return json(200, body) }
      if (method === 'POST' && u.pathname === '/v1/payment_intents') {
        const pm = b.get('payment_method')!, id = `pi_${++s.n}`
        if (pm.endsWith('0002')) return json(402, { error: { type: 'card_error', code: 'card_declined', message: 'Your card was declined.' } })
        const pi = { id, amount: Number(b.get('amount')), currency: b.get('currency'), status: pm.endsWith('3155') ? 'requires_action' : 'succeeded', client_secret: `${id}_secret` }
        s.pis.set(id, pi); return remember(pi)
      }
      const pi = u.pathname.match(/^\/v1\/payment_intents\/(pi_\d+)$/)
      if (pi) { const p = s.pis.get(pi[1]); return json(200, { ...p, latest_charge: { balance_transaction: { fee: fee(p.amount) } } }) }
      if (u.pathname === '/v1/refunds') { s.refunded += Number(b.get('amount')); return remember({ id: `re_${++s.n}` }) }
      if (u.pathname === '/v1/transfers') { s.transferred += Number(b.get('amount')); return remember({ id: `tr_${++s.n}` }) }
      if (u.pathname === '/v1/balance') {
        const ok = [...s.pis.values()].filter(p => p.status === 'succeeded')
        return json(200, { available: [{ currency: 'aed', amount: ok.reduce((n, p) => n + p.amount - fee(p.amount), 0) - s.refunded - s.transferred }], pending: [] })
      }
      if (method === 'POST' && u.pathname === '/v1/accounts') { const id = `acct_${++s.n}`; s.accounts.set(id, { id, details_submitted: false, payouts_enabled: false }); return remember({ id }) }
      if (u.pathname === '/v1/account_links') return json(200, { url: `https://connect.stripe.com/setup/e/${b.get('account')}` })
      const acct = u.pathname.match(/^\/v1\/accounts\/(acct_\d+)$/)
      if (acct) return json(200, s.accounts.get(acct[1]))
      return json(404, { error: { message: `no route ${method} ${u.pathname}` } })
    }
    return { s, http }
  }
  const WHSEC = 'whsec_test_secret'
  const signed = (event: unknown, at = now) => {
    const body = JSON.stringify(event), t = Math.floor(at.getTime() / 1000)
    return { body, header: `t=${t},v1=${createHmac('sha256', WHSEC).update(`${t}.${body}`).digest('hex')}` }
  }

  test('pay with 3-D Secure, signed webhook secures it once, Stripe fee booked so the money check holds; payout onboarding', async () => {
    const { s, http } = fakeStripe()
    const stripe = new StripeProvider('sk_test_x', http as any)
    const sapp = buildApp({ provider: stripe, clock: () => now, stripe: { publishableKey: 'pk_test_x', webhookSecret: WHSEC } })
    const scall = (who: Who | null, method: any, url: string, payload?: unknown) => sapp.inject({ method, url, payload: payload as any, headers: who ? { cookie: who.cookie } : {} })
    expect((await scall(null, 'GET', '/api/config')).json()).toEqual({ stripePublishableKey: 'pk_test_x' })

    const deal = (await scall(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    await scall(sellerX, 'POST', `/api/seller/deals/${deal}/accept`)
    expect((await scall(buyerA, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_0002' })).json()).toMatchObject({ status: 'failed', failure: 'Your card was declined.' })
    const pay = (await scall(buyerA, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_3155' })).json()
    expect(pay).toMatchObject({ status: 'requires_action', clientSecret: expect.stringMatching(/^pi_\d+_secret$/) })
    const piId = pay.clientSecret.replace('_secret', '')

    // The buyer passes 3-D Secure in the browser; Stripe then tells us. A forged or stale event is refused.
    s.pis.get(piId).status = 'succeeded'
    const ev = { id: 'evt_1', type: 'payment_intent.succeeded', data: { object: { id: piId } } }
    const good = signed(ev)
    const post = (sig: { body: string; header: string }) => sapp.inject({ method: 'POST', url: '/api/stripe/webhook', payload: sig.body, headers: { 'content-type': 'application/json', 'stripe-signature': sig.header } })
    expect((await post({ body: good.body, header: good.header.replace(/v1=./, 'v1=0') })).statusCode).toBe(400)
    expect((await post(signed(ev, new Date(now.getTime() - 3_600_000)))).statusCode).toBe(400)
    // Stripe says a different amount was paid than the buyer owed: not secured, staff alerted.
    const wrong = signed({ id: 'evt_0', type: 'payment_intent.succeeded', data: { object: { id: piId, amount_received: 100, currency: 'aed' } } })
    expect((await post(wrong)).json()).toEqual({ received: true, handled: 'mismatch' })
    expect((await scall(buyerA, 'GET', `/api/deals/${deal}`)).json().status).toBe('accepted_pay_now')
    expect((await pool.query(`select count(*)::int n from notifications where kind = 'ops.alert' and data->>'key' = 'payment.mismatch'`)).rows[0].n).toBeGreaterThan(0)
    expect((await post(good)).json()).toEqual({ received: true, handled: 'handled' })
    expect((await post(good)).json()).toEqual({ received: true, handled: 'duplicate' })
    expect((await scall(buyerA, 'GET', `/api/deals/${deal}`)).json().status).toBe('payment_secured')

    const fee = Number((await pool.query(`select sum(amount) n from ledger_entries where debit = 'processing_fees'`)).rows[0].n)
    expect(fee).toBe(Math.round(s.pis.get(piId).amount * 0.029) + 100)
    expect(await reconcile(stripe, 'AED')).toMatchObject({ ok: true })

    // Publisher payouts: onboarding on Stripe's pages, then Stripe says the account is ready.
    await pool.query(`update companies set provider_account = null, payouts_enabled = false where id = $1`, [sellerY.companyId])
    const link = (await scall(sellerY, 'POST', '/api/seller/payouts/connect')).json()
    expect(link.url).toMatch(/^https:\/\/connect\.stripe\.com\/setup\/e\/acct_\d+$/)
    const acct = link.url.split('/').pop()
    expect((await scall(sellerY, 'POST', '/api/seller/payouts/refresh')).json()).toEqual({ payoutsEnabled: false })
    expect((await post(signed({ id: 'evt_2', type: 'account.updated', data: { object: { id: acct, details_submitted: true, payouts_enabled: true } } }))).json().handled).toBe('handled')
    expect((await scall(sellerY, 'GET', '/api/seller/profile')).json().company.payoutsEnabled).toBe(true)
    expect(s.calls.filter(c => c === 'POST /v1/accounts')).toHaveLength(1)
  })

  test('the webhook is off without a secret, and the fake provider keeps its test cards', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/stripe/webhook', payload: '{}', headers: { 'content-type': 'application/json' } })).statusCode).toBe(404)
    expect((await call(null, 'GET', '/api/config')).json()).toEqual({ stripePublishableKey: null })
  })
})

describe('messages between buyer and publisher', () => {
  test('both sides talk once the booking is paid, until the deal is finished; contact details are refused, off-platform wording is flagged, outsiders see nothing', async () => {
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json()
    const url = `/api/deals/${deal.id}/messages`
    // Owner rule (no side agreements): nothing before payment, not even after the publisher accepts
    expect((await call(buyerA, 'POST', url, { body: 'Hello?' })).json().error).toMatch('once the booking is paid')
    expect((await call(buyerA, 'GET', url)).json()).toMatchObject({ open: false, canWrite: false, messages: [] })
    expect((await call(sellerX, 'POST', `/api/seller/deals/${deal.id}/accept`)).statusCode).toBe(200)
    expect((await call(sellerX, 'POST', url, { body: 'Thanks for booking' })).json().error).toMatch('once the booking is paid')
    expect((await call(buyerA, 'POST', `/api/deals/${deal.id}/pay`, { paymentMethod: 'pm_card_4242' })).statusCode).toBe(200)
    expect((await call(buyerA, 'POST', url, { body: 'Can the spot run after the news?' })).statusCode).toBe(200)
    // The publisher is told, sees one unread conversation, and opening it marks it read
    expect((await pool.query(`select count(*)::int n from notifications where company_id = $1 and kind = 'message.new'`, [sellerX.companyId])).rows[0].n).toBe(1)
    expect((await call(sellerX, 'GET', '/api/messages/unread')).json().count).toBe(1)
    const list = (await call(sellerX, 'GET', '/api/messages')).json()
    expect(list[0]).toMatchObject({ dealId: deal.id, with: 'Northwind Fintech', unread: 1, last: { body: 'Can the spot run after the news?', mine: false } })
    const seen = (await call(sellerX, 'GET', url)).json()
    expect(seen.messages).toMatchObject([{ mine: false, company: 'Northwind Fintech', body: 'Can the spot run after the news?' }])
    expect(seen.messages[0].flagged).toBeUndefined() // only the team sees flags
    expect((await call(sellerX, 'GET', '/api/messages/unread')).json().count).toBe(0)
    // Contact details never get through, in Latin or Arabic-Indic digits
    expect((await call(sellerX, 'POST', url, { body: 'Call 050 123 4567' })).json().error).toMatch('not allowed')
    expect((await call(sellerX, 'POST', url, { body: 'رقمي ٠٥٠١٢٣٤٥٦٧' })).statusCode).toBe(400)
    expect((await call(sellerX, 'POST', url, { body: 'sara at northwind dot ae' })).statusCode).toBe(400)
    // Suggesting WhatsApp goes through, flagged for the team
    expect((await call(sellerX, 'POST', url, { body: 'Yes. Easier on WhatsApp though?' })).statusCode).toBe(200)
    const team = (await call(admin, 'GET', `/api/admin/deals/${deal.id}/messages`)).json()
    expect(team.map((m: any) => m.flagged)).toEqual([false, true])
    // Another buyer or publisher: not found
    expect((await call(buyerB, 'GET', url)).statusCode).toBe(404)
    expect((await call(sellerY, 'POST', url, { body: 'hi' })).statusCode).toBe(404)
    // A finished deal closes the conversation; it stays readable as a record
    await pool.query(`update deals set status = 'released' where id = $1`, [deal.id])
    expect((await call(buyerA, 'POST', url, { body: 'One more thing' })).json().error).toMatch('finished')
    expect((await call(buyerA, 'GET', url)).json()).toMatchObject({ open: true, canWrite: false, messages: [{}, {}] })
  })
})

describe('buyer and publisher tools', () => {
  const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(64, 7)])
  const put = (who: Who, url: string, bytes: Buffer, type: string) =>
    app.inject({ method: 'PUT', url, payload: bytes, headers: { cookie: who.cookie, 'content-type': type } })

  test('a buyer withdraws an unanswered buy-now request; only that, and only its own', async () => {
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json()
    expect((await call(buyerB, 'POST', `/api/deals/${deal.id}/withdraw`)).statusCode).toBe(404)
    expect((await call(buyerA, 'POST', `/api/deals/${deal.id}/withdraw`)).json().status).toBe('cancelled')
    expect((await pool.query(`select b.status from bids b join deals d on d.bid_id = b.id where d.id = $1`, [deal.id])).rows[0].status).toBe('withdrawn')
    expect((await call(buyerA, 'POST', `/api/deals/${deal.id}/withdraw`)).json().error).toMatch('Only a buy-now request')
    // the slot is still on sale, and the buyer may ask again
    expect((await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).statusCode).toBe(200)
  })

  test("a buyer keeps its TRN for tax invoices; sees its team; what it's committed to if everything wins", async () => {
    expect((await call(buyerA, 'PUT', '/api/buyer/company', { trn: '12345' })).statusCode).toBe(400)
    expect((await call(buyerA, 'PUT', '/api/buyer/company', { trn: '100200300400500' })).statusCode).toBe(200)
    expect((await call(buyerA, 'GET', '/api/buyer/company')).json()).toMatchObject({ name: 'Northwind Fintech', trn: '100200300400500', team: [{ email: 'sara@northwind.ae' }] })
    await call(buyerA, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(3_600), brief: briefFor(buyerA.companyId) })
    await call(buyerA, 'POST', `/api/slots/${slotY}/buy-now`, { brief: briefFor(buyerA.companyId) })
    expect((await call(buyerA, 'GET', '/api/buyer/exposure')).json()).toMatchObject({ leading: { count: 1, amount: AED(3_600) },
      requests: { count: 1, amount: AED(5_500) }, total: AED(9_100) })
  })

  test('a publisher edits a placement: unbid future slots take the new terms, a slot with a bid keeps its own', async () => {
    const placement = (await pool.query(`select placement_id from slots where id = $1`, [slotX])).rows[0].placement_id
    await tx(c => generateSlots(c, placement, '2026-11-16', 5, now))
    await call(buyerA, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(3_600), brief: briefFor(buyerA.companyId) })
    const edit = { name: 'Morning Markets', startingPrice: AED(3_900), buyNowPrice: AED(6_000), reservePrice: AED(4_500), autoAccept: true, creativeLeadHours: 48, closeLeadHours: 120 }
    expect((await call(sellerY, 'PUT', `/api/seller/placements/${placement}`, edit)).statusCode).toBe(404)
    expect((await call(sellerX, 'PUT', `/api/seller/placements/${placement}`, { ...edit, closeLeadHours: 48 })).json().error).toMatch('Bidding must close')
    expect((await call(sellerX, 'PUT', `/api/seller/placements/${placement}`, { ...edit, reservePrice: undefined })).json().error).toMatch('reserve price')
    const r = (await call(sellerX, 'PUT', `/api/seller/placements/${placement}`, edit)).json()
    expect(r, JSON.stringify(r)).toHaveProperty('slotsUpdated', 5)
    const slots = (await pool.query(`select id, starting_price, buy_now_price, reserve_price, auto_accept from slots where placement_id = $1`, [placement])).rows
    expect(slots.find(s => s.id === slotX)).toMatchObject({ starting_price: AED(3_500), buy_now_price: AED(5_500) })
    expect(slots.filter(s => s.id !== slotX).every(s => s.starting_price === AED(3_900) && s.reserve_price === AED(4_500) && s.auto_accept)).toBe(true)
    expect((await call(sellerX, 'GET', '/api/seller/profile')).json().placements[0]).toMatchObject({ startingPrice: AED(3_900), autoAccept: true })
  })

  test('a publisher uploads a logo and a rate card; visitors see the logo, the team opens the rate card', async () => {
    const mine = (await pool.query(`select id from outlets where company_id = $1`, [sellerX.companyId])).rows[0].id
    const { logoUrl } = (await put(sellerX, `/api/seller/outlets/${mine}/logo`, PNG, 'image/png')).json()
    expect(logoUrl).toMatch(new RegExp(`^/api/outlets/${mine}/logo\\?v=`))
    expect((await app.inject({ method: 'GET', url: logoUrl })).statusCode).toBe(200)
    expect((await call(null, 'GET', '/api/directory')).json().find((o: any) => o.id === mine).logoUrl).toBe(logoUrl)
    expect((await put(sellerY, `/api/seller/outlets/${mine}/logo`, PNG, 'image/png')).statusCode).toBe(404)

    const file = (await app.inject({ method: 'POST', url: '/api/files', payload: Buffer.from('%PDF-1.4 rate card'),
      headers: { cookie: sellerX.cookie, 'content-type': 'application/pdf', 'x-file-name': 'rates.pdf' } })).json()
    expect((await call(sellerY, 'PUT', '/api/seller/rate-card', { fileId: file.id })).json().error).toMatch('Upload the file first')
    expect((await call(sellerX, 'PUT', '/api/seller/rate-card', { fileId: file.id })).json()).toMatchObject({ name: 'rates.pdf' })
    expect((await call(sellerX, 'GET', '/api/seller/profile')).json().company.rateCard).toMatchObject({ fileId: file.id, name: 'rates.pdf' })
    expect((await call(admin, 'GET', `/api/admin/companies/${sellerX.companyId}`)).json().rateCard).toMatchObject({ fileId: file.id })
    expect((await call(admin, 'GET', `/api/files/${file.id}`)).statusCode).toBe(200)
    expect((await call(buyerA, 'GET', `/api/files/${file.id}`)).statusCode).toBe(404)
  })

  test('the monthly payout statement: opening balance, what was released, paid and deducted, closing balance', async () => {
    const st = (await call(sellerX, 'GET', '/api/seller/statements/2026-11')).json()
    expect(st).toMatchObject({ month: '2026-11', company: { name: 'Skyline FM' }, opening: 0, closing: 0, lines: [] })
    expect((await call(sellerX, 'GET', '/api/seller/statements/nope')).statusCode).toBe(404)
  })
})

describe('the calendar at scale: filters, pages and summaries in SQL', () => {
  async function catalogue() {
    // Three more outlets on different channels, times and prices, so every filter has something to keep and something to drop.
    await pool.query(`update outlets set sectors = '{Banking,Retail}', audience = 'Business commuters' where company_id = $1`, [sellerX.companyId])
    const add = async (name: string, channel: string, startsAt: string | undefined, endsAt: string | undefined, price: number, saleType: 'auction' | 'quick_sale', sectors: string) => {
      const outlet = (await pool.query(`insert into outlets (company_id, name, channel, sectors) values ($1, $2, $3, $4) returning id`, [sellerY.companyId, name, channel, sectors])).rows[0].id
      const placement = await tx(c => createPlacement(c, { outletId: outlet, name: `${name} slot`, saleType, days: [1, 2, 3, 4, 5, 6, 7], startsAt, endsAt,
        startingPrice: AED(price), creativeLeadHours: 48, closeLeadHours: 120 }, 'seller', now))
      await tx(c => generateSlots(c, placement, '2026-11-09', 7, now))
    }
    await add('Evening TV', 'tv', '19:00', '20:00', 9_000, 'auction', '{Automotive}')
    await pool.query(`update outlets set blocked_industries = '{Banking}' where name = 'Evening TV'`) // never shown for Banking
    await add('Daily Paper', 'newspaper', undefined, undefined, 12_000, 'quick_sale', '{Real estate,Banking}')
    await add('Lunch Podcast', 'podcast', '13:00', '13:30', 1_200, 'quick_sale', '{}') // all sectors: always shown
  }
  const range = 'from=2026-11-09T00:00:00%2B04:00&to=2026-11-16T00:00:00%2B04:00'

  test('every filter in SQL keeps exactly what the shared rule keeps (the one saved-search alerts use)', async () => {
    await catalogue()
    const all = (await call(buyerA, 'GET', `/api/slots?${range}`)).json()
    expect(all.length).toBeGreaterThan(20)
    const cases: [string, any][] = [
      ['ch=tv,newspaper', { channels: ['tv', 'newspaper'] }], ['sale=quick_sale', { saleTypes: ['quick_sale'] }], ['sector=banking', { sector: 'banking' }],
      [`max=${AED(5_000)}`, { maxPrice: AED(5_000) }], ['dp=morning', { dayparts: ['morning'] }], ['dp=allday,evening', { dayparts: ['allday', 'evening'] }],
      ['dp=afternoon', { dayparts: ['afternoon'] }], ['q=retail%20markets', { q: 'retail markets' }], ['sector=automotive', { sector: 'automotive' }], ['q=paper', { q: 'paper' }],
      [`ch=radio,podcast&sale=quick_sale&max=${AED(2_000)}`, { channels: ['radio', 'podcast'], saleTypes: ['quick_sale'], maxPrice: AED(2_000) }],
    ]
    for (const [qs, f] of cases) {
      const sql = (await call(buyerA, 'GET', `/api/slots?${range}&${qs}`)).json().map((s: any) => s.id).sort()
      const js = all.filter((s: any) => matches(f, s, now.getTime())).map((s: any) => s.id).sort()
      expect(sql, qs).toEqual(js)
      expect(js.length, `${qs} should keep some and drop some`).toBeGreaterThan(0)
      expect(js.length, qs).toBeLessThan(all.length)
    }
  })

  test('the list pages and sorts on the server; programmes, days and outlets summarise', async () => {
    await catalogue()
    const first = (await call(buyerA, 'GET', `/api/slots/list?${range}&open=1&sort=price_asc&limit=5`)).json()
    const next = (await call(buyerA, 'GET', `/api/slots/list?${range}&open=1&sort=price_asc&limit=5&offset=5`)).json()
    expect(first.total).toBeGreaterThan(10)
    expect(first.items).toHaveLength(5)
    const prices = [...first.items, ...next.items].map((s: any) => s.topBid ?? s.startingPrice)
    expect(prices).toEqual([...prices].sort((a, b) => a - b))
    expect(new Set([...first.items, ...next.items].map((s: any) => s.id)).size).toBe(10) // no overlap between pages
    expect((await call(buyerA, 'GET', `/api/slots/list?${range}&open=1&limit=1000`)).json().items.length).toBeLessThanOrEqual(100) // capped

    const progs = (await call(buyerA, 'GET', `/api/slots/programmes?${range}&open=1`)).json()
    const tv = progs.find((p: any) => p.outlet === 'Evening TV')
    expect(tv).toMatchObject({ channel: 'tv', allDay: false, slots: 1, fromPrice: AED(9_000), saleTypes: ['auction'] })
    expect(progs.find((p: any) => p.outlet === 'Daily Paper').allDay).toBe(true)
    const inside = (await call(buyerA, 'GET', `/api/slots?${range}&placement=${tv.placementId}&date=${tv.date}`)).json()
    expect(inside.map((s: any) => s.outlet)).toEqual(['Evening TV'])

    const days = (await call(buyerA, 'GET', `/api/slots/days?${range}&open=1`)).json()
    expect(days.every((d: any) => d.slots > 0 && d.outlets > 0 && d.fromPrice > 0 && d.channels.length > 0)).toBe(true)
    const outlets = (await call(buyerA, 'GET', `/api/slots/outlets?${range}&open=1&sort=price&limit=2`)).json()
    expect(outlets.total).toBe(5)
    expect(outlets.items.map((o: any) => o.outlet)).toEqual(['Lunch Podcast', 'Gulf Radio']) // a tie on price goes by name
    expect(outlets.items[0].days.length).toBe(7)
    expect((await call(buyerA, 'GET', `/api/slots/outlets?${range}&open=1&sort=price&limit=2&offset=4`)).json().items.map((o: any) => o.outlet)).toEqual(['Daily Paper'])
    // a guest sees the same calendar, without anything about bids of their own
    expect((await call(null, 'GET', `/api/slots/list?${range}&open=1&limit=3`)).json().items.every((s: any) => s.youBid === false && s.youLead === false)).toBe(true)
    // the Audiences pages: per audience, what is open, from how many publishers, from what price, on which channels (guests too)
    await pool.query(`update outlets set audiences = '{commuters,executives}' where name = 'Gulf Radio'`)
    const reach = (await call(null, 'GET', `/api/slots/audiences?${range}&open=1`)).json()
    const commuters = reach.find((r: any) => r.audience === 'commuters')
    expect(commuters).toMatchObject({ outlets: 1, channels: ['radio'] })
    expect(commuters.slots).toBeGreaterThan(0)
    expect(commuters.slots).toBe((await call(null, 'GET', `/api/slots/outlets?${range}&open=1&aud=commuters`)).json().items.reduce((n: number, o: any) => n + o.slots, 0))
  })

  test('Athena: bid advice from past sales of this product, and what it noticed for buyers and Nashr\'s team', async () => {
    // too few sales: no suggestion, only the next bid
    expect((await call(buyerA, 'GET', `/api/slots/${slotX}/advice`)).json().advice).toMatchObject({ enough: false, n: 0, nextBid: AED(3_500) })
    const bid = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json()
    const bidId = (await pool.query(`select bid_id from deals where id = $1`, [bid.id])).rows[0].bid_id
    for (const amount of [AED(4_000), AED(5_000), AED(6_000), AED(7_000)])
      await pool.query(`insert into deals (slot_id, bid_id, buyer_id, seller_id, kind, status, amount, currency, created_at) values ($1, $2, $3, $4, 'auction', 'paid_out', $5, 'AED', $6)`,
        [slotX, bidId, buyerA.companyId, sellerX.companyId, amount, now])
    // a cancelled sale does not count
    await pool.query(`insert into deals (slot_id, bid_id, buyer_id, seller_id, kind, status, amount, currency, created_at) values ($1, $2, $3, $4, 'auction', 'cancelled', $5, 'AED', $6)`,
      [slotX, bidId, buyerA.companyId, sellerX.companyId, AED(90_000), now])
    const a = (await call(buyerA, 'GET', `/api/slots/${slotY}/advice`)).json().advice
    expect(a).toMatchObject({ enough: true, level: 'media', n: 4, low: AED(4_000), high: AED(7_000), median: AED(5_000), suggest: AED(6_000), wins: 3 })
    // guests get nothing
    expect((await call(null, 'GET', `/api/slots/${slotY}/advice`)).statusCode).toBe(401)

    // outbid on an open slot, with no live bid left there: Athena notices
    const seq = async () => Number((await pool.query(`select coalesce(max(seq), 0) + 1 n from bids where slot_id = $1`, [slotY])).rows[0].n)
    await pool.query(`insert into bids (slot_id, buyer_id, kind, amount, seq, status, created_at) values ($1, $2, 'bid', $3, $4, 'outbid', $5)`, [slotY, buyerA.companyId, AED(3_500), await seq(), now])
    await pool.query(`insert into bids (slot_id, buyer_id, kind, amount, seq, status, created_at) values ($1, $2, 'bid', $3, $4, 'active', $5)`, [slotY, buyerB.companyId, AED(3_700), await seq(), now])
    const mine = (await call(buyerA, 'GET', '/api/athena/noticed')).json().items
    expect(mine.find((i: any) => i.kind === 'outbid')).toMatchObject({ href: `/calendar?slot=${slotY}`, data: { outlet: 'Gulf Radio', placement: 'Gulf Radio - Morning Markets' } })
    expect((await call(buyerB, 'GET', '/api/athena/noticed')).json().items.some((i: any) => i.kind === 'outbid')).toBe(false)
    // the team: new registrations in the last day
    await call(null, 'POST', '/api/registrations', { side: 'buyer', name: 'Lina', company: 'Acme', email: 'lina@example.com', phone: '0501234567' })
    expect((await call(admin, 'GET', '/api/athena/noticed')).json().items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'registrations', data: { n: 1 }, href: '/registrations' })]))
    expect((await call(sellerX, 'GET', '/api/athena/noticed')).statusCode).toBe(200)
  })

  test('Athena price check: where a publisher\'s price sits among similar sales, and how the product itself is selling', async () => {
    const placement = (await pool.query(`select placement_id from slots where id = $1`, [slotX])).rows[0].placement_id
    // too few sales of radio yet
    expect((await call(sellerX, 'GET', `/api/seller/price-check?channel=radio&price=${AED(5_000)}&placement=${placement}`)).json().check).toMatchObject({ enough: false, own: { sales: 0, bids: 0 } })
    const bid = (await call(buyerA, 'POST', `/api/slots/${slotY}/buy-now`, { brief: briefFor(buyerA.companyId) })).json()
    const bidId = (await pool.query(`select bid_id from deals where id = $1`, [bid.id])).rows[0].bid_id
    for (const amount of [AED(3_000), AED(4_000), AED(5_000), AED(6_000), AED(7_000), AED(8_000)])
      await pool.query(`insert into deals (slot_id, bid_id, buyer_id, seller_id, kind, status, amount, currency, created_at) values ($1, $2, $3, $4, 'fixed', 'paid_out', $5, 'AED', $6)`,
        [slotY, bidId, buyerA.companyId, sellerY.companyId, amount, now])
    // both products air in the morning, so morning radio is compared (7 sales: 6 above plus the buy-now)
    const c = (await call(sellerX, 'GET', `/api/seller/price-check?channel=radio&price=${AED(9_000)}&placement=${placement}`)).json().check
    expect(c).toMatchObject({ enough: true, level: 'daypart', daypart: 'morning', n: 7 })
    expect(c.low).toBeLessThan(c.high); expect(c.below).toBe(7)
    // only publishers, and only their own product's history
    expect((await call(buyerA, 'GET', `/api/seller/price-check?channel=radio&price=1`)).statusCode).toBe(403)
    expect((await call(sellerY, 'GET', `/api/seller/price-check?channel=radio&price=1&placement=${placement}`)).json().check.own).toBeNull()
  })

  test('Athena "did you mean": names typed with a slip, in English and Arabic spelling variants', async () => {
    await pool.query(`update outlets set name_ar = 'سكاي لاين' where name = 'Skyline FM'`)
    const dym = async (q: string) => (await call(null, 'GET', `/api/athena/did-you-mean?q=${encodeURIComponent(q)}`)).json().suggest
    expect(await dym('skylin fm')).toBe('Skyline FM')
    expect(await dym('gulf raido')).toBe('Gulf Radio')
    expect(await dym('سكاى لاين')).toBe('سكاي لاين')
    expect(await dym('Skyline')).toBeNull()      // already matches
    expect(await dym('qwerty zz')).toBeNull()     // nothing close
  })

  test('Athena watches a campaign: a planned date lost to someone else gets the closest replacement, swapped in one tap', async () => {
    const campaign = (await pool.query(`insert into campaigns (buyer_id, name, start_date, end_date, launch_date, brief, created_at) values ($1, 'Launch', '2026-11-01', '2026-11-30', '2026-11-01', $2, $3) returning id`,
      [buyerA.companyId, JSON.stringify({ advertiser: 'Northwind', industry: 'Banking', message: 'Cards', language: 'english' }), now])).rows[0].id
    const px = (await pool.query(`select placement_id from slots where id = $1`, [slotX])).rows[0].placement_id
    const py = (await pool.query(`select placement_id from slots where id = $1`, [slotY])).rows[0].placement_id
    await pool.query(`insert into campaign_lines (campaign_id, placement_id, added_at, slot_id) values ($1, $2, $3, $4)`, [campaign, px, now, slotX])
    // nothing to say while the date is still to be had
    expect((await call(buyerA, 'GET', '/api/athena/noticed')).json().items.some((i: any) => i.kind === 'swap')).toBe(false)
    // the date closes without them: Athena offers the other radio morning show
    await pool.query(`update slots set status = 'booked' where id = $1`, [slotX])
    const swap = (await call(buyerA, 'GET', '/api/athena/noticed')).json().items.find((i: any) => i.kind === 'swap')
    expect(swap.data).toMatchObject({ campaignId: campaign, outlet: 'Skyline FM', from: { placementId: px, slotId: slotX }, to: { placementId: py, slotId: slotY, outlet: 'Gulf Radio' } })
    expect((await call(buyerB, 'POST', '/api/athena/swap', { campaignId: campaign, fromPlacement: px, fromSlot: slotX, toPlacement: py, toSlot: slotY })).statusCode).toBe(404)
    expect((await call(buyerA, 'POST', '/api/athena/swap', { campaignId: campaign, fromPlacement: px, fromSlot: slotX, toPlacement: py, toSlot: slotY })).statusCode).toBe(200)
    expect((await pool.query(`select placement_id, slot_id from campaign_lines where campaign_id = $1`, [campaign])).rows).toEqual([{ placement_id: py, slot_id: slotY }])
    expect((await call(buyerA, 'GET', '/api/athena/noticed')).json().items.some((i: any) => i.kind === 'swap' || i.kind === 'lost')).toBe(false)
  })

  test('Athena monthly report: once per company on the 1st, in each person\'s language, and it can be switched off', async () => {
    const { runMonthlyReports } = await import('../core/report.js')
    const bid = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json()
    await pool.query(`update deals set status = 'secured' where id = $1`, [bid.id])
    // not before the 1st, and not before 8am in Dubai
    expect(await runMonthlyReports(T('2026-11-30T10:00:00Z'))).toBe(0)
    expect(await runMonthlyReports(T('2026-12-01T02:00:00Z'))).toBe(0)
    await pool.query(`update users set lang = 'ar' where company_id = $1`, [sellerX.companyId])
    await pool.query(`update users set email_prefs = '{"reports": false}' where company_id = $1`, [buyerB.companyId])
    expect(await runMonthlyReports(T('2026-12-01T05:00:00Z'))).toBeGreaterThan(0)
    const mail = (await pool.query(`select o.subject, o.text_body, u.company_id from outbox o join users u on u.id = o.user_id where o.kind = 'athena.report'`)).rows
    const forA = mail.find(m => m.company_id === buyerA.companyId), forX = mail.find(m => m.company_id === sellerX.companyId)
    expect(forA.subject).toBe('Your month on Nashr: November 2026')
    expect(forA.text_body).toContain('Last month you booked 1 slots on 1 products, for AED 5,500.')
    expect(forX.text_body).toMatch(/[\u0600-\u06FF]/) // the publisher reads Nashr in Arabic
    expect(mail.some(m => m.company_id === buyerB.companyId)).toBe(false)
    // once only
    expect(await runMonthlyReports(T('2026-12-01T09:00:00Z'))).toBe(0)
    expect((await call(admin, 'GET', `/api/admin/athena-report/${buyerA.companyId}`)).statusCode).toBe(200)
  })

  test('Athena guard: linked accounts bidding on the same slot are flagged for Nashr\'s team only', async () => {
    for (const who of [buyerA, buyerB]) {
      const u = (await pool.query(`select id, email from users where company_id = $1 limit 1`, [who.companyId])).rows[0]
      await pool.query(`insert into login_events (at, email, user_id, ip, success) values ($1, $2, $3, '203.0.113.9', true)`, [now, u.email, u.id])
    }
    const seq = async () => Number((await pool.query(`select coalesce(max(seq), 0) + 1 n from bids where slot_id = $1`, [slotY])).rows[0].n)
    for (const [who, amount] of [[buyerA, AED(3_500)], [buyerB, AED(3_700)]] as const)
      await pool.query(`insert into bids (slot_id, buyer_id, kind, amount, seq, status, created_at) values ($1, $2, 'bid', $3, $4, 'active', $5)`, [slotY, who.companyId, amount, await seq(), now])
    const items = (await call(admin, 'GET', '/api/athena/noticed')).json().items
    expect(items.find((i: any) => i.kind === 'guard_linked')).toMatchObject({ data: { outlet: 'Gulf Radio' } })
    expect((await call(buyerA, 'GET', '/api/athena/noticed')).json().items.some((i: any) => i.kind.startsWith('guard_'))).toBe(false)
  })

  test('Athena learns from history: auction forecast, sale-type advice for the publisher, and proven outlets ranked first', async () => {
    const px = (await pool.query(`select placement_id from slots where id = $1`, [slotX])).rows[0].placement_id
    const bid = (await call(buyerB, 'POST', `/api/slots/${slotY}/buy-now`, { brief: briefFor(buyerB.companyId) })).json()
    const anyBid = (await pool.query(`select bid_id from deals where id = $1`, [bid.id])).rows[0].bid_id
    // nine past auctions of Skyline FM's morning show: five sold at 1.2× the starting price to one bidder each, four unsold
    for (let i = 0; i < 9; i++) {
      const day = `2026-10-${String(10 + i).padStart(2, '0')}`
      const slot = (await pool.query(`insert into slots (placement_id, air_date, kind, label, starts_at, sale_type, starting_price, currency, closes_at, creative_due_at, status)
        values ($1, $2, 'single', 'Break 2', $3, 'auction', $4, 'AED', $5, $5, $6) returning id`, [px, day, `${day}T03:15:00Z`, AED(3_500), `${day}T00:00:00Z`, i < 5 ? 'booked' : 'unsold'])).rows[0].id
      if (i < 5) {
        const b = (await pool.query(`insert into bids (slot_id, buyer_id, kind, amount, seq, status, created_at, brief) values ($1, $2, 'bid', $3, 1, 'selected', $4, $5) returning id`,
          [slot, buyerA.companyId, AED(4_200), `${day}T00:00:00Z`, JSON.stringify({ industry: 'Banking' })])).rows[0].id
        await pool.query(`insert into deals (slot_id, bid_id, buyer_id, seller_id, kind, status, amount, currency, created_at) values ($1, $2, $3, $4, 'auction', 'released', $5, 'AED', $6)`,
          [slot, b, buyerA.companyId, sellerX.companyId, AED(4_200), now])
      }
    }
    void anyBid
    // the forecast on Gulf Radio's open auction: radio auctions end near 1.2× their starting price
    const f = (await call(buyerA, 'GET', `/api/slots/${slotY}/advice`)).json().advice.forecast
    expect(f).toMatchObject({ n: 5, ratio: 1.2, expected: AED(4_200) })
    // the publisher: few bidders and most dates unsold, so a fixed price may sell more
    const sn = (await call(sellerX, 'GET', '/api/athena/noticed')).json()
    expect(sn.items.find((i: any) => i.kind === 'sale_type')).toMatchObject({ data: { to: 'fixed', sold: 5, closed: 9 } })
    // a Banking buyer asking Athena: Skyline FM has completed Banking bookings, and one advertiser came back four more times
    const range = `from=${new Date(Date.now() - 86_400_000).toISOString()}&to=${new Date(Date.now() + 60 * 86_400_000).toISOString()}`
    const r = (await call(buyerB, 'GET', `/api/directory/products?rank=athena&sectors=Banking&${range}`)).json()
    const sky = (r.items ?? r).find((x: any) => x.brand === 'Skyline FM')
    expect(sky.why.proof).toMatchObject({ n: 5, buyers: 1, rebooked: 1, industry: 'Banking' })
  })

  test('Athena panel endpoints: market summary, product insight, ⌘K find with slips, feedback and unanswered questions for the team', async () => {
    const px = (await pool.query(`select placement_id from slots where id = $1`, [slotX])).rows[0].placement_id
    const sum = (await call(buyerA, 'GET', '/api/athena/summary?channel=radio')).json()
    expect(sum).toMatchObject({ products: 2, dates: 2, n: 0, low: null })
    const ins = (await call(buyerA, 'GET', `/api/athena/product/${px}`)).json()
    expect(ins).toMatchObject({ title: 'Skyline FM - Morning Markets', channel: 'radio', onSale: 1, next: { price: AED(3_500) }, sold: null })
    const found = (await call(buyerA, 'GET', `/api/athena/find?q=${encodeURIComponent('skylin')}`)).json()
    expect(found.outlets[0]).toMatchObject({ name: 'Skyline FM', channel: 'radio' })
    expect(found.companies).toEqual([]) // companies only for Nashr's team
    expect((await call(admin, 'GET', `/api/athena/find?q=${encodeURIComponent('gulf radi')}`)).json().companies[0]).toMatchObject({ name: 'Gulf Radio' })
    expect((await call(null, 'GET', '/api/athena/find?q=sky')).statusCode).toBe(401)
    await call(buyerA, 'POST', '/api/athena/feedback', { question: 'can i pay in instalments', unknown: true })
    await call(buyerA, 'POST', '/api/athena/feedback', { question: 'how do I pay?', answer: 'Only after…', helpful: false })
    const q = (await call(admin, 'GET', '/api/athena/noticed')).json().items.find((i: any) => i.kind === 'questions')
    expect(q.data.n).toBe(2); expect(q.data.samples.sort()).toEqual(['can i pay in instalments', 'how do I pay?'])
  })

  test('before release (PRELAUNCH=1) guests get only the Coming soon page: no data, no sitemap; signed-in people see everything', async () => {
    const range = `from=${new Date(Date.now() - 86_400_000).toISOString()}&to=${new Date(Date.now() + 30 * 86_400_000).toISOString()}`
    expect((await call(null, 'GET', '/api/launch')).json()).toEqual({ prelaunch: false, testing: false })
    process.env.PRELAUNCH = '1'
    try {
      expect((await call(null, 'GET', '/api/launch')).json()).toEqual({ prelaunch: true, testing: false })
      expect((await call(null, 'GET', `/api/slots/list?${range}&open=1&limit=3`)).statusCode).toBe(401)
      expect((await call(null, 'GET', '/api/sitemap.xml')).statusCode).toBe(404)
      expect((await call(buyerA, 'GET', `/api/slots/list?${range}&open=1&limit=3`)).statusCode).toBe(200)
      // the registration form on the Coming soon page still takes sign-ups
      expect((await call(null, 'POST', '/api/registrations', { side: 'buyer', name: 'Lina', company: 'Acme', email: 'lina@example.com', phone: '+971 50 000 0000', event: 'website' })).statusCode).toBe(200)
      // Nashr's team hears at once: an email to each staff member, with the person's details to follow up
      const mail = (await pool.query(`select o.to_email, o.subject, o.text_body from outbox o join users u on u.email = o.to_email where o.kind = 'registration.new' and u.role in ('admin', 'founder')`)).rows
      expect(mail.length).toBeGreaterThan(0)
      expect(mail[0].text_body).toContain('Lina from Acme, a buyer (website)')
      expect(mail[0].text_body).toContain('lina@example.com')
      // and the extra inboxes in REGISTRATION_EMAILS, each once
      process.env.REGISTRATION_EMAILS = 'owner.one@example.com, Owner.Two@example.com;owner.one@example.com'
      await call(null, 'POST', '/api/registrations', { side: 'media_outlet', name: 'Omar', company: 'Gulf FM', email: 'omar@example.com', phone: '0501234567' })
      delete process.env.REGISTRATION_EMAILS
      const extra = (await pool.query(`select to_email, text_body from outbox where kind = 'registration.new' and to_email like 'owner.%' order by to_email`)).rows
      expect(extra.map(r => r.to_email)).toEqual(['owner.one@example.com', 'owner.two@example.com'])
      expect(extra[0].text_body).toContain('Phone: 0501234567')
      // a request for access on the landing page reaches the same inboxes, with what is needed to approve it
      process.env.REGISTRATION_EMAILS = 'owner.one@example.com'
      expect((await call(null, 'POST', '/api/access-requests', { name: 'Layla', email: 'layla@bigco.ae', phone: '+971 50 111 2222', role: 'Marketing Director', company: 'Big Co', companyType: 'brand' })).statusCode).toBe(200)
      delete process.env.REGISTRATION_EMAILS
      const req = (await pool.query(`select subject, text_body from outbox where kind = 'access.requested' and to_email = 'owner.one@example.com'`)).rows
      expect(req).toHaveLength(1)
      expect(req[0].subject).toBe('New access request: Big Co')
      expect(req[0].text_body).toContain('layla@bigco.ae')
      expect(req[0].text_body).toContain('/access')
      // the landing page's form ("Let's talk") asks no role
      expect((await call(null, 'POST', '/api/access-requests', { name: 'Sami', email: 'sami@bigco.ae', phone: '+971 50 111 3333', company: 'Big Co', companyType: 'media_outlet' })).statusCode).toBe(200)
    } finally { delete process.env.PRELAUNCH }
    expect((await call(null, 'GET', `/api/slots/list?${range}&open=1&limit=3`)).statusCode).toBe(200)
  })
})

describe('the publisher and Nashr calendars: the same search, scoped', () => {
  test('a publisher sees only its own slots, in every status; Nashr sees everything; status filters and daily counts', async () => {
    const range = 'from=2026-11-09T00:00:00%2B04:00&to=2026-11-16T00:00:00%2B04:00'
    expect((await call(sellerX, 'POST', `/api/seller/slots/${slotX}/block`, { blocked: true })).statusCode).toBe(200)
    const mine = (await call(sellerX, 'GET', `/api/seller/slots/list?${range}`)).json()
    expect(mine.total).toBe(1)
    expect(mine.items[0]).toMatchObject({ id: slotX, status: 'blocked', outlet: 'Skyline FM', reservePrice: AED(4_000) })
    // a scope or company in the address is ignored: the session decides
    expect((await call(sellerX, 'GET', `/api/seller/slots/list?${range}&scope=admin&company=${sellerY.companyId}`)).json().total).toBe(1)
    expect((await call(sellerX, 'GET', `/api/seller/slots/list?${range}&st=open`)).json().total).toBe(0)
    expect((await call(sellerX, 'GET', `/api/seller/slots/days?${range}`)).json()).toMatchObject([{ slots: 1, onSale: 0, waiting: 0, booked: 0, off: 1 }])
    expect((await call(buyerA, 'GET', `/api/seller/slots/list?${range}`)).statusCode).toBe(403)

    const all = (await call(admin, 'GET', `/api/admin/slots/list?${range}`)).json()
    expect(all.total).toBe(2) // Skyline FM's blocked slot and Gulf Radio's open one
    expect(all.items.map((x: any) => x.company).sort()).toEqual(['Gulf Radio', 'Skyline FM'])
    expect((await call(admin, 'GET', `/api/admin/slots/list?${range}&st=blocked`)).json().items.map((x: any) => x.id)).toEqual([slotX])
    expect((await call(admin, 'GET', `/api/admin/slots/list?${range}&q=gulf%20radio`)).json().total).toBe(1) // the publisher's name is searchable
    expect((await call(admin, 'GET', `/api/admin/slots/days?${range}`)).json()[0]).toMatchObject({ slots: 2, onSale: 1, off: 1 })
    expect((await call(sellerX, 'GET', `/api/admin/slots/list?${range}`)).statusCode).toBe(403)
    // the buyer's calendar still hides the publisher's blocked slot
    expect((await call(buyerA, 'GET', `/api/slots/list?${range}`)).json().items.map((x: any) => x.id)).not.toContain(slotX)
  })
})

describe('quick sale: interest reaches the publisher, who accepts one buyer', () => {
  const kinds = async (who: Who) => (await call(who, 'GET', '/api/notifications')).json().items.map((n: any) => n.kind)

  test('the publisher is told, sees it in the inbox with the brief, accepts one buyer; the other is told', async () => {
    await pool.query(`update slots set sale_type = 'quick_sale' where id = $1`, [slotX])
    expect((await call(buyerA, 'POST', `/api/slots/${slotX}/interest`, { brief: briefFor(buyerA.companyId) })).statusCode).toBe(200)
    expect((await call(buyerA, 'POST', `/api/slots/${slotX}/interest`, { amount: AED(3_800), brief: briefFor(buyerA.companyId) })).statusCode).toBe(200) // a new offer replaces the first
    expect((await call(buyerB, 'POST', `/api/slots/${slotX}/interest`, { brief: briefFor(buyerB.companyId) })).statusCode).toBe(200)
    expect(await kinds(sellerX)).toContain('interest.received')
    const tasks = (await call(sellerX, 'GET', '/api/seller/inbox')).json()
    expect(tasks).toEqual([expect.objectContaining({ type: 'interest', slotId: slotX, interested: 2, amount: AED(3_800), buyer: null })])
    const panel = (await call(sellerX, 'GET', `/api/seller/slots/${slotX}`)).json()
    expect(panel.bids).toHaveLength(2)
    const a = panel.bids.find((b: any) => b.company === 'Northwind Fintech')
    expect(a).toMatchObject({ acceptable: true, amount: AED(3_800), brief: expect.objectContaining({ advertiser: BRIEF.advertiser }) })
    // someone else's slot cannot be used to accept
    expect((await call(sellerY, 'POST', `/api/seller/slots/${slotX}/accept-interest`, { bidId: a.id })).statusCode).toBe(404)
    const deal = (await call(sellerX, 'POST', `/api/seller/slots/${slotX}/accept-interest`, { bidId: a.id })).json()
    expect(deal).toMatchObject({ status: 'awaiting_payment' })
    expect((await pool.query(`select kind, amount from deals where id = $1`, [deal.id])).rows[0]).toEqual({ kind: 'quick_sale', amount: AED(3_800) })
    expect(await kinds(buyerA)).toContain('deal.awaiting_payment')
    expect(await kinds(buyerB)).toContain('interest.not_selected')
    expect((await call(sellerX, 'GET', '/api/seller/inbox')).json().filter((t: any) => t.type === 'interest')).toHaveLength(0)
  })

  test('unanswered interest lapses when bidding closes, and the buyer is told', async () => {
    await pool.query(`update slots set sale_type = 'quick_sale' where id = $1`, [slotX])
    await call(buyerA, 'POST', `/api/slots/${slotX}/interest`, { brief: briefFor(buyerA.companyId) })
    now = T('2026-11-04T04:00:00Z'); await sweep(now)
    buyerA.cookie = await signIn('sara@northwind.ae')
    expect(await kinds(buyerA)).toContain('interest.expired')
    sellerX.cookie = await signIn('sales@skyline.ae')
    expect((await call(sellerX, 'GET', '/api/seller/inbox')).json().filter((t: any) => t.type === 'interest')).toHaveLength(0)
    const bid = (await call(sellerX, 'GET', `/api/seller/slots/${slotX}`)).json().bids[0]
    expect(bid).toMatchObject({ status: 'not_selected', acceptable: false })
  })
})

describe('auto-bid: the system bids up to the cap, and says so', () => {
  const notes = async (who: Who) => (await call(who, 'GET', '/api/notifications')).json().items

  test('a maximum holds the lead in steps up to the cap; the challenger is told at once; passing the cap is announced', async () => {
    // A sets auto-bid with a cap of 6,000, bidding 3,500: the cap covers the 4,000 reserve, so the price starts there
    expect((await call(buyerA, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(3_500), maxAmount: AED(6_000), brief: briefFor(buyerA.companyId) })).json())
      .toMatchObject({ leading: true, topAmount: AED(4_000), yourMax: AED(6_000) })
    // B bids 4,200: A's auto-bid answers at once, one step above B
    const b1 = (await call(buyerB, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(4_200), brief: briefFor(buyerB.companyId) })).json()
    expect(b1).toMatchObject({ leading: false, beatenByAutoBid: true, topAmount: AED(4_326) })
    expect((await notes(buyerA)).map((n: any) => n.kind)).toContain('bid.auto_raised')
    expect((await call(buyerA, 'GET', `/api/slots/${slotX}`)).json()).toMatchObject({ youLead: true, topBid: AED(4_326), yourAutoMax: AED(6_000) })
    // B bids 5,900: A's auto-bid stops at the cap (6,000) and A is told the cap is reached
    expect((await call(buyerB, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(5_900) })).json()).toMatchObject({ leading: false, topAmount: AED(6_000) })
    expect((await notes(buyerA)).map((n: any) => n.kind)).toContain('bid.auto_cap')
    // A raises the cap without raising the visible bid
    expect((await call(buyerA, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(6_000), maxAmount: AED(8_000) })).json()).toMatchObject({ leading: true, topAmount: AED(6_000), yourMax: AED(8_000) })
    // B bids past the new cap: B leads and A hears its maximum was passed
    expect((await call(buyerB, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(8_500) })).json()).toMatchObject({ leading: true, topAmount: AED(8_500) })
    expect((await notes(buyerA)).find((n: any) => n.kind === 'bid.outbid').data).toMatchObject({ max: AED(8_000), top: AED(8_500) })
    expect((await call(buyerA, 'GET', `/api/slots/${slotX}`)).json()).toMatchObject({ youLead: false, yourAutoMax: AED(8_000) })
    // B's own bids never reveal A's maximum
    expect(JSON.stringify((await call(buyerB, 'GET', `/api/slots/${slotX}`)).json())).not.toContain(String(AED(8_000)))
  })
})

describe('add placement as Omar described it', () => {
  const outletOf = async (seller: Who) => (await pool.query(`select id from outlets where company_id = $1 limit 1`, [seller.companyId])).rows[0].id
  const base = { saleType: 'auction', days: [1, 2, 3, 4, 5], startingPrice: AED(2_000), creativeLeadHours: 48, closeLeadHours: 144 }

  test('buyers see what they get, the specs and the language; contact details are refused', async () => {
    const outletId = await outletOf(sellerX)
    expect((await call(sellerX, 'POST', '/api/seller/placements', { ...base, outletId, name: 'Drive', description: 'Call 050 123 4567' })).json().error).toMatch('Emails and phone numbers')
    const r = (await call(sellerX, 'POST', '/api/seller/placements', { ...base, outletId, name: 'Drive', startsAt: '07:00', endsAt: '09:00', format: 'spots',
      description: 'A 30-second spot.', specs: 'MP3, 30 seconds', language: 'arabic', listFrom: '2026-11-08', listDays: 14 })).json()
    expect(r.slots).toBeGreaterThan(0)
    const slot = (await pool.query(`select s.id from slots s where s.placement_id = $1 order by starts_at limit 1`, [r.id])).rows[0].id
    expect((await call(buyerA, 'GET', `/api/slots/${slot}`)).json().details).toEqual({ description: 'A 30-second spot.', specs: 'MP3, 30 seconds', language: 'arabic', unit: 'day', notAccepted: [] })
  })

  test('a week-long placement makes one slot a week that runs seven days', async () => {
    const r = (await call(sellerX, 'POST', '/api/seller/placements', { ...base, outletId: await outletOf(sellerX), name: 'Banner week', days: [1], unit: 'week',
      listFrom: '2026-11-08', listDays: 28 })).json()
    const slots = (await pool.query(`select starts_at, ends_at, label from slots where placement_id = $1 order by starts_at`, [r.id])).rows
    expect(slots.length).toBe(r.slots)
    expect(slots.length).toBeGreaterThanOrEqual(2)
    expect(slots.every((s: any) => s.ends_at - s.starts_at === 7 * 86_400_000 && s.label === 'Full week')).toBe(true)
    expect((await call(sellerX, 'POST', '/api/seller/placements', { ...base, outletId: await outletOf(sellerX), name: 'Bad', days: [1, 2], unit: 'week' })).json().error).toMatch('one day')
  })

  test('"keep it on sale" tops itself up to the horizon every day; "I list weeks myself" does not', async () => {
    const outletId = await outletOf(sellerX)
    const rolling = (await call(sellerX, 'POST', '/api/seller/placements', { ...base, outletId, name: 'Rolling', days: [1, 2, 3, 4, 5, 6, 7], listing: 'rolling', horizonWeeks: 4, listFrom: '2026-11-01', listDays: 28 })).json().id
    const manual = (await call(sellerX, 'POST', '/api/seller/placements', { ...base, outletId, name: 'Manual', days: [1, 2, 3, 4, 5, 6, 7], listing: 'manual', listFrom: '2026-11-01', listDays: 28 })).json().id
    const last = async (id: string) => (await pool.query(`select max(air_date)::text d from slots where placement_id = $1`, [id])).rows[0].d
    expect(await last(rolling)).toBe('2026-11-28')
    now = T('2026-11-10T08:00:00Z'); await sweep(now)
    expect(await last(rolling)).toBe('2026-12-07') // nine days later, still four weeks ahead
    expect(await last(manual)).toBe('2026-11-28')
    await sweep(now) // nothing more to add on the same day
    expect(await last(rolling)).toBe('2026-12-07')
  })

  test('competitive separation warns the publisher when the same industry is booked that day', async () => {
    await pool.query(`update placements set separation = true where id = (select placement_id from slots where id = $1)`, [slotX])
    const twin = (await pool.query(`insert into slots (placement_id, air_date, kind, label, starts_at, ends_at, sale_type, starting_price, buy_now_price, auto_accept, currency, closes_at, creative_due_at, listed_at)
      select placement_id, air_date, kind, 'Break 9', starts_at + interval '1 hour', ends_at + interval '1 hour', sale_type, starting_price, buy_now_price, false, currency, closes_at, creative_due_at, listed_at
      from slots where id = $1 returning id`, [slotX])).rows[0].id
    const first = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    await call(sellerX, 'POST', `/api/seller/deals/${first}/accept`)
    const second = (await call(buyerB, 'POST', `/api/slots/${twin}/buy-now`, { brief: briefFor(buyerB.companyId) })).json().id
    expect((await call(sellerX, 'GET', `/api/seller/deals/${second}`)).json().separation).toEqual({ industry: BRIEF.industry, count: 1 })
  })
})

describe('fixed price, book now', () => {
  const fixedSlot = async (autoAccept = false) => {
    const outletId = (await pool.query(`select id from outlets where company_id = $1 limit 1`, [sellerX.companyId])).rows[0].id
    const r = (await call(sellerX, 'POST', '/api/seller/placements', { outletId, name: 'Fixed spot', saleType: 'fixed', days: [1, 2, 3, 4, 5], startsAt: '12:00', endsAt: '13:00',
      startingPrice: AED(2_500), autoAccept, creativeLeadHours: 48, closeLeadHours: 144, listFrom: '2026-11-08', listDays: 14 })).json()
    return (await pool.query(`select id from slots where placement_id = $1 order by starts_at limit 1`, [r.id])).rows[0].id as string
  }

  test('the first buyer takes it off sale; the publisher confirms; a decline puts it back on sale', async () => {
    const slot = await fixedSlot()
    const d = (await call(buyerA, 'POST', `/api/slots/${slot}/book`, { brief: briefFor(buyerA.companyId) })).json()
    expect(d).toMatchObject({ status: 'awaiting_publisher' })
    expect((await call(buyerB, 'POST', `/api/slots/${slot}/book`, { brief: briefFor(buyerB.companyId) })).json().error).toMatch('just booked')
    expect((await call(buyerB, 'GET', `/api/slots/${slot}`)).json().available).toBe(false)
    expect((await call(sellerX, 'GET', '/api/seller/inbox')).json()).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'decide', kind: 'fixed', amount: AED(2_500) })]))
    await call(sellerX, 'POST', `/api/seller/deals/${d.id}/decline`, { reason: 'Programme moved' })
    expect((await call(buyerB, 'GET', `/api/slots/${slot}`)).json()).toMatchObject({ available: true, saleType: 'fixed' })
    expect((await call(buyerB, 'POST', `/api/slots/${slot}/book`, { brief: briefFor(buyerB.companyId) })).json()).toMatchObject({ status: 'awaiting_publisher' })
  })

  test('with automatic confirmation the buyer is asked to pay at once; auctions-only prices are refused', async () => {
    const slot = await fixedSlot(true)
    expect((await call(buyerA, 'POST', `/api/slots/${slot}/book`, { brief: briefFor(buyerA.companyId) })).json()).toMatchObject({ status: 'accepted_pay_now' })
    const outletId = (await pool.query(`select id from outlets where company_id = $1 limit 1`, [sellerX.companyId])).rows[0].id
    expect((await call(sellerX, 'POST', '/api/seller/placements', { outletId, name: 'Bad', saleType: 'fixed', days: [1], startingPrice: AED(100), reservePrice: AED(200),
      creativeLeadHours: 48, closeLeadHours: 144 })).json().error).toMatch('auctions only')
    expect((await call(buyerA, 'POST', `/api/slots/${slotX}/book`, { brief: briefFor(buyerA.companyId) })).json().error).toMatch('fixed price')
  })
})

describe('business profiles both ways, never contact details', () => {
  test('the publisher sees the buyer before deciding, and the buyer sees the publisher before booking', async () => {
    expect((await call(buyerA, 'PUT', '/api/company/profile', { industry: 'Banking', about: 'Call us on 050 123 4567' })).json().error).toMatch('Emails and phone numbers')
    expect((await call(buyerA, 'PUT', '/api/company/profile', { industry: 'Banking', website: 'https://northwind.ae', about: 'Business banking for growing companies.' })).json())
      .toMatchObject({ name: 'Northwind Fintech', type: 'brand', industry: 'Banking', verified: true })
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    const seen = (await call(sellerX, 'GET', `/api/seller/deals/${deal}`)).json().buyerProfile
    expect(seen).toMatchObject({ name: 'Northwind Fintech', industry: 'Banking', about: 'Business banking for growing companies.', record: { completed: 0 } })
    const bidder = (await call(sellerX, 'GET', `/api/seller/slots/${slotX}`)).json().bids[0].profile
    expect(bidder.name).toBe('Northwind Fintech')
    const pub = (await call(buyerB, 'GET', `/api/slots/${slotX}`)).json().publisher
    expect(pub).toMatchObject({ name: 'Skyline FM', type: 'publisher', outlets: ['Skyline FM'] })
    // no emails, phones or people anywhere in either profile
    for (const p of [seen, bidder, pub]) expect(JSON.stringify(p)).not.toMatch(/@|\+971|sara|ali|email|phone/i)
  })
})

describe('audiences: buyers pick who they want to reach', () => {
  test('a placement reaches its own audiences, else its outlet\'s; SQL and the shared rule agree', async () => {
    const outletX = (await pool.query(`select o.id from outlets o where o.company_id = $1 limit 1`, [sellerX.companyId])).rows[0].id
    expect((await call(sellerX, 'PUT', `/api/seller/outlets/${outletX}`, { audiences: ['commuters', 'executives'], reach: 150_000 })).statusCode).toBe(200)
    expect((await call(sellerX, 'PUT', `/api/seller/outlets/${outletX}`, { audiences: ['not_a_real_audience'] })).statusCode).toBe(400)
    const outletY = (await pool.query(`select o.id from outlets o where o.company_id = $1 limit 1`, [sellerY.companyId])).rows[0].id
    await pool.query(`update outlets set audiences = '{students}' where id = $1`, [outletY])
    await pool.query(`update placements set audiences = '{parents}' where outlet_id = $1`, [outletY]) // the placement's own list wins
    const range = 'from=2026-11-09T00:00:00%2B04:00&to=2026-11-16T00:00:00%2B04:00'
    const all = (await call(buyerA, 'GET', `/api/slots?${range}`)).json()
    for (const [aud, expectOutlet] of [['commuters', 'Skyline FM'], ['parents', 'Gulf Radio'], ['students', null]] as const) {
      const sql = (await call(buyerA, 'GET', `/api/slots?${range}&aud=${aud}`)).json()
      expect(sql.map((s: any) => s.id).sort()).toEqual(all.filter((s: any) => matches({ audiences: [aud] }, s)).map((s: any) => s.id).sort())
      if (expectOutlet) expect(new Set(sql.map((s: any) => s.outlet))).toEqual(new Set([expectOutlet]))
      else expect(sql).toHaveLength(0)
    }
    // a saved search can carry audiences too
    expect((await call(buyerA, 'POST', '/api/searches', { name: 'Drivers', filter: { audiences: ['commuters'] } })).statusCode).toBe(200)
  })
})

describe('brand safety and regulated disclaimers', () => {
  test('a blocked industry or advertiser is refused before any bid; buyers can see what an outlet does not accept', async () => {
    const outletX = (await pool.query(`select id from outlets where company_id = $1 limit 1`, [sellerX.companyId])).rows[0].id
    await call(sellerX, 'PUT', `/api/seller/outlets/${outletX}`, { blockedIndustries: ['Crypto & trading'], blockedAdvertisers: ['Rival Bank'] })
    expect((await call(buyerA, 'GET', `/api/slots/${slotX}`)).json().details.notAccepted).toEqual(['Crypto & trading'])
    const crypto = { ...briefFor(buyerA.companyId), industry: 'Crypto & trading' }
    expect((await call(buyerA, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(3_500), brief: crypto })).json().error).toMatch('does not accept Crypto & trading')
    expect((await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: { ...briefFor(buyerA.companyId), advertiser: 'RIVAL-bank UAE' } })).json().error).toMatch('does not run ads for this advertiser')
    expect((await call(buyerA, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(3_500), brief: briefFor(buyerA.companyId) })).statusCode).toBe(200)
  })

  test('a required disclaimer reaches the publisher and must be confirmed in the proof', async () => {
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: { ...briefFor(buyerA.companyId), disclaimer: 'Licensed by the Central Bank of the UAE' } })).json().id
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/accept`)
    await call(buyerA, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_4242' })
    const detail = (await call(sellerX, 'GET', `/api/seller/deals/${deal}/detail`)).json()
    expect(detail.proofChecklist.map((i: any) => i.key)).toContain('disclaimer')
    await pool.query(`update slots set starts_at = $2, ends_at = $2 where id = $1`, [slotX, new Date(now.getTime() - 3_600_000)])
    const items = { as_run_log: 'Aired 07:15', audio_clip: 'clip.mp3' }
    expect((await call(sellerX, 'POST', `/api/seller/deals/${deal}/proof`, { items })).json().error).toMatch('disclaimer')
    expect((await call(sellerX, 'POST', `/api/seller/deals/${deal}/proof`, { items: { ...items, disclaimer: 'Read at the end of the spot' } })).statusCode).toBe(200)
  })
})

describe('results, sales insights and public proof', () => {
  test('a buyer sees spend, airings, proof and reach; a publisher sees sell-through; public figures stay hidden until meaningful', async () => {
    const outletX = (await pool.query(`select id from outlets where company_id = $1 limit 1`, [sellerX.companyId])).rows[0].id
    await call(sellerX, 'PUT', `/api/seller/outlets/${outletX}`, { reach: 200_000 })
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/accept`)
    await call(buyerA, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_4242' })
    let r = (await call(buyerA, 'GET', '/api/buyer/results')).json()
    expect(r.totals).toMatchObject({ bookings: 1, spend: AED(5_500), aired: 0, reach: 0, cpm: null })
    await pool.query(`update slots set starts_at = $2, ends_at = $2 where id = $1`, [slotX, new Date(now.getTime() - 3_600_000)])
    r = (await call(buyerA, 'GET', '/api/buyer/results')).json()
    expect(r.totals).toMatchObject({ aired: 1, reach: 200_000, cpm: Math.round(AED(5_500) / 200_000 * 1000) })
    expect(r.byChannel).toEqual([{ channel: 'radio', bookings: 1, spend: AED(5_500), reach: 200_000 }])
    expect((await call(buyerB, 'GET', '/api/buyer/results')).json().items).toHaveLength(0) // only your own
    // the publisher, once bidding has closed on its slots
    now = T('2026-11-05T00:00:00Z'); sellerX.cookie = await signIn('sales@skyline.ae')
    const i = (await call(sellerX, 'GET', '/api/seller/insights')).json()
    expect(i.totals).toMatchObject({ slots: expect.any(Number), sold: 1 })
    expect(i.totals.uplift).toBeGreaterThan(0) // sold at the buy-now price, above the starting price
    // the landing page: below the thresholds nothing is shown
    expect((await call(null, 'GET', '/api/public/stats')).json()).toMatchObject({ completed: null, booked: null })
  })
})

describe('account self-service', () => {
  test('forgot password: same answer for anyone; Nashr issues a one-day link; it works once and signs out everywhere', async () => {
    expect((await call(null, 'POST', '/api/auth/forgot', { email: 'nobody@nowhere.ae' })).json()).toEqual({ ok: true, by: 'team' }) // the same answer for every address; 'team' until email is set up
    expect((await call(null, 'POST', '/api/auth/forgot', { email: 'sara@northwind.ae' })).json()).toEqual({ ok: true, by: 'team' })
    const user = (await pool.query(`select id from users where email = 'sara@northwind.ae'`)).rows[0].id
    const acct = (await call(admin, 'GET', `/api/admin/companies/${buyerA.companyId}`)).json()
    expect(acct.users.find((u: any) => u.id === user).resetRequested).toBe(true)
    expect((await call(buyerB, 'POST', `/api/admin/users/${user}/reset-link`)).statusCode).toBe(403)
    const staffUser = (await pool.query(`select id from users where email = 'ops@nashr.ae'`)).rows[0].id
    expect((await call(admin, 'POST', `/api/admin/users/${staffUser}/reset-link`)).json().error).toMatch('buyer or publisher')
    const token = (await call(admin, 'POST', `/api/admin/users/${user}/reset-link`)).json().link.split('#')[1]
    expect((await call(null, 'POST', '/api/auth/reset', { token, password: 'short' })).json().error).toMatch('12 characters')
    expect((await call(null, 'POST', '/api/auth/reset', { token, password: 'a brand new long password' })).statusCode).toBe(200)
    expect((await call(buyerA, 'GET', '/api/me')).statusCode).toBe(401) // the old session is gone
    expect((await call(null, 'POST', '/api/auth/reset', { token, password: 'another new long password' })).json().error).toMatch('expired')
    expect((await call(null, 'POST', '/api/auth/login', { email: 'sara@northwind.ae', password: 'a brand new long password' })).statusCode).toBe(200)
  })

  test('change password needs the current one; email choices are saved; view-as cannot change anything', async () => {
    expect((await call(buyerA, 'PUT', '/api/me/password', { current: 'wrong password!!', password: 'a brand new long password' })).json().error).toMatch('current password')
    expect((await call(buyerA, 'PUT', '/api/me/password', { current: PASS, password: 'a brand new long password' })).statusCode).toBe(200)
    expect((await call(buyerA, 'GET', '/api/me')).statusCode).toBe(200) // this session stays
    expect((await call(buyerA, 'PUT', '/api/me/account', { name: 'Sara A.', emails: { bids: true, alerts: false, messages: true, news: false } })).statusCode).toBe(200)
    expect((await call(buyerA, 'GET', '/api/me/account')).json()).toMatchObject({ name: 'Sara A.', emails: { alerts: false } })
  })
})

describe('Nashr steps in: interventions, voided bids, chargebacks', () => {
  const paidDeal = async () => {
    const d = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    await call(sellerX, 'POST', `/api/seller/deals/${d}/accept`)
    await call(buyerA, 'POST', `/api/deals/${d}/pay`, { paymentMethod: 'pm_card_4242' })
    return d as string
  }
  const status = async (d: string) => (await pool.query(`select status from deals where id = $1`, [d])).rows[0].status

  test('a reason is required; refund in full puts an unaired slot back on sale and both sides are told', async () => {
    const d = await paidDeal()
    expect((await call(admin, 'POST', `/api/admin/deals/${d}/intervene`, { action: 'refund', reason: 'x' })).json().error).toMatch('reason')
    expect((await call(buyerA, 'POST', `/api/admin/deals/${d}/intervene`, { action: 'refund', reason: 'Publisher off air that day' })).statusCode).toBe(403)
    expect((await call(admin, 'POST', `/api/admin/deals/${d}/intervene`, { action: 'cancel', reason: 'Publisher off air that day' })).json().error).toMatch('not possible')
    expect((await call(admin, 'POST', `/api/admin/deals/${d}/intervene`, { action: 'refund', reason: 'Publisher off air that day' })).json()).toEqual({ status: 'refunded' })
    expect((await pool.query(`select count(*)::int n from money_ops where deal_id = $1 and kind = 'refund'`, [d])).rows[0].n).toBe(1)
    expect((await pool.query(`select status from slots where id = $1`, [slotX])).rows[0].status).toBe('open')
    const told = (await pool.query(`select company_id from notifications where kind = 'deal.nashr_action' and deal_id = $1`, [d])).rows.map(r => r.company_id).sort()
    expect(told).toEqual([buyerA.companyId, sellerX.companyId].sort())
  })

  test('release pays the publisher; cancel before payment frees the slot', async () => {
    const d = await paidDeal()
    expect((await call(admin, 'POST', `/api/admin/deals/${d}/intervene`, { action: 'release', reason: 'Proof confirmed by phone with both sides' })).json()).toEqual({ status: 'released' })
    expect((await pool.query(`select count(*)::int n from money_ops where deal_id = $1 and kind = 'transfer'`, [d])).rows[0].n).toBe(1)
    const slot2 = (await pool.query(`select id from slots where status = 'open' and id <> $1 and placement_id = (select placement_id from slots where id = $1) and kind = 'single' limit 1`, [slotX])).rows[0]?.id
    if (slot2) {
      const r = (await call(buyerB, 'POST', `/api/slots/${slot2}/buy-now`, { brief: briefFor(buyerB.companyId) })).json().id
      await call(sellerX, 'POST', `/api/seller/deals/${r}/accept`)
      expect((await call(admin, 'POST', `/api/admin/deals/${r}/intervene`, { action: 'cancel', reason: 'Buyer asked Nashr to cancel' })).json()).toEqual({ status: 'cancelled' })
    }
  })

  test('voiding a bid works the auction out again from the bids that remain', async () => {
    await call(buyerA, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(3_600), maxAmount: AED(5_000), brief: briefFor(buyerA.companyId) })
    await call(buyerB, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(4_200), brief: briefFor(buyerB.companyId) })
    let s = (await call(admin, 'GET', `/api/admin/slots/${slotX}`)).json()
    expect(s.topAmount).toBe(AED(4_326))
    const bBid = s.bids.find((b: any) => b.buyer === 'Al Futtaim').id
    expect((await call(admin, 'POST', `/api/admin/bids/${bBid}/void`, { reason: 'Placed by mistake, buyer called' })).statusCode).toBe(200)
    s = (await call(admin, 'GET', `/api/admin/slots/${slotX}`)).json()
    expect(s.topAmount).toBe(AED(4_000)) // nobody else is bidding: A's own bid, lifted to the reserve its maximum covers
    expect((await call(buyerA, 'GET', `/api/slots/${slotX}`)).json()).toMatchObject({ youLead: true, topBid: AED(4_000) })
    expect((await pool.query(`select 1 from notifications where company_id = $1 and kind = 'bid.voided'`, [buyerB.companyId])).rowCount).toBe(1)
  })

  test('a chargeback puts a held deal in front of Nashr as a dispute', async () => {
    const d = await paidDeal()
    const charge = (await pool.query(`select provider_id from money_ops where deal_id = $1 and kind = 'charge' and status = 'succeeded'`, [d])).rows[0].provider_id
    await handleProviderEvent({ id: 'evt_cb_1', type: 'charge.dispute.created', data: { id: charge } }, now)
    expect(await status(d)).toBe('disputed')
    expect((await pool.query(`select 1 from notifications where kind = 'chargeback.opened' and deal_id = $1`, [d])).rowCount).toBeGreaterThan(0)
  })

  test('a chargeback takes the money out of the books at once; nothing is refunded or released until the bank decides', async () => {
    const d = await paidDeal()
    const charge = (await pool.query(`select provider_id, amount from money_ops where deal_id = $1 and kind = 'charge' and status = 'succeeded'`, [d])).rows[0]
    const held = Number((await pool.query(`select coalesce(sum(case when credit = 'held' then amount else -amount end), 0)::bigint n from ledger_entries where deal_id = $1 and (debit = 'held' or credit = 'held')`, [d])).rows[0].n)
    const fee = AED(55)
    provider.chargeback('AED', held + fee) // the provider takes the payment back and charges its dispute fee
    await handleProviderEvent({ id: 'evt_cb_2', type: 'charge.dispute.created', data: { id: charge.provider_id, amount: held, fee, dispute: 'dp_1' } }, now)
    await handleProviderEvent({ id: 'evt_cb_2b', type: 'charge.dispute.created', data: { id: charge.provider_id, amount: held, fee, dispute: 'dp_1' } }, now) // sent again
    expect((await reconcile(provider, 'AED')).ok).toBe(true)
    expect((await call(admin, 'POST', `/api/admin/deals/${d}/dispute`, { outcome: 'refund', reason: 'Refund the buyer now' })).json().error).toMatch('chargeback')
    expect((await call(admin, 'POST', `/api/admin/deals/${d}/intervene`, { action: 'release', reason: 'Pay the publisher anyway' })).json().error).toMatch('chargeback')
    // the bank sides with the buyer: the booking ends refunded, with no second refund
    await handleProviderEvent({ id: 'evt_cb_3', type: 'charge.dispute.closed', data: { id: charge.provider_id, status: 'lost' } }, now)
    expect(await status(d)).toBe('refunded')
    expect((await pool.query(`select count(*)::int n from money_ops where deal_id = $1 and kind = 'refund'`, [d])).rows[0].n).toBe(0)
    expect((await reconcile(provider, 'AED')).ok).toBe(true)
  })

  test('Nashr wins the chargeback: the money comes back and the dispute is decided as usual', async () => {
    const d = await paidDeal()
    const charge = (await pool.query(`select provider_id from money_ops where deal_id = $1 and kind = 'charge' and status = 'succeeded'`, [d])).rows[0]
    const held = Number((await pool.query(`select coalesce(sum(case when credit = 'held' then amount else -amount end), 0)::bigint n from ledger_entries where deal_id = $1 and (debit = 'held' or credit = 'held')`, [d])).rows[0].n)
    provider.chargeback('AED', held)
    await handleProviderEvent({ id: 'evt_cb_4', type: 'charge.dispute.created', data: { id: charge.provider_id, amount: held } }, now)
    provider.chargeback('AED', -held) // the bank returns it
    await handleProviderEvent({ id: 'evt_cb_5', type: 'charge.dispute.closed', data: { id: charge.provider_id, status: 'won' } }, now)
    expect((await reconcile(provider, 'AED')).ok).toBe(true)
    expect((await call(admin, 'POST', `/api/admin/deals/${d}/dispute`, { outcome: 'release', reason: 'The ad ran as booked' })).json()).toMatchObject({ status: 'released' })
  })
})

describe('help and Contact Nashr', () => {
  test('the help page reads the live rules', async () => {
    expect((await call(null, 'GET', '/api/help/rules')).json()).toMatchObject({ seller_window_hours: expect.any(Number), payment_window_hours: expect.any(Number) })
  })

  test('a question reaches staff; the answer reaches the company; nobody else sees it', async () => {
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    expect((await call(buyerA, 'POST', '/api/support', { topic: 'booking', message: 'short' })).json().error).toMatch('more')
    expect((await call(buyerB, 'POST', '/api/support', { topic: 'booking', dealId: deal, message: 'Not my booking but asking anyway' })).statusCode).toBe(404) // another company's booking looks like no booking
    const r = (await call(buyerA, 'POST', '/api/support', { topic: 'booking', dealId: deal, message: 'Can the publisher move this to the evening break?' })).json()
    expect(r).toMatchObject({ status: 'open', dealId: deal })
    expect((await pool.query(`select count(*)::int n from notifications where kind = 'support.new'`)).rows[0].n).toBeGreaterThan(0)
    expect((await call(buyerB, 'GET', '/api/support')).json()).toEqual([])
    expect((await call(buyerA, 'GET', '/api/admin/support')).statusCode).toBe(403)
    expect((await call(admin, 'GET', '/api/admin/support?status=open')).json()).toEqual([expect.objectContaining({ id: r.id, company: 'Northwind Fintech' })])
    expect((await call(admin, 'POST', `/api/admin/support/${r.id}/reply`, { reply: 'Yes, ask them in Messages; we have told them too.' })).json()).toMatchObject({ status: 'answered' })
    expect((await call(buyerA, 'GET', '/api/support')).json()[0]).toMatchObject({ status: 'answered', reply: expect.stringContaining('Messages') })
    expect((await pool.query(`select count(*)::int n from notifications where company_id = $1 and kind = 'support.replied'`, [buyerA.companyId])).rows[0].n).toBe(1)
  })
})

describe('two-step sign-in for buyers and publishers', () => {
  const code = (secret: string, at = now) => totp(secret, at)
  test('turn it on with a code; signing in then needs one, each code once; off needs password and code', async () => {
    const start = (await call(buyerA, 'POST', '/api/me/two-step/start')).json()
    expect(start.uri).toMatch(/^otpauth:\/\/totp\/Nashr%3Asara%40northwind\.ae\?secret=[A-Z2-7]{20}&issuer=Nashr/)
    expect((await call(buyerA, 'POST', '/api/me/two-step/confirm', { code: '000000' })).json().error).toMatch('not right')
    expect((await call(buyerA, 'POST', '/api/me/two-step/confirm', { code: code(start.secret) })).statusCode).toBe(200)
    expect((await call(buyerA, 'GET', '/api/me/account')).json().twoStep).toMatchObject({ on: true })
    expect((await call(null, 'POST', '/api/auth/login', { email: 'sara@northwind.ae', password: PASS })).json().error).toMatch('authenticator')
    const next = { email: 'sara@northwind.ae', password: PASS, totpCode: code(start.secret, new Date(now.getTime() + 30_000)) } // the confirming code is spent
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: next })).statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: next })).json().error).toMatch('authenticator') // each code signs in once
    expect((await call(buyerA, 'POST', '/api/me/two-step/off', { password: 'wrong password!!', code: code(start.secret) })).json().error).toMatch('password')
  })

  test('forgot password with two-step on: reset at once with email, a fresh code and a new password; same answer for any failure', async () => {
    const { secret } = (await call(buyerA, 'POST', '/api/me/two-step/start')).json()
    await call(buyerA, 'POST', '/api/me/two-step/confirm', { code: code(secret) })
    const fresh = code(secret, new Date(now.getTime() + 30_000))
    const wrongEmail = (await call(null, 'POST', '/api/auth/reset-with-code', { email: 'nobody@northwind.ae', code: fresh, password: 'a brand new long password' })).json().error
    const wrongCode = (await call(null, 'POST', '/api/auth/reset-with-code', { email: 'sara@northwind.ae', code: '000000', password: 'a brand new long password' })).json().error
    expect(wrongEmail).toBe(wrongCode)                                              // nothing learned about who has an account
    expect((await call(null, 'POST', '/api/auth/reset-with-code', { email: 'sara@northwind.ae', code: fresh, password: 'a brand new long password' })).statusCode).toBe(200)
    expect((await call(buyerA, 'GET', '/api/me')).statusCode).toBe(401)              // signed out everywhere
    expect((await call(null, 'POST', '/api/auth/reset-with-code', { email: 'sara@northwind.ae', code: fresh, password: 'another long password!!' })).statusCode).toBe(400) // a code works once
    expect((await pool.query(`select count(*)::int n from notifications where kind = 'access.password_reset_self' and company_id = $1`, [buyerA.companyId])).rows[0].n).toBe(1)
    // wrong codes count towards the sign-in lock, so the code cannot be guessed over time (security review)
    const failed = `select count(*)::int n from login_events where lower(email) = 'sara@northwind.ae' and not success and reason = $1`
    expect((await pool.query(failed, ['code'])).rows[0].n).toBe(2)
    await pool.query(`insert into login_events (at, email, success, reason) select l.at, l.email, false, 'code' from login_events l cross join generate_series(1, 9) g
      where lower(l.email) = 'sara@northwind.ae' and l.reason = 'code' and not l.success limit 9`)
    expect((await call(null, 'POST', '/api/auth/reset-with-code', { email: 'sara@northwind.ae', code: '123456', password: 'another long password!!' })).json().error).toBe(wrongCode)
    expect((await pool.query(failed, ['locked'])).rows[0].n).toBe(1)
  })

  test('with the founder\'s setting on, paying and connecting payouts need it; Nashr can turn it off for a lost phone', async () => {
    await pool.query(`insert into settings (key, value, valid_from, changed_by) values ('two_step_for_money', 'true', '2000-01-03', 'test')`)
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/accept`)
    expect((await call(buyerA, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_4242' })).json().error).toMatch('two-step')
    // with a payment provider, money goes out for real, so two-step comes first (in test mode it is not asked: no money moves)
    process.env.STRIPE_SECRET_KEY = 'sk_test_x'
    try { expect((await call(sellerX, 'POST', '/api/seller/payouts/connect', {})).json().error).toMatch('two-step') } finally { delete process.env.STRIPE_SECRET_KEY }
    const { secret } = (await call(buyerA, 'POST', '/api/me/two-step/start')).json()
    await call(buyerA, 'POST', '/api/me/two-step/confirm', { code: code(secret) })
    expect((await call(buyerA, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_4242' })).statusCode).toBe(200)
    const user = (await pool.query(`select id from users where email = 'sara@northwind.ae'`)).rows[0].id
    expect((await call(admin, 'POST', `/api/admin/users/${user}/two-step-reset`, { reason: 'x' })).json().error).toMatch('why')
    expect((await call(admin, 'POST', `/api/admin/users/${user}/two-step-reset`, { reason: 'Lost phone, identity checked by call' })).statusCode).toBe(200)
    expect((await call(buyerA, 'GET', '/api/me')).statusCode).toBe(401) // signed out everywhere
    expect((await pool.query(`select count(*)::int n from notifications where kind = 'access.two_step_reset' and company_id = $1`, [buyerA.companyId])).rows[0].n).toBe(1)
  })
})

describe('pre-launch review fixes', () => {
  test('a reset link only for someone who asked; their company is told', async () => {
    const user = (await pool.query(`select id from users where email = 'sara@northwind.ae'`)).rows[0].id
    expect((await call(admin, 'POST', `/api/admin/users/${user}/reset-link`)).json().error).toMatch('has not asked')
    await call(null, 'POST', '/api/auth/forgot', { email: 'sara@northwind.ae' })
    expect((await call(admin, 'POST', `/api/admin/users/${user}/reset-link`)).json().link).toMatch(/^\/reset#/)
    expect((await pool.query(`select count(*)::int n from notifications where company_id = $1 and kind = 'access.reset_issued'`, [buyerA.companyId])).rows[0].n).toBe(1)
  })

  test('no contact details in an address or a website, including chat links', async () => {
    expect((await call(buyerA, 'PUT', '/api/buyer/company', { trn: '', address: 'Gate Building, call 050 123 4567' })).json().error).toMatch('address')
    expect((await call(buyerA, 'PUT', '/api/company/profile', { website: 'https://wa.me/971501234567' })).json().error).toMatch('not allowed')
    expect((await call(buyerA, 'PUT', '/api/company/profile', { website: 'https://northwind.ae' })).statusCode).toBe(200)
  })

  test('CSV cells that a spreadsheet would run as a formula are made inert, tabs and returns included', async () => {
    const { sendCsv } = await import('./csv.js')
    const reply: any = { header: () => reply }
    const body = sendCsv(reply, 'x', ['a'], [['\t=1+1'], ['=cmd'], ['plain']])
    expect(body).toContain(`"'\t=1+1"`); expect(body).toContain(`"'=cmd"`); expect(body).toContain('"plain"')
  })
})

describe('users and tracking for Nashr', () => {
  test('attempt limits are shared by every copy of the API', async () => {
    // two copies of the server behind one load balancer: the sixth access request from one address is refused, whichever copy gets it
    const other = buildApp({ provider, clock: () => now })
    const ask = (a: typeof app, i: number) => a.inject({ method: 'POST', url: '/api/access-requests', remoteAddress: '10.9.9.9',
      payload: { name: 'X', email: `x${i}@shared.ae`, phone: '+971500000000', role: 'Manager', company: `Shared ${i}`, companyType: 'brand' } })
    const codes = [] as number[]
    for (let i = 0; i < 6; i++) codes.push((await ask(i % 2 ? other : app, i)).statusCode)
    expect(codes.slice(0, 5).every(c => c !== 429)).toBe(true)
    expect(codes[5]).toBe(429)
    // a minute later the window has passed
    now = new Date(now.getTime() + 61_000)
    expect((await ask(other, 7)).statusCode).not.toBe(429)
  })

  test('every sign-in attempt is recorded; ten failures lock the account for 15 minutes', async () => {
    // guesses spread over ten addresses (the per-address limits never trip): the account itself locks
    const from = (n: number, password: string) => app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: `10.0.0.${n}`, payload: { email: 'ali@alfuttaim.ae', password } })
    for (let i = 1; i <= 10; i++) expect((await from(i, 'wrong password ' + i)).statusCode).toBe(400)
    const locked = await from(11, PASS) // even the right password waits
    expect([locked.statusCode, locked.json().error]).toEqual([429, expect.stringMatching('15 minutes')])
    const sec = (await call(admin, 'GET', '/api/admin/security')).json()
    expect(sec.locked).toEqual([expect.objectContaining({ email: 'ali@alfuttaim.ae', failures: 10 })])
    expect(sec.failed_24h).toBeGreaterThanOrEqual(10)
  })

  test('find users, see one user\'s sessions, sign-ins and actions, sign them out everywhere, add a colleague', async () => {
    const list = (await call(admin, 'GET', '/api/admin/users?q=northwind')).json()
    expect(list.items.map((u: any) => u.email)).toContain('sara@northwind.ae')
    expect((await call(buyerA, 'GET', '/api/admin/users')).statusCode).toBe(403)
    const sara = list.items.find((u: any) => u.email === 'sara@northwind.ae')
    const one = (await call(admin, 'GET', `/api/admin/users/${sara.id}`)).json()
    expect(one.sessions.length).toBeGreaterThan(0)
    expect(one.signIns[0]).toMatchObject({ success: true })
    expect((await call(admin, 'POST', `/api/admin/users/${sara.id}/sign-out`, { reason: 'x' })).json().error).toMatch('why')
    expect((await call(admin, 'POST', `/api/admin/users/${sara.id}/sign-out`, { reason: 'Laptop reported stolen' })).json().sessions).toBeGreaterThan(0)
    expect((await call(buyerA, 'GET', '/api/me')).statusCode).toBe(401)
    const staffId = (await pool.query(`select id from users where email = 'omar@nashr.ae'`)).rows[0]?.id
    if (staffId) expect((await call(admin, 'POST', `/api/admin/users/${staffId}/sign-out`, { reason: 'Testing the founder rule' })).json().error).toMatch('founder')
    const added = (await call(admin, 'POST', `/api/admin/companies/${buyerA.companyId}/users`, { name: 'Omar K', email: 'omar.k@northwind.ae' })).json()
    expect(added.inviteLink).toMatch(/^\/invite#/)
    expect((await call(admin, 'POST', `/api/admin/companies/${buyerA.companyId}/users`, { name: 'Again', email: 'omar.k@northwind.ae' })).json().error).toMatch('already')
    expect((await call(null, 'POST', '/api/auth/invite', { token: added.inviteLink.split('#')[1], password: PASS, acceptTerms: true })).statusCode).toBe(200)
    expect((await call(admin, 'GET', '/api/admin/users?format=csv')).body).toContain('omar.k@northwind.ae')
  })
})

describe('self-serve teams', () => {
  test('a manager invites a colleague with chosen rights; the rights are enforced; the last manager stays', async () => {
    expect((await call(buyerA, 'POST', '/api/team', { name: 'Omar', email: 'omar@gmail.com' })).json().error).toMatch('northwind.ae')
    const added = (await call(buyerA, 'POST', '/api/team', { name: 'Omar', email: 'omar@northwind.ae', canPay: false, canDecide: false, canManage: false })).json()
    expect(added.inviteLink).toMatch(/^\/invite#/)
    expect((await pool.query(`select status from outbox where to_email = 'omar@northwind.ae' and kind = 'access.invite'`)).rows[0].status).toBe('held') // emailed once SMTP is set up
    await call(null, 'POST', '/api/auth/invite', { token: added.inviteLink.split('#')[1], password: PASS, acceptTerms: true })
    const omar = { cookie: await signIn('omar@northwind.ae'), companyId: buyerA.companyId } as any
    const deal = (await call(omar, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(omar.companyId) })).json().id            // anyone can book
    await call(sellerX, 'POST', `/api/seller/deals/${deal}/accept`)
    expect((await call(omar, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_4242' })).json().error).toMatch('right to pay')
    expect((await call(omar, 'POST', '/api/team', { name: 'X', email: 'x@northwind.ae' })).json().error).toMatch('team managers')
    expect((await call(buyerA, 'PUT', `/api/team/${added.id}`, { canPay: true })).statusCode).toBe(200)
    expect((await call(omar, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_4242' })).statusCode).toBe(200)
    const me = (await call(buyerA, 'GET', '/api/team')).json().members.find((m: any) => m.you)
    expect((await call(buyerA, 'PUT', `/api/team/${me.id}`, { canManage: false })).json().error).toMatch('at least one')
    expect((await call(buyerA, 'POST', `/api/team/${me.id}/remove`)).json().error).toMatch('yourself')
    expect((await call(buyerA, 'POST', `/api/team/${added.id}/remove`)).statusCode).toBe(200)
    expect((await call(omar, 'GET', '/api/me')).statusCode).toBe(401)                                        // signed out at once
    expect((await call(buyerB, 'PUT', `/api/team/${added.id}`, { canPay: true })).statusCode).toBe(404)       // another company's person
    expect((await call(buyerA, 'POST', `/api/team/${added.id}/restore`)).statusCode).toBe(200)               // the team's own removal can be undone
  })

  test('a team manager cannot undo a suspension by Nashr; links stop working in a suspended account; staff signed in cannot invite', async () => {
    const added = (await call(buyerA, 'POST', '/api/team', { name: 'Omar', email: 'omar@northwind.ae' })).json()
    await call(null, 'POST', '/api/auth/invite', { token: added.inviteLink.split('#')[1], password: PASS, acceptTerms: true })
    expect((await call(admin, 'POST', `/api/admin/users/${added.id}/status`, { status: 'suspended', reason: 'Fraud check' })).statusCode).toBe(200)
    expect((await call(buyerA, 'POST', `/api/team/${added.id}/restore`)).json().error).toMatch('Nashr suspended')
    expect((await pool.query(`select status from users where id = $1`, [added.id])).rows[0].status).toBe('suspended')

    const pending = (await call(buyerA, 'POST', '/api/team', { name: 'Zed', email: 'zed@northwind.ae' })).json()
    expect((await call(admin, 'POST', `/api/admin/companies/${buyerA.companyId}/suspend`, { reason: 'Unpaid invoices' })).statusCode).toBe(200)
    expect((await call(null, 'POST', '/api/auth/invite', { token: pending.inviteLink.split('#')[1], password: PASS, acceptTerms: true })).json().error).toMatch('expired')
    expect((await pool.query(`select password_hash from users where id = $1`, [pending.id])).rows[0].password_hash).toBe(null)
    expect((await call(admin, 'POST', `/api/admin/companies/${buyerA.companyId}/reactivate`, { reason: 'Paid' })).statusCode).toBe(200)

    const seller = (await pool.query(`select id from users where company_id = $1 and can_manage limit 1`, [sellerX.companyId])).rows[0].id
    expect((await call(admin, 'POST', `/api/admin/users/${seller}/sign-in-as`, { reason: 'Helping them set up their team' })).statusCode).toBe(200)
    expect((await call(admin, 'POST', '/api/team', { name: 'Mo', email: 'mo@skyline.ae' })).json().error).toMatch('themselves')
  })

  test('alerts go only to browser push services; a deleted product page is gone from the directory', async () => {
    const keys = { p256dh: 'BPk', auth: 'aa' }
    expect((await call(buyerA, 'POST', '/api/push/subscribe', { endpoint: 'https://169.254.169.254/latest', keys })).json().error).toMatch('cannot receive')
    expect((await call(buyerA, 'POST', '/api/push/subscribe', { endpoint: 'https://fcm.googleapis.com.evil.example/x', keys })).json().error).toMatch('cannot receive')
    expect((await call(buyerA, 'POST', '/api/push/subscribe', { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys })).statusCode).toBe(200)
    const outlet = (await pool.query(`select id from outlets where company_id = $1 and not archived limit 1`, [sellerX.companyId])).rows[0].id
    expect((await call(buyerA, 'GET', `/api/outlets/${outlet}`)).statusCode).toBe(200)
    await pool.query(`update outlets set archived = true where id = $1`, [outlet])
    expect((await call(buyerA, 'GET', `/api/outlets/${outlet}`)).statusCode).toBe(404)
  })

  test('a publisher\'s colleague without the right to decide cannot accept a booking', async () => {
    const added = (await call(sellerX, 'POST', '/api/team', { name: 'Huda', email: 'huda@skyline.ae', canDecide: false })).json()
    await call(null, 'POST', '/api/auth/invite', { token: added.inviteLink.split('#')[1], password: PASS, acceptTerms: true })
    const huda = { cookie: await signIn('huda@skyline.ae'), companyId: sellerX.companyId } as any
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    expect((await call(huda, 'POST', `/api/seller/deals/${deal}/accept`)).json().error).toMatch('decide on bookings')
    expect((await call(huda, 'GET', `/api/seller/deals/${deal}`)).statusCode).toBe(200)                     // can still see it
  })
})


test('the publisher dashboard: what needs a decision, sales and net after commission, transactions; publishers only', async () => {
  const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
  let p = (await call(sellerX, 'GET', '/api/seller/portal')).json()
  expect(p.kpis.awaiting.value).toBe(1)
  expect(p.actions[0]).toMatchObject({ type: 'decide', dealId: deal })
  expect(p.actions[0].net).toBeLessThan(p.actions[0].gross) // the expected net already takes off Nashr's commission
  expect(p.transactions[0]).toMatchObject({ id: deal, status: 'awaiting_seller' })
  expect((await call(sellerX, 'POST', `/api/seller/deals/${deal}/accept`)).statusCode).toBe(200)
  expect((await call(buyerA, 'POST', `/api/deals/${deal}/pay`, { paymentMethod: 'pm_card_4242' })).json().status).toBe('succeeded')
  p = (await call(sellerX, 'GET', '/api/seller/portal?days=7')).json()
  const paid = (await call(buyerA, 'GET', `/api/deals/${deal}`)).json()
  expect(p.kpis.gross.value).toBe(paid.total)
  expect(p.kpis.net.value).toBeLessThan(paid.total)
  expect(p.kpis.pending).toMatchObject({ count: 1, value: p.kpis.net.value })
  expect(p.byOutlet).toHaveLength(1)
  expect(p.trend).toHaveLength(7)
  expect((await call(buyerA, 'GET', '/api/seller/portal')).statusCode).toBe(403)
})

test('a new price for several slots at once: open slots nobody has bid on take it; one with a bid keeps its own; bad prices are refused', async () => {
  const placement = (await pool.query(`select placement_id from slots where id = $1`, [slotX])).rows[0].placement_id
  await call(buyerB, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(3_600), brief: briefFor(buyerB.companyId) })
  const ids = (await pool.query(`select id from slots where placement_id = $1 and kind = 'single'`, [placement])).rows.map(r => r.id)
  const r = await call(sellerX, 'POST', '/api/seller/slots/bulk', { ids, action: 'price', startingPrice: AED(3_000) })
  expect(r.statusCode).toBe(200)
  expect(r.json()).toEqual({ changed: ids.length - 1, skipped: 1 })
  const rows = (await pool.query(`select id, starting_price from slots where placement_id = $1 and kind = 'single'`, [placement])).rows
  expect(rows.find(s => s.id === slotX).starting_price).toBe(AED(3_500))             // already bid on: keeps its price
  expect(rows.filter(s => s.id !== slotX).every(s => s.starting_price === AED(3_000))).toBe(true)
  expect((await call(sellerX, 'POST', '/api/seller/slots/bulk', { ids, action: 'price', startingPrice: 5 })).statusCode).toBe(400)
  expect((await call(sellerY, 'POST', '/api/seller/slots/bulk', { ids, action: 'price', startingPrice: AED(2_000) })).json()).toEqual({ changed: 0, skipped: ids.length })   // another publisher's slots
})

test('counter offers: the publisher names another price; the buyer agrees (accepted at that price) or keeps their offer', async () => {
  const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
  const first = (await call(buyerA, 'GET', `/api/deals/${deal}`)).json().price
  expect((await call(sellerX, 'POST', `/api/seller/deals/${deal}/counter`, { amount: first })).json().error).toMatch('different price')
  expect((await call(sellerY, 'POST', `/api/seller/deals/${deal}/counter`, { amount: AED(6_000) })).statusCode).toBe(404)
  expect((await call(buyerA, 'POST', `/api/deals/${deal}/counter`, { agree: true })).json().error).toMatch('no counter offer')

  let s = (await call(sellerX, 'POST', `/api/seller/deals/${deal}/counter`, { amount: AED(6_000), note: 'Drive time sells at this price.' })).json()
  expect(s.counter).toMatchObject({ amount: AED(6_000), note: 'Drive time sells at this price.' })
  expect(s.status).toBe('awaiting_seller')
  let b = (await call(buyerA, 'GET', `/api/deals/${deal}`)).json()
  expect(b.counter.price).toBe(AED(6_000))
  expect((await call(buyerA, 'GET', '/api/notifications')).json().items.map((n: any) => n.kind)).toContain('deal.countered')

  b = (await call(buyerA, 'POST', `/api/deals/${deal}/counter`, { agree: false })).json()   // keeps the first offer
  expect(b).toMatchObject({ price: first, counter: null, status: 'awaiting_publisher' })

  await call(sellerX, 'POST', `/api/seller/deals/${deal}/counter`, { amount: AED(6_000) })
  b = (await call(buyerA, 'POST', `/api/deals/${deal}/counter`, { agree: true })).json()    // agrees: accepted at the new price
  expect(b).toMatchObject({ price: AED(6_000), counter: null, status: 'accepted_pay_now' })
  expect((await call(sellerX, 'POST', `/api/seller/deals/${deal}/counter`, { amount: AED(7_000) })).json().error).toMatch('waiting on you')
})

test("the calendar side panel: a slot's bids, and its booking's creative under Assets; only the publisher sees it", async () => {
  await call(buyerB, 'POST', `/api/slots/${slotX}/bids`, { amount: AED(3_600), brief: briefFor(buyerB.companyId) })
  let p = (await call(sellerX, 'GET', `/api/seller/slots/${slotX}`)).json()
  expect(p.bids).toHaveLength(1)
  expect(p.assets).toEqual([])
  const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
  await call(sellerX, 'POST', `/api/seller/deals/${deal}/accept`)
  const f = (await app.inject({ method: 'POST', url: '/api/files', payload: Buffer.from('ID3 fake audio'), headers: { cookie: buyerA.cookie, 'content-type': 'audio/mpeg', 'x-file-name': 'spot.mp3' } })).json()
  await call(buyerA, 'POST', `/api/deals/${deal}/creative`, { fileId: f.id })
  p = (await call(sellerX, 'GET', `/api/seller/slots/${slotX}`)).json()
  expect(p.status).toBe('booked')
  expect(p.assets).toHaveLength(1)
  expect(p.assets[0]).toMatchObject({ dealId: deal, proof: null })
  expect(p.assets[0].creatives[0]).toMatchObject({ version: 1, status: 'pending', fileId: f.id })
  expect((await call(sellerY, 'GET', `/api/seller/slots/${slotX}`)).statusCode).toBe(404)
})

test('a product made before the product form is completed from what it already sells, so its first edit asks for nothing it has', async () => {
  // Skyline FM is such a product: an outlet with a placement, and no price, deadlines, language or file type of its own
  await pool.query(`update outlets set audiences = '{commuters,executives}', audience = null where company_id = $1`, [sellerX.companyId])
  await pool.query(`update placements p set language = 'both' from outlets o where o.id = p.outlet_id and o.company_id = $1`, [sellerX.companyId])
  const m = (await call(sellerX, 'GET', '/api/seller/products')).json()[0].media[0]
  const item = (await pool.query(`select starting_price, creative_lead_hours, close_lead_hours from placements where outlet_id = $1`, [m.id])).rows[0]
  expect(m).toMatchObject({ defaultPrice: Number(item.starting_price), creativeDays: Math.round(item.creative_lead_hours / 24), language: 'bilingual', specType: 'MP3',
    audience: 'Drive-time commuters, Business owners and executives', details: { programmes: true } })
  expect(m.closeDays).toBeGreaterThanOrEqual(m.creativeDays + 3)
  // so saving it as the form sends it goes through, and its programme is still the one thing it sells
  const body = { channel: m.channel, name: m.name, description: m.description ?? 'Business radio.', language: m.language, audience: m.audience, markets: m.markets, reach: m.reach, reachUnit: m.reachUnit,
    sectors: m.sectors, blocked: m.blocked, defaultPrice: m.defaultPrice, creativeDays: m.creativeDays, closeDays: m.closeDays, specType: m.specType, details: m.details }
  expect((await call(sellerX, 'PUT', `/api/seller/media/${m.id}`, body)).statusCode).toBe(200)
  const after = (await call(sellerX, 'GET', '/api/seller/products')).json()[0].media[0]
  expect(after.sellable.map((x: any) => x.kind)).toEqual(m.sellable.map((x: any) => x.kind))
  // an older product or outlet that never had a description saves without one; once it has one, it cannot be emptied, and a new one must have it
  await pool.query(`update outlets set description = null where id = $1`, [m.id]); await pool.query(`update products set description = null where company_id = $1`, [sellerX.companyId])
  const brand = (await call(sellerX, 'GET', '/api/seller/products')).json()[0]
  expect((await call(sellerX, 'PUT', `/api/seller/media/${m.id}`, { ...body, description: '' })).statusCode).toBe(200)
  expect((await call(sellerX, 'PUT', `/api/seller/products/${brand.id}`, { name: brand.name, description: '' })).statusCode).toBe(200)
  expect((await call(sellerX, 'PUT', `/api/seller/media/${m.id}`, { ...body, description: 'Business radio.' })).statusCode).toBe(200)
  expect((await call(sellerX, 'PUT', `/api/seller/media/${m.id}`, { ...body, description: '' })).json().error).toMatch('Add a description')
  expect((await call(sellerX, 'POST', `/api/seller/products/${brand.id}/media`, { ...body, name: 'Skyline Digital', description: '' })).json().error).toMatch('Add a description')
  expect((await call(sellerX, 'POST', '/api/seller/products', { name: 'New outlet', description: '' })).json().error).toMatch('Add a description')
  // done once: a price the publisher then changes is not put back
  await pool.query(`update outlets set default_price = 999900 where id = $1`, [m.id])
  expect((await call(sellerX, 'GET', '/api/seller/products')).json()[0].media[0].defaultPrice).toBe(999900)
  // what it already sold can be edited as its form sends it: name, what the buyer gets, specs, price, deadlines; its other prices and accept rule stay
  const it = (await call(sellerX, 'GET', '/api/seller/products')).json()[0].media[0].sellable[0]
  await pool.query(`update placements set buy_now_price = 900000, reserve_price = 300000 where id = $1`, [it.id])
  const edit = { name: 'Evening Drive', startingPrice: 210000, creativeLeadHours: 48, closeLeadHours: 144, description: 'A 30-second spot.', specs: 'MP3, 30 seconds',
    buyNowPrice: 900000, reservePrice: 300000, autoAccept: !!it.autoAccept }
  expect((await call(sellerX, 'PUT', `/api/seller/placements/${it.id}`, { ...edit, closeLeadHours: 72 })).json().error).toMatch('Bidding must close')
  expect((await call(sellerX, 'PUT', `/api/seller/placements/${it.id}`, edit)).statusCode).toBe(200)
  expect((await call(sellerX, 'GET', '/api/seller/products')).json()[0].media[0].sellable[0]).toMatchObject({ id: it.id, name: 'Evening Drive', startingPrice: 210000, creativeDays: 2, closeDays: 6,
    description: 'A 30-second spot.', specs: 'MP3, 30 seconds', buyNowPrice: 900000, reservePrice: 300000, days: it.days })
})

test("podcast ad slots and copying a product's details (owner's fixes, 4 Dec)", async () => {
  const p = (await call(sellerX, 'POST', '/api/seller/products', { name: 'Majlis Media', description: 'Podcasts from Dubai.' })).json().id
  // the podcast once: release days and format; its own ad length is optional now (a guest appearance is not an ad)
  const pod = { channel: 'podcast', name: 'The Majlis Podcast', description: 'Founders talk business.', language: 'english', audience: 'Founders and investors', markets: ['UAE'],
    reach: 40000, reachUnit: 'listeners', sectors: ['Banking'], blocked: [], defaultPrice: AED(1_500), creativeDays: 2, closeDays: 5, specType: 'MP3', details: { days: [1, 4], format: 'host_read' } }
  const m = (await call(sellerX, 'POST', `/api/seller/products/${p}/media`, pod)).json().id
  expect(m).toBeTruthy()
  const media = async () => (await call(sellerX, 'GET', '/api/seller/products')).json().find((x: any) => x.id === p).media.find((x: any) => x.id === m)
  expect((await media()).sellable).toMatchObject([{ kind: 'main', defaultPrice: AED(1_500) }]) // no ad slots: sold as one item at its own price
  // listed as one item first; once ad slots take over, its dates nobody bid on come off sale (Omar, 18 Dec: they sat on the calendar as duplicates)
  const own = (await media()).sellable[0].id
  expect((await call(sellerX, 'POST', '/api/seller/listings', { placementId: own, from: '2026-11-09', length: 'weeks', weeks: 1, saleType: 'fixed', startingPrice: AED(1_500) })).statusCode).toBe(200)
  const openOwn = async () => (await pool.query(`select count(*)::int n from slots where placement_id = $1 and status = 'open'`, [own])).rows[0].n
  expect(await openOwn()).toBe(2)
  const onCalendar = async () => (await call(sellerX, 'GET', '/api/seller/slots?from=2026-11-08T00:00:00Z&to=2026-11-16T00:00:00Z')).json().filter((x: any) => x.outletId === m).length
  const inList = async () => (await call(sellerX, 'GET', '/api/seller/slots/list?from=2026-11-08&to=2026-11-16')).json().items.filter((x: any) => x.outletId === m).length
  expect([await onCalendar(), await inList()]).toEqual([2, 2])

  // + Add ad slot: name, ad type, ad length and price, all required
  const slot = (b: object) => call(sellerX, 'POST', `/api/seller/media/${m}/programmes`, b)
  expect((await slot({ name: ' ', defaultPrice: AED(2_500), details: { adType: 'Host read', adLength: '30 seconds' } })).json().error).toBe('Add the ad slot name.')
  expect((await slot({ name: 'Pre-roll', details: { adType: 'Host read', adLength: '30 seconds' } })).json().error).toBe('Add the ad slot price.')
  expect((await slot({ name: 'Pre-roll', defaultPrice: AED(2_500), details: { adType: 'Host read', adLength: '' } })).json().error).toBeTruthy()
  const pre = (await slot({ name: 'Pre-roll', defaultPrice: AED(2_500), details: { adType: 'Host read', adLength: '30 seconds' } })).json().id
  const mid = (await slot({ name: 'Mid-roll', defaultPrice: AED(4_000), details: { adType: 'Piece to camera', adLength: '60 seconds' } })).json().id
  let s = (await media()).sellable
  expect(s.map((x: any) => x.kind)).toEqual(['programme', 'programme']) // the ad slots take over from the podcast's own item
  expect(await openOwn()).toBe(0)
  expect(await onCalendar()).toBe(0) // and they are off the seller's calendar
  expect(await inList()).toBe(0)
  expect(s.find((x: any) => x.id === mid)).toMatchObject({ name: 'Mid-roll', days: [1, 4], defaultPrice: AED(4_000), details: { adType: 'Piece to camera', adLength: '60 seconds' } })
  // the slots air on the podcast's release days, and follow them when they change
  expect((await call(sellerX, 'PUT', `/api/seller/media/${m}`, { ...pod, details: { ...pod.details, days: [2, 5] } })).statusCode).toBe(200)
  expect((await media()).sellable.every((x: any) => x.days.join() === '2,5')).toBe(true)

  // the buyer sees the podcast once, "From" its cheapest slot; then an episode date, then the slot
  for (const [id, price] of [[pre, AED(2_500)], [mid, AED(4_000)]] as const)
    expect((await call(sellerX, 'POST', '/api/seller/listings', { placementId: id, from: '2026-11-09', length: 'weeks', weeks: 1, saleType: 'fixed', startingPrice: price })).statusCode).toBe(200)
  const cards = (await call(buyerA, 'GET', '/api/directory/products?ch=podcast&dateFrom=2026-11-09&dateTo=2026-11-15')).json().items.filter((x: any) => x.outletId === m)
  expect(cards).toHaveLength(1)
  expect(cards[0]).toMatchObject({ adSlots: 2, price: AED(2_500), title: 'Majlis Media · The Majlis Podcast', product: 'The Majlis Podcast' })
  const lines = (await call(buyerA, 'GET', `/api/directory/products/${cards[0].placementId}/dates?adSlots=1`)).json()
  expect(lines).toHaveLength(4) // Tue 10 and Fri 13, two slots each
  expect(lines.map((l: any) => l.slotName).sort()).toEqual(['Mid-roll', 'Mid-roll', 'Pre-roll', 'Pre-roll'])
  expect(lines.find((l: any) => l.slotName === 'Pre-roll')).toMatchObject({ adType: 'Host read', adLength: '30 seconds', price: AED(2_500) })

  // Copy details from: a new podcast with this one's cover and ad slots; nothing stays linked, and no dates come with it
  await pool.query(`update outlets set cover_key = 'files/cover-majlis' where id = $1`, [m])
  const copy = (await call(sellerX, 'POST', `/api/seller/products/${p}/media`, { ...pod, name: 'The Majlis Podcast: Guests', copyFrom: { from: m, cover: true, adSlots: true } })).json().id
  const all = (await call(sellerX, 'GET', '/api/seller/products')).json().find((x: any) => x.id === p).media
  const c = all.find((x: any) => x.id === copy)
  expect(c.coverUrl).toBeTruthy()
  expect(c.sellable.map((x: any) => [x.name, x.defaultPrice, x.details.adType, x.openSlots]).sort()).toEqual([['Mid-roll', AED(4_000), 'Piece to camera', 0], ['Pre-roll', AED(2_500), 'Host read', 0]])
  // another company's product cannot be copied from
  expect((await call(sellerY, 'POST', `/api/seller/products/${(await call(sellerY, 'POST', '/api/seller/products', { name: 'Gulf', description: 'Radio.' })).json().id}/media`,
    { ...pod, name: 'Copycat', copyFrom: { from: m, adSlots: true } })).json().error).toMatch('not found')

  // Delete an ad slot: its unbid dates come off sale; with no slots left the podcast is sold as one item again
  expect((await call(sellerX, 'POST', `/api/seller/programmes/${mid}/delete`, {})).statusCode).toBe(200)
  expect((await pool.query(`select count(*)::int n from slots where placement_id = $1 and status = 'open'`, [mid])).rows[0].n).toBe(0)
  expect((await call(sellerY, 'POST', `/api/seller/programmes/${pre}/delete`, {})).json().error).toMatch('not found')
  expect((await call(sellerX, 'POST', `/api/seller/programmes/${pre}/delete`, {})).statusCode).toBe(200)
  s = (await media()).sellable
  expect(s).toMatchObject([{ kind: 'main', defaultPrice: AED(1_500) }])
  expect(all.find((x: any) => x.id === copy).sellable).toHaveLength(2) // the copy kept its own slots
})

test("products by the owner's rules: product, media types with their own fields, programmes, and listing for dates with how it is sold", async () => {
  const p = (await call(sellerX, 'POST', '/api/seller/products', { name: 'Skyline Media', description: 'Radio and digital in Dubai.' })).json().id
  const radio = { channel: 'radio', name: 'Skyline FM 92.4', description: 'Drive-time radio.', language: 'bilingual', audience: 'Commuters 25-45', markets: ['UAE', 'Oman'],
    reach: 180000, reachUnit: 'listeners', sectors: ['Banking', 'Pet care'], blocked: [], defaultPrice: AED(3_000), creativeDays: 2, closeDays: 5, specType: 'MP3', specDetail: '30 seconds',
    details: { days: [1, 2, 3, 4, 5], airStart: '07:00', airEnd: '10:00', breaks: [{ at: '07:15' }, { at: '08:15' }], format: 'Live read', adLength: '30 seconds' } }
  expect((await call(sellerX, 'POST', `/api/seller/products/${p}/media`, { ...radio, closeDays: 4 })).json().error).toMatch('at least 3 days before the creative')
  expect((await call(sellerX, 'POST', `/api/seller/products/${p}/media`, { ...radio, details: { ...radio.details, breaks: [] } })).json().error).toMatch('each break')
  const m = (await call(sellerX, 'POST', `/api/seller/products/${p}/media`, radio)).json().id
  let tree = (await call(sellerX, 'GET', '/api/seller/products')).json().find((x: any) => x.id === p)
  const main = tree.media[0].sellable[0]
  expect(main).toMatchObject({ kind: 'main', name: 'Live read', days: [1, 2, 3, 4, 5], startsAt: '07:00', defaultPrice: AED(3_000) })
  expect(main.breaks).toEqual([{ label: 'Break 1', at: '07:15', seconds: 30 }, { label: 'Break 2', at: '08:15', seconds: 30 }])
  expect(tree.media[0]).toMatchObject({ markets: ['UAE', 'Oman'], sectors: ['Banking', 'Pet care'], language: 'bilingual' })   // "Other" answers are the publisher's own words

  // a listing: dates, how it is sold, prices (the placement's own defaults stay as they were for other dates)
  expect((await call(sellerX, 'POST', '/api/seller/listings', { placementId: main.id, from: '2026-11-16', length: 'once', saleType: 'fixed', startingPrice: AED(3_000), buyNowPrice: AED(4_000) })).json().error).toMatch('auctions only')
  const l = (await call(sellerX, 'POST', '/api/seller/listings', { placementId: main.id, from: '2026-11-16', length: 'weeks', weeks: 1, saleType: 'auction', startingPrice: AED(3_200),
    reservePrice: AED(3_500), anyBreakPrice: AED(5_000) })).json()
  expect(l.slots).toBeGreaterThan(5)
  const slots = (await pool.query(`select kind, sale_type, starting_price, reserve_price from slots where placement_id = $1 order by starts_at, kind`, [main.id])).rows
  expect(slots.filter(s => s.kind === 'single').every(s => s.sale_type === 'auction' && Number(s.starting_price) === AED(3_200) && Number(s.reserve_price) === AED(3_500))).toBe(true)
  expect(slots.filter(s => s.kind === 'any')).toHaveLength(5)

  // several slots at once: off sale, back on, one price; another publisher's slots and packages are skipped, not an error
  const ids = (await pool.query(`select id, kind from slots where placement_id = $1 order by starts_at, kind`, [main.id])).rows
  const singles = ids.filter(x => x.kind === 'single').map(x => x.id), all = ids.map(x => x.id)
  expect((await call(sellerY, 'POST', '/api/seller/slots/bulk', { ids: singles, action: 'block' })).json()).toEqual({ changed: 0, skipped: singles.length })
  expect((await call(sellerX, 'POST', '/api/seller/slots/bulk', { ids: singles.slice(0, 3), action: 'block' })).json()).toEqual({ changed: 3, skipped: 0 })
  expect((await call(sellerX, 'POST', '/api/seller/slots/bulk', { ids: singles, action: 'unblock' })).json()).toEqual({ changed: 3, skipped: singles.length - 3 })
  expect((await call(sellerX, 'POST', '/api/seller/slots/bulk', { ids: all, action: 'price' })).json().error).toMatch('new price')
  expect((await call(sellerX, 'POST', '/api/seller/slots/bulk', { ids: all, action: 'price', startingPrice: AED(3_400) })).json()).toEqual({ changed: singles.length, skipped: all.length - singles.length })
  expect((await pool.query(`select distinct starting_price from slots where id = any($1::uuid[])`, [singles])).rows.map(r => Number(r.starting_price))).toEqual([AED(3_400)])
  // repeat the week: the same programme is listed for the next two weeks; asking again adds nothing
  expect((await call(sellerX, 'POST', '/api/seller/listings/repeat', { from: '2026-11-30', weeks: 2 })).json().error).toMatch('Nothing is listed')
  const again = (await call(sellerX, 'POST', '/api/seller/listings/repeat', { from: '2026-11-16', weeks: 2 })).json()
  expect(again).toMatchObject({ programmes: 1, slots: l.slots * 2 })
  expect((await call(sellerX, 'POST', '/api/seller/listings/repeat', { from: '2026-11-16', weeks: 2 })).json().slots).toBe(0)

  // owner's fixes round 2: the brand (the "outlet") has a logo; every slot says whose it is and its title starts with that name
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
  const putLogo = (who: Who) => app.inject({ method: 'PUT', url: `/api/seller/products/${p}/logo`, payload: png, headers: { cookie: who.cookie, 'content-type': 'image/png' } })
  expect((await putLogo(sellerY)).statusCode).toBe(404)
  const brandLogo = (await putLogo(sellerX)).json().logoUrl
  expect(brandLogo).toMatch(new RegExp(`^/api/brands/${p}/logo\\?v=`))
  expect((await call(null, 'GET', brandLogo)).statusCode).toBe(200)                                   // public, like the outlet page it sits on
  expect((await call(sellerX, 'GET', '/api/seller/products')).json().find((x: any) => x.id === p).logoUrl).toBe(brandLogo)
  const mine = (await call(sellerX, 'GET', '/api/seller/slots?from=2026-11-16T00:00:00%2B04:00&to=2026-11-23T00:00:00%2B04:00')).json().find((x: any) => x.placement === 'Skyline FM 92.4 - Live read')
  expect(mine).toMatchObject({ brand: 'Skyline Media', title: 'Skyline Media · Skyline FM 92.4 - Live read', logoUrl: brandLogo })
  const panel = (await call(sellerX, 'GET', `/api/seller/slots/${mine.id}`)).json()
  expect(panel).toMatchObject({ brand: 'Skyline Media', title: 'Skyline Media · Skyline FM 92.4 - Live read', audience: 'Commuters 25-45', reach: 180000, reachUnit: 'listeners' })
  const seen = (await call(buyerA, 'GET', `/api/slots/${mine.id}`)).json()
  expect(seen).toMatchObject({ brand: 'Skyline Media', title: 'Skyline Media · Skyline FM 92.4 - Live read', logoUrl: brandLogo, reach: 180000, reachUnit: 'listeners' })
  // audience tags and advertisers not run are set on the product form (they were only on the old outlet form); a save that does not send them leaves them
  expect((await call(sellerX, 'PUT', `/api/seller/media/${m}`, { ...radio, audiences: ['not_an_audience'] })).statusCode).toBe(400)
  expect((await call(sellerX, 'PUT', `/api/seller/media/${m}`, { ...radio, audiences: ['commuters', 'executives'], blockedAdvertisers: ['Rival Bank'] })).statusCode).toBe(200)
  expect((await call(sellerX, 'PUT', `/api/seller/media/${m}`, radio)).statusCode).toBe(200)
  expect((await call(sellerX, 'GET', '/api/seller/products')).json().find((x: any) => x.id === p).media.find((x: any) => x.id === m)).toMatchObject({ audiences: ['commuters', 'executives'], blockedAdvertisers: ['Rival Bank'] })
  // the Arabic name and website are on the product form too; a bad address is refused, an empty one clears it, and a save without them leaves them
  expect((await call(sellerX, 'PUT', `/api/seller/media/${m}`, { ...radio, website: 'skyline.ae' })).json().error).toMatch('must start with https')
  expect((await call(sellerX, 'PUT', `/api/seller/media/${m}`, { ...radio, nameAr: 'سكاي لاين إف إم', website: 'https://skyline.example' })).statusCode).toBe(200)
  expect((await call(sellerX, 'PUT', `/api/seller/media/${m}`, radio)).statusCode).toBe(200)
  expect((await call(sellerX, 'GET', '/api/seller/products')).json().find((x: any) => x.id === p).media.find((x: any) => x.id === m)).toMatchObject({ nameAr: 'سكاي لاين إف إم', website: 'https://skyline.example' })
  expect((await call(sellerX, 'PUT', `/api/seller/media/${m}`, { ...radio, website: '' })).statusCode).toBe(200)
  expect((await call(sellerX, 'GET', '/api/seller/products')).json().find((x: any) => x.id === p).media.find((x: any) => x.id === m)).toMatchObject({ nameAr: 'سكاي لاين إف إم', website: null })
  // and buyers find the product's slots by them
  expect((await call(buyerA, 'GET', '/api/slots/list?from=2026-11-16T00:00:00%2B04:00&to=2026-11-23T00:00:00%2B04:00&limit=100')).json().items.find((x: any) => x.id === mine.id).audiences).toEqual(['commuters', 'executives'])
  // a newspaper's own unit is named by its format alone; the section stays in its details
  const paper = (await call(sellerX, 'POST', `/api/seller/products/${p}/media`, { channel: 'newspaper', name: 'Skyline Weekly', description: 'A weekly paper.', language: 'english', audience: 'General readers',
    markets: ['UAE'], reach: null, reachUnit: null, sectors: [], blocked: [], defaultPrice: AED(12_000), creativeDays: 2, closeDays: 5, specType: 'PDF', notes: 'Printed on Sundays.',
    details: { frequency: 'weekly', days: [1], format: 'full_page', section: 'news' } })).json().id
  const paperMain = (await call(sellerX, 'GET', '/api/seller/products')).json().find((x: any) => x.id === p).media.find((x: any) => x.id === paper).sellable[0]
  expect(paperMain.name).toBe('Full page')
  expect((await call(sellerX, 'DELETE', `/api/seller/products/${p}/logo`)).statusCode).toBe(200)
  expect((await call(null, 'GET', brandLogo)).statusCode).toBe(404)

  // sold by programme: the media type's own placement steps aside, each programme lists on its own
  await call(sellerX, 'PUT', `/api/seller/media/${m}`, { ...radio, details: { ...radio.details, programmes: true } })
  const prog = (await call(sellerX, 'POST', `/api/seller/media/${m}/programmes`, { name: 'Morning Markets', notes: 'Business news with a live interview.', defaultPrice: AED(4_000),
    details: { days: [1, 2, 3], airStart: '06:00', airEnd: '09:00', breaks: [{ at: '06:30' }], format: 'Ad spot', adLength: '20 seconds' } })).json().id
  tree = (await call(sellerX, 'GET', '/api/seller/products')).json().find((x: any) => x.id === p)
  expect(tree.media[0].sellable.map((x: any) => [x.kind, x.name])).toEqual([['programme', 'Morning Markets']])
  expect(tree.media[0].sellable[0]).toMatchObject({ defaultPrice: AED(4_000), creativeDays: 2, closeDays: 5 })
  expect((await call(sellerY, 'POST', '/api/seller/listings', { placementId: prog, from: '2026-11-16', length: 'once', saleType: 'fixed', startingPrice: AED(4_000) })).json().error).toMatch('not found')

  // deleting a product stops what is unsold; bookings already made carry on
  expect((await call(sellerX, 'POST', `/api/seller/products/${p}/delete`)).statusCode).toBe(200)
  expect((await call(sellerX, 'GET', '/api/seller/products')).json().some((x: any) => x.id === p)).toBe(false)
  expect((await pool.query(`select count(*)::int n from slots where placement_id = $1 and status = 'open'`, [main.id])).rows[0].n).toBe(0)
})

test("buyer-side fixes: a client has a logo and billing email and no budget; the buyer's company has a logo publishers see", async () => {
  const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(64, 7)])
  const put = (who: Who, url: string) => app.inject({ method: 'PUT', url, payload: PNG, headers: { cookie: who.cookie, 'content-type': 'image/png' } })
  expect((await call(buyerA, 'POST', '/api/clients', { name: 'Gulf Shoes', billingEmail: 'not-an-email' })).statusCode).toBe(400)
  const old = (await call(buyerA, 'POST', '/api/clients', { name: 'Desert Cars', budget: 100000 })).json().id // budgets live on campaigns only: ignored
  expect((await pool.query(`select budget from clients where id = $1`, [old])).rows[0].budget).toBeNull()
  const id = (await call(buyerA, 'POST', '/api/clients', { name: 'Gulf Shoes', industry: 'Retail', billingEmail: 'accounts@gulfshoes.example' })).json().id
  expect((await put(buyerA, `/api/clients/${id}/logo`)).statusCode).toBe(200)
  expect((await put(buyerB, `/api/clients/${id}/logo`)).statusCode).toBe(404)
  const c = (await call(buyerA, 'GET', '/api/clients')).json().find((x: any) => x.id === id)
  expect(c).toMatchObject({ billingEmail: 'accounts@gulfshoes.example', industry: 'Retail' })
  expect(c).not.toHaveProperty('budget')
  expect((await call(buyerA, 'GET', c.logoUrl)).statusCode).toBe(200)
  expect((await call(buyerB, 'GET', c.logoUrl)).statusCode).toBe(404) // another buyer never sees it
  // the company logo is on the profile publishers see before they decide
  expect((await put(buyerA, '/api/company/logo')).statusCode).toBe(200)
  const prof = (await call(buyerA, 'GET', '/api/company/profile')).json()
  expect(prof.logoUrl).toMatch(/^\/api\/companies\/[0-9a-f-]+\/logo/)
  expect((await call(null, 'GET', prof.logoUrl)).statusCode).toBe(200)
  expect((await call(buyerA, 'DELETE', '/api/company/logo')).statusCode).toBe(200)
  expect((await call(buyerA, 'GET', '/api/company/profile')).json().logoUrl).toBeNull()
})

test("final touches (17 Dec): one listing per date, deleting a product, and the buyer calendar", async () => {
  const p = (await call(sellerX, 'POST', '/api/seller/products', { name: 'Majlis Media', description: 'Podcasts from Dubai.' })).json().id
  const pod = { channel: 'podcast', name: 'The Majlis Podcast', description: 'Founders talk business.', language: 'english', audience: 'Founders and investors', markets: ['UAE'],
    reach: 40000, reachUnit: 'listeners', sectors: ['Banking'], blocked: [], defaultPrice: AED(1_500), creativeDays: 2, closeDays: 5, specType: 'MP3', details: { days: [1, 4], format: 'host_read' } }
  const m = (await call(sellerX, 'POST', `/api/seller/products/${p}/media`, pod)).json().id
  const media = async () => (await call(sellerX, 'GET', '/api/seller/products')).json().find((x: any) => x.id === p).media.find((x: any) => x.id === m)
  const main = (await media()).sellable[0]
  // the product name is "Name buyers see - Format"
  expect(main.name).toBeTruthy()

  // one listing per product per date: the same date again is refused, and nothing is added twice
  const list = () => call(sellerX, 'POST', '/api/seller/listings', { placementId: main.id, from: '2026-11-16', length: 'once', saleType: 'auction', startingPrice: AED(1_500) })
  expect((await list()).statusCode).toBe(200)
  expect((await list()).json().error).toBe('Already listed for Mon, 16 Nov 2026.')
  const slots = (await pool.query(`select id, label from slots where placement_id = $1`, [main.id])).rows
  expect(slots.length).toBe(1)
  expect(slots[0].label).toBe(`The Majlis Podcast - ${main.name}`)

  // the buyer calendar: a campaign line shows on its listed date, a bid shows on its date
  const c = (await call(buyerA, 'POST', '/api/campaigns', { name: 'Podcasts', startDate: '2026-11-10', endDate: '2026-12-31', brief: { ...briefFor(buyerA.companyId), advertiser: 'Northwind' } })).json().id
  expect((await call(buyerA, 'POST', `/api/campaigns/${c}/lines`, { placementId: main.id })).statusCode).toBe(200)
  const range = 'from=2026-11-10T00:00:00%2B04:00&to=2026-11-30T00:00:00%2B04:00'
  let items = (await call(buyerA, 'GET', `/api/buyer/tracker?${range}`)).json().items.filter((x: any) => x.placementId === main.id || x.product?.includes('Majlis'))
  expect(items.map((x: any) => x.status)).toEqual(['added'])
  expect(new Date(new Date(items[0].at).getTime() + 4 * 3_600_000).toISOString().slice(0, 10)).toBe('2026-11-16') // Dubai date
  expect((await call(buyerA, 'POST', `/api/slots/${slots[0].id}/bids`, { amount: AED(1_500), brief: briefFor(buyerA.companyId) })).statusCode).toBe(200)
  items = (await call(buyerA, 'GET', `/api/buyer/tracker?${range}`)).json().items.filter((x: any) => x.placementId === main.id || x.product?.includes('Majlis'))
  expect(items.length).toBe(1)
  expect(items[0].status).not.toBe('added')

  // delete: refused while a bid or booking is in progress, then a soft delete once it is over
  const del = () => call(sellerX, 'POST', `/api/seller/media/${m}/delete`)
  expect((await del()).json().error).toBe('This product has bids or bookings in progress. Finish or decline them first, then delete it.')
  await pool.query(`update bids set status = 'withdrawn' where slot_id = $1`, [slots[0].id])
  expect((await del()).statusCode).toBe(200)
  expect((await pool.query(`select archived from outlets where id = $1`, [m])).rows[0].archived).toBe(true) // kept, marked deleted
  expect(await media()).toBeUndefined()
})
