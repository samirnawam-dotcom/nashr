import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, test } from 'vitest'
import { pool, tx } from '../core/db.js'
import { buildApp, resetRateLimits } from '../api/app.js'
import { FakeProvider } from '../payments/provider.js'
import { acceptInvite, approveAccess, inviteStaff, requestAccess } from '../auth/access.js'
import { totp } from '../auth/crypto.js'
import { createPlacement, generateSlots } from '../catalog/placements.js'
import { AED, T, briefFor, reset } from '../test/helpers.js'
import { DiskStorage } from '../files/storage.js'
import { INTERNAL, MCP_HEADER, MCP_TOKEN } from './mcp.js'

let now = T('2026-11-01T08:00:00Z')
const provider = new FakeProvider()
const app = buildApp({ provider, clock: () => now, storage: new DiskStorage(mkdtempSync(join(tmpdir(), 'nashr-files-'))) })
const PASS = 'correct horse battery staple'
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
type Who = { cookie: string; companyId: string; userId: string }
let admin: Who, buyerA: Who, buyerB: Who, sellerX: Who, slotX: string

async function signIn(email: string, code?: string) {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PASS, totpCode: code } })
  expect(r.statusCode, r.body).toBe(200)
  return String(r.headers['set-cookie']).split(';')[0]
}
const userOf = async (email: string) => (await pool.query(`select id, company_id from users where email = $1`, [email])).rows[0]
async function member(company: string, email: string, type: 'brand' | 'media_outlet'): Promise<Who> {
  const id = await tx(c => requestAccess(c, { name: 'Sara', email, phone: '+971500000000', role: 'Manager', company, companyType: type }, now))
  const { inviteToken } = await tx(c => approveAccess(c, id, 'admin:test', now))
  await tx(c => acceptInvite(c, { token: inviteToken, password: PASS, acceptTerms: true }, now))
  const u = await userOf(email)
  return { cookie: await signIn(email), companyId: u.company_id, userId: u.id }
}
async function staff(email: string): Promise<Who> {
  const { inviteToken } = await tx(c => inviteStaff(c, { email, name: 'Ops', role: 'admin' }, 'system', now))
  const first: any = await tx(c => acceptInvite(c, { token: inviteToken, password: PASS, acceptTerms: true }, now))
  await tx(c => acceptInvite(c, { token: inviteToken, password: PASS, acceptTerms: true, totpCode: totp(first.totpSecret, now) }, now))
  const u = await userOf(email)
  return { cookie: await signIn(email, totp(first.totpSecret, now)), companyId: u.company_id, userId: u.id }
}
const call = (who: Who | null, method: any, url: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as any, headers: who ? { cookie: who.cookie } : {} })

/** The whole OAuth dance an AI app does: register, send the person to consent, swap the code (PKCE) for tokens. */
async function connect(who: Who, scope = 'read act', name = 'Claude') {
  const reg = await app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: name, redirect_uris: [REDIRECT] } })
  expect(reg.statusCode, reg.body).toBe(201)
  const clientId = reg.json().client_id
  const verifier = 'v'.repeat(20) + Math.random().toString(36).slice(2) + 'x'.repeat(30)
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', scope, state: 'st8' })
  const auth = await app.inject({ method: 'GET', url: `/oauth/authorize?${q}` })
  expect(auth.statusCode).toBe(302)
  expect(String(auth.headers.location)).toContain('/connect?')
  const seen = (await call(who, 'GET', `/api/oauth/request?client_id=${clientId}&redirect_uri=${encodeURIComponent(REDIRECT)}&scope=${encodeURIComponent(scope)}`)).json()
  expect(seen.app.name).toBe(name)
  const d = (await call(who, 'POST', '/api/oauth/decide', { client_id: clientId, redirect_uri: REDIRECT, approve: true, code_challenge: challenge, scope, state: 'st8' })).json()
  const back = new URL(d.redirect)
  expect(back.searchParams.get('state')).toBe('st8')
  const code = back.searchParams.get('code')!
  const tok = await app.inject({ method: 'POST', url: '/oauth/token', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier }).toString() })
  expect(tok.statusCode, tok.body).toBe(200)
  return { ...tok.json(), clientId, code, verifier }
}
let seq = 0
async function rpc(token: string, method: string, params?: unknown, origin?: string) {
  const r = await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}`, ...(origin ? { origin } : {}) }, payload: { jsonrpc: '2.0', id: ++seq, method, params } })
  return { status: r.statusCode, body: r.json(), headers: r.headers }
}
const tool = async (token: string, name: string, args: object = {}) => {
  const r = await rpc(token, 'tools/call', { name, arguments: args })
  expect(r.status, JSON.stringify(r.body)).toBe(200)
  const res = r.body.result ?? {}
  return { error: res.isError ? res.content[0].text as string : null, data: res.isError ? null : (() => { try { return JSON.parse(res.content[0].text) } catch { return res.content[0].text } })() }
}
const names = async (token: string) => (await rpc(token, 'tools/list')).body.result.tools.map((t: any) => t.name) as string[]

beforeEach(async () => {
  now = T('2026-11-01T08:00:00Z')
  await reset(); await resetRateLimits(); provider.reset()
  admin = await staff('ops@nashr.ae')
  buyerA = await member('Northwind Fintech', 'sara@northwind.ae', 'brand')
  buyerB = await member('Al Futtaim', 'ali@alfuttaim.ae', 'brand')
  sellerX = await member('Skyline FM', 'sales@skyline.ae', 'media_outlet')
  await pool.query(`update companies set payouts_enabled = true, vat_registered = true where id = $1`, [sellerX.companyId])
  const outlet = (await pool.query(`insert into outlets (company_id, name, channel) values ($1, 'Skyline FM', 'radio') returning id`, [sellerX.companyId])).rows[0].id
  const placement = await tx(c => createPlacement(c, { outletId: outlet, name: 'Morning Markets', saleType: 'auction', days: [1, 2, 3, 4, 5],
    startsAt: '06:30', endsAt: '09:00', breaks: [{ label: 'Break 2', at: '07:15', seconds: 30 }], startingPrice: AED(3_500), buyNowPrice: AED(5_500),
    reservePrice: AED(4_000), creativeLeadHours: 48, closeLeadHours: 120 }, 'seller', now))
  await tx(c => generateSlots(c, placement, '2026-11-09', 1, now))
  slotX = (await pool.query(`select id from slots where placement_id = $1`, [placement])).rows[0].id
})

describe('MCP connector: discovery and sign-in', () => {
  test('metadata is published; /mcp without a token asks for one', async () => {
    const as = (await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' })).json()
    expect(as.code_challenge_methods_supported).toEqual(['S256'])
    expect(as.token_endpoint).toMatch(/\/oauth\/token$/)
    const pr = (await app.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource/mcp' })).json()
    expect(pr.resource).toMatch(/\/mcp$/)
    const r = await app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'initialize' } })
    expect(r.statusCode).toBe(401)
    expect(String(r.headers['www-authenticate'])).toContain('resource_metadata=')
    // a Nashr cookie is not a token: the connector never uses cookies
    expect((await app.inject({ method: 'POST', url: '/mcp', headers: { cookie: buyerA.cookie }, payload: { jsonrpc: '2.0', id: 1, method: 'ping' } })).statusCode).toBe(401)
  })

  test('registration refuses unsafe return addresses; the code needs the right PKCE verifier, once', async () => {
    for (const bad of ['http://evil.example/cb', 'javascript:alert(1)', 'https://x.example/cb#frag'])
      expect((await app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'X', redirect_uris: [bad] } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'CLI', redirect_uris: ['http://localhost:3333/callback'] } })).statusCode).toBe(201)
    const c = await connect(buyerA)
    const again = await app.inject({ method: 'POST', url: '/oauth/token', payload: { grant_type: 'authorization_code', code: c.code, redirect_uri: REDIRECT, client_id: c.clientId, code_verifier: c.verifier } })
    expect(again.json().error).toBe('invalid_grant') // a code works once
    // a wrong verifier is refused
    const reg = (await app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Y', redirect_uris: [REDIRECT] } })).json()
    const d = (await call(buyerA, 'POST', '/api/oauth/decide', { client_id: reg.client_id, redirect_uri: REDIRECT, approve: true, code_challenge: 'abc', scope: 'read' })).json()
    const code = new URL(d.redirect).searchParams.get('code')
    expect((await app.inject({ method: 'POST', url: '/oauth/token', payload: { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: 'wrong-verifier-wrong-verifier-wrong-verifier' } })).json().error).toBe('invalid_grant')
    // another app's return address is refused before anything is shown
    expect((await call(buyerA, 'GET', `/api/oauth/request?client_id=${reg.client_id}&redirect_uri=${encodeURIComponent('https://evil.example/cb')}`)).json().error).toMatch('not registered')
    // saying no sends the person back with access_denied
    const no = (await call(buyerA, 'POST', '/api/oauth/decide', { client_id: reg.client_id, redirect_uri: REDIRECT, approve: false })).json()
    expect(new URL(no.redirect).searchParams.get('error')).toBe('access_denied')
  })

  test('refresh tokens rotate; disconnecting or suspending the person ends the connection', async () => {
    const c = await connect(buyerA)
    const r1 = await app.inject({ method: 'POST', url: '/oauth/token', payload: { grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.clientId } })
    expect(r1.statusCode).toBe(200)
    const fresh = r1.json()
    expect((await app.inject({ method: 'POST', url: '/oauth/token', payload: { grant_type: 'refresh_token', refresh_token: c.refresh_token } })).json().error).toBe('invalid_grant')
    expect((await rpc(c.access_token, 'ping')).status).toBe(401) // the old access token went with the rotation
    expect((await rpc(fresh.access_token, 'ping')).status).toBe(200)
    // expiry: an hour
    now = new Date(now.getTime() + 3601_000)
    expect((await rpc(fresh.access_token, 'ping')).status).toBe(401)
    now = T('2026-11-01T08:00:00Z')
    const apps = (await call(buyerA, 'GET', '/api/me/ai-apps')).json()
    expect(apps).toMatchObject([{ name: 'Claude', canAct: true }])
    await call(buyerA, 'POST', `/api/me/ai-apps/${apps[0].id}/disconnect`)
    expect((await rpc(fresh.access_token, 'ping')).status).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/oauth/token', payload: { grant_type: 'refresh_token', refresh_token: fresh.refresh_token } })).json().error).toBe('invalid_grant')
    // another person's connections are not theirs to end
    const b = await connect(buyerB)
    const bApp = (await call(buyerB, 'GET', '/api/me/ai-apps')).json()[0]
    await call(buyerA, 'POST', `/api/me/ai-apps/${bApp.id}/disconnect`)
    expect((await rpc(b.access_token, 'ping')).status).toBe(200)
    await pool.query(`update users set status = 'suspended' where id = $1`, [buyerB.userId])
    expect((await rpc(b.access_token, 'ping')).status).toBe(401)
  })
})

describe('MCP connector: each role sees and does what the person can', () => {
  test('a buyer: buyer tools only, their own data, money only as a link', async () => {
    const c = await connect(buyerA)
    const init = await rpc(c.access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }, 'https://claude.ai')
    expect(init.body.result.serverInfo.name).toBe('nashr')
    expect(init.headers['access-control-allow-origin']).toBe('*')
    const list = await names(c.access_token)
    expect(list).toEqual(expect.arrayContaining(['search_media', 'list_bookings', 'add_to_campaign', 'prepare_purchase']))
    expect(list).not.toContain('accept_booking'); expect(list).not.toContain('approve_access_request')
    expect((await tool(c.access_token, 'get_my_account')).data.aiConnection).toEqual({ as: 'buyer', mayChangeThings: true, mayMoveMoney: false })
    const found = (await tool(c.access_token, 'search_media', { channels: ['radio'], from: '2026-11-09', to: '2026-11-09' })).data
    expect(found.items.map((i: any) => i.id)).toContain(slotX)
    // money: a link to confirm in Nashr, with the listing as it stands
    const p = (await tool(c.access_token, 'prepare_purchase', { listingId: slotX, amountAED: 5500 })).data
    expect(p.openInNashr).toMatch(new RegExp(`/calendar\\?slot=${slotX}$`))
    expect(p.note).toMatch('does not let AI apps move money')
    // a booking of another company looks like it does not exist
    const deal = (await call(buyerB, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerB.companyId) })).json().id
    expect((await tool(c.access_token, 'get_booking', { bookingId: deal })).error).toBe('Not found.')
    expect((await tool(c.access_token, 'send_booking_message', { bookingId: deal, message: 'hello' })).error).toMatch(/Not found|not yours/i)
    // a tool for another role is unknown
    expect((await rpc(c.access_token, 'tools/call', { name: 'approve_access_request', arguments: { requestId: deal } })).body.error.code).toBe(-32602)
    // everyday change: a product added to the buyer's campaign plan, recorded under the person
    const placement = (await pool.query(`select placement_id from slots where id = $1`, [slotX])).rows[0].placement_id
    const campaign = (await call(buyerA, 'POST', '/api/campaigns', { name: 'Ramadan', startDate: '2026-11-02', endDate: '2026-11-30', brief: briefFor(buyerA.companyId) })).json().id
    expect((await tool(c.access_token, 'add_to_campaign', { campaignId: campaign, productId: placement, listingId: slotX })).error).toBeNull()
    expect((await pool.query(`select count(*)::int n from campaign_lines where campaign_id = $1`, [campaign])).rows[0].n).toBe(1)
    expect((await pool.query(`select count(*)::int n from audit_log where action = 'ai_app.action' and actor = $1`, [`user:${buyerA.userId}`])).rows[0].n).toBe(1)
    // another buyer's campaign is out of reach
    const theirs = (await call(buyerB, 'POST', '/api/campaigns', { name: 'B', startDate: '2026-11-02', endDate: '2026-11-30', brief: briefFor(buyerB.companyId) })).json().id
    expect((await tool(c.access_token, 'add_to_campaign', { campaignId: theirs, productId: placement })).error).toBe('Not found.')
  })

  test('a look-only connection cannot change anything, even by calling the API itself', async () => {
    const c = await connect(buyerA, 'read')
    const list = await names(c.access_token)
    expect(list).toContain('search_media'); expect(list).not.toContain('add_to_campaign')
    const placement = (await pool.query(`select placement_id from slots where id = $1`, [slotX])).rows[0].placement_id
    const campaign = (await call(buyerA, 'POST', '/api/campaigns', { name: 'Ramadan', startDate: '2026-11-02', endDate: '2026-11-30', brief: briefFor(buyerA.companyId) })).json().id
    expect((await tool(c.access_token, 'add_to_campaign', { campaignId: campaign, productId: placement })).error).toMatch('only look')
    const r = await app.inject({ method: 'POST', url: `/api/campaigns/${campaign}/lines`, headers: { [MCP_HEADER]: INTERNAL, [MCP_TOKEN]: c.access_token }, payload: { placementId: placement } })
    expect(r.statusCode).toBe(403)
  })

  test('money routes are closed to AI connections, whatever they are allowed', async () => {
    const c = await connect(buyerA)
    for (const [method, url, body] of [['POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) }], ['POST', `/api/slots/${slotX}/bids`, { amount: AED(4000) }]] as const) {
      const r = await app.inject({ method, url, headers: { [MCP_HEADER]: INTERNAL, [MCP_TOKEN]: c.access_token }, payload: body })
      expect(r.statusCode, url + ' ' + r.body).toBe(403)
      expect(r.json().error).toBe('AI apps cannot do this. Do it in Nashr.')
    }
    expect((await pool.query(`select count(*)::int n from deals`)).rows[0].n).toBe(0)
    // the internal header without Nashr's own secret is just ignored (a cookie-less request is then signed out)
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { [MCP_HEADER]: 'guess', [MCP_TOKEN]: c.access_token } })).statusCode).toBe(401)
  })

  test('a publisher: decides requests within the team rights the company gave them', async () => {
    const deal = (await call(buyerA, 'POST', `/api/slots/${slotX}/buy-now`, { brief: briefFor(buyerA.companyId) })).json().id
    const c = await connect(sellerX)
    const list = await names(c.access_token)
    expect(list).toEqual(expect.arrayContaining(['list_requests', 'accept_booking', 'decline_booking', 'earnings']))
    expect(list).not.toContain('search_media')
    expect((await tool(c.access_token, 'list_requests')).data.map((r: any) => r.id ?? r.dealId)).toContain(deal)
    await pool.query(`update users set can_decide = false where id = $1`, [sellerX.userId])
    expect((await tool(c.access_token, 'accept_booking', { bookingId: deal })).error).toMatch('right to decide')
    await pool.query(`update users set can_decide = true where id = $1`, [sellerX.userId])
    expect((await tool(c.access_token, 'accept_booking', { bookingId: deal })).error).toBeNull()
    expect((await pool.query(`select status from deals where id = $1`, [deal])).rows[0].status).not.toBe('pending_seller')
  })

  test('Nashr staff: the team\'s tools; approving a request works; buyers cannot reach them', async () => {
    const reqId = (await call(null, 'POST', '/api/access-requests', { name: 'Huda', email: 'huda@brandco.ae', phone: '+971501112222', company: 'Brand Co', companyType: 'brand' })).json().id
    const c = await connect(admin)
    const list = await names(c.access_token)
    expect(list).toEqual(expect.arrayContaining(['admin_overview', 'list_access_requests', 'approve_access_request', 'list_all_bookings', 'prepare_intervention']))
    expect(list).not.toContain('list_bookings')
    expect((await tool(c.access_token, 'list_access_requests')).data.find((r: any) => r.id === reqId).status).toBe('pending')
    expect((await tool(c.access_token, 'approve_access_request', { requestId: reqId })).error).toBeNull()
    expect((await pool.query(`select status from access_requests where id = $1`, [reqId])).rows[0].status).toBe('approved')
    const b = await connect(buyerA)
    expect((await rpc(b.access_token, 'tools/call', { name: 'admin_overview', arguments: {} })).body.error.code).toBe(-32602)
    const r = await app.inject({ method: 'GET', url: '/api/admin/overview', headers: { [MCP_HEADER]: INTERNAL, [MCP_TOKEN]: b.access_token } })
    expect(r.statusCode).toBe(403)
  })

  test('arguments are checked before anything runs', async () => {
    const c = await connect(buyerA)
    expect((await tool(c.access_token, 'get_booking', {})).error).toBe('Missing bookingId.')
    expect((await tool(c.access_token, 'get_booking', { bookingId: '../admin' })).error).toBe('bookingId is not a valid id.')
    expect((await tool(c.access_token, 'search_media', { channels: 'radio' })).error).toBe('channels must be a list.')
    expect((await tool(c.access_token, 'search_media', { evil: 1 })).error).toBe('Unknown argument evil.')
  })
})
