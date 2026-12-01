import type { FastifyInstance, FastifyReply } from 'fastify'
import { createHash } from 'node:crypto'
import { pool, tx, type Db } from '../core/db.js'
import { audit } from '../core/audit.js'
import { site } from '../core/mail.js'
import { randomToken, sha256 } from '../auth/crypto.js'
import { rateLimit, type RouteFn } from '../api/app.js'
import type { Session } from '../auth/access.js'

/*
 * OAuth 2.1 for Nashr's MCP connector (MCP authorization spec): Nashr is both the authorization server and the protected
 * resource (/mcp). AI apps register themselves (RFC 7591), send the person to Nashr's consent page with PKCE (S256 only),
 * and swap the one-time code for an hour-long access token and a 30-day refresh token that rotates on every use.
 * The person approves each app once, in Nashr, while signed in (staff with their authenticator), and can disconnect it.
 * Scopes: 'read' (look at everything the person can see) and 'act' (everyday changes); money never moves through an app.
 */
export const SCOPES = ['read', 'act'] as const
const ACCESS_SECONDS = 3600, REFRESH_DAYS = 30, CODE_MINUTES = 10
export const mcpUrl = () => `${site()}/mcp`

/** A redirect an app may register: https anywhere, http only on this computer (RFC 8252), or an app's own scheme. */
export function validRedirect(u: string) {
  let x: URL; try { x = new URL(u) } catch { return false }
  if (x.hash) return false
  if (x.protocol === 'https:') return true
  if (x.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname)
  return /^[a-z][a-z0-9+.-]*:$/.test(x.protocol) && !['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'ftp:', 'ws:', 'wss:'].includes(x.protocol)
}
/** Loopback redirects match on any port (the app picks a free one each time); everything else must match exactly. */
export function sameRedirect(registered: string, asked: string) {
  if (registered === asked) return true
  try {
    const a = new URL(registered), b = new URL(asked)
    return a.protocol === 'http:' && b.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(a.hostname) && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search
  } catch { return false }
}
const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url')
/** 'read' always; 'act' only if asked for. Unknown words are dropped. */
export const normScope = (s: unknown) => (String(s ?? '').split(/\s+/).includes('act') ? 'read act' : 'read')

export async function clientFor(db: Db, id: string, redirect: string) {
  const c = (await db.query(`select id, name, redirect_uris from oauth_clients where id = $1`, [String(id ?? '')])).rows[0]
  if (!c || !(c.redirect_uris as string[]).some(r => sameRedirect(r, String(redirect ?? '')))) return null
  return c as { id: string; name: string; redirect_uris: string[] }
}

/** The person behind a bearer token, as a session the API's own permission checks understand (no view-as, no sign-in-as). */
export async function bearerSession(db: Db, token: string | undefined, at: Date): Promise<(Session & { scope: string; grantId: string }) | null> {
  if (!token) return null
  const g = (await db.query(`select g.id, g.scope, g.last_used_at, u.id user_id, u.company_id, u.role, u.status
      from oauth_grants g join users u on u.id = g.user_id
      where g.access_hash = $1 and g.revoked_at is null and g.access_expires_at > $2`, [sha256(token), at])).rows[0]
  if (!g || g.status !== 'active') return null
  if (!g.last_used_at || at.getTime() - new Date(g.last_used_at).getTime() > 300_000) await db.query(`update oauth_grants set last_used_at = $2 where id = $1`, [g.id, at])
  return { tokenHash: `mcp:${g.id}`, userId: g.user_id, companyId: g.company_id, role: g.role, viewAs: null, scope: g.scope, grantId: g.id }
}

async function issue(db: Db, grant: { id?: string; clientId: string; userId: string; scope: string }, at: Date) {
  const access = randomToken(), refresh = randomToken()
  const accessExp = new Date(at.getTime() + ACCESS_SECONDS * 1000), refreshExp = new Date(at.getTime() + REFRESH_DAYS * 86_400_000)
  if (grant.id) await db.query(`update oauth_grants set access_hash = $2, access_expires_at = $3, refresh_hash = $4, refresh_expires_at = $5 where id = $1`,
    [grant.id, sha256(access), accessExp, sha256(refresh), refreshExp])
  else await db.query(`insert into oauth_grants (client_id, user_id, scope, access_hash, access_expires_at, refresh_hash, refresh_expires_at, created_at)
    values ($1, $2, $3, $4, $5, $6, $7, $8)`, [grant.clientId, grant.userId, grant.scope, sha256(access), accessExp, sha256(refresh), refreshExp, at])
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_SECONDS, refresh_token: refresh, scope: grant.scope }
}

const oauthError = (reply: FastifyReply, code: number, error: string, description: string) =>
  reply.code(code).header('cache-control', 'no-store').send({ error, error_description: description })

/** The OAuth endpoints apps call directly (no cookies, no Origin check: they prove themselves with PKCE and tokens). */
export function oauthEndpoints(app: FastifyInstance, clock: () => Date) {
  const metadata = () => ({
    issuer: site(), authorization_endpoint: `${site()}/oauth/authorize`, token_endpoint: `${site()}/oauth/token`,
    registration_endpoint: `${site()}/oauth/register`, revocation_endpoint: `${site()}/oauth/revoke`,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], scopes_supported: [...SCOPES],
    service_documentation: `${site()}/account#ai-apps`,
  })
  const resource = () => ({ resource: mcpUrl(), authorization_servers: [site()], scopes_supported: [...SCOPES], bearer_methods_supported: ['header'],
    resource_name: 'Nashr', resource_documentation: `${site()}/account#ai-apps` })
  app.get('/.well-known/oauth-authorization-server', async () => metadata())
  app.get('/.well-known/oauth-authorization-server/mcp', async () => metadata())
  app.get('/.well-known/openid-configuration', async () => metadata()) // some apps look here first
  app.get('/.well-known/oauth-protected-resource', async () => resource())
  app.get('/.well-known/oauth-protected-resource/mcp', async () => resource())

  app.register(async scope => {
    // token and revoke take form bodies (RFC 6749); register takes JSON. Both parsed here, apart from the API's strict parsers.
    scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 16 * 1024 },
      (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(String(body)))))

    // Dynamic client registration: public clients only (no secret), redirect addresses checked.
    scope.post('/oauth/register', async (req, reply) => {
      const at = clock()
      if (!(await rateLimit(`oauth-register:${req.ip}`, 10, at.getTime()))) return oauthError(reply, 429, 'slow_down', 'Too many registrations. Try again in a minute.')
      const b = (req.body ?? {}) as any
      const uris: string[] = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : []
      if (!uris.length || uris.length > 10 || !uris.every(validRedirect)) return oauthError(reply, 400, 'invalid_redirect_uri', 'Redirect addresses must be https, or http on this computer.')
      const name = String(b.client_name ?? 'AI app').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 80) || 'AI app'
      const id = `nashr_${randomToken().slice(0, 24)}`
      await pool.query(`insert into oauth_clients (id, name, redirect_uris, created_at) values ($1, $2, $3, $4)`, [id, name, uris, at])
      return reply.code(201).header('cache-control', 'no-store').send({ client_id: id, client_name: name, redirect_uris: uris, token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], client_id_issued_at: Math.floor(at.getTime() / 1000) })
    })

    // The app sends the person here; Nashr shows its own consent page (signing in first if needed).
    scope.get('/oauth/authorize', async (req, reply) => {
      const q = req.query as Record<string, string>
      const c = await clientFor(pool, q.client_id, q.redirect_uri)
      if (!c) return reply.code(400).type('text/plain').send('This app is not registered with Nashr, or its return address does not match. Start again from the app.')
      const back = (error: string) => { const u = new URL(q.redirect_uri); u.searchParams.set('error', error); if (q.state) u.searchParams.set('state', q.state); u.searchParams.set('iss', site()); return reply.redirect(u.toString()) }
      if (q.response_type !== 'code') return back('unsupported_response_type')
      if (!q.code_challenge || q.code_challenge_method !== 'S256') return back('invalid_request')
      const next = new URLSearchParams({ client_id: q.client_id, redirect_uri: q.redirect_uri, code_challenge: q.code_challenge, scope: normScope(q.scope) })
      if (q.state) next.set('state', q.state)
      if (q.resource) next.set('resource', q.resource)
      return reply.redirect(`${site()}/connect?${next}`)
    })

    scope.post('/oauth/token', async (req, reply) => {
      const at = clock(), b = (req.body ?? {}) as Record<string, string>
      if (!(await rateLimit(`oauth-token:${req.ip}`, 30, at.getTime()))) return oauthError(reply, 429, 'slow_down', 'Too many requests. Try again in a minute.')
      // each answer is worked out inside the transaction and sent after it commits, so the token works the moment the app has it
      if (b.grant_type === 'authorization_code') {
        const out = await tx(async db => {
          const c = (await db.query(`select * from oauth_codes where code_hash = $1 for update`, [sha256(String(b.code ?? ''))])).rows[0]
          if (!c || c.used_at || c.expires_at <= at || c.client_id !== b.client_id || c.redirect_uri !== b.redirect_uri) return 'The code is not valid. Start the connection again.'
          if (!b.code_verifier || s256(b.code_verifier) !== c.code_challenge) return 'The code does not match this app.'
          await db.query(`update oauth_codes set used_at = $2 where code_hash = $1`, [c.code_hash, at])
          return issue(db, { clientId: c.client_id, userId: c.user_id, scope: c.scope }, at)
        })
        return typeof out === 'string' ? oauthError(reply, 400, 'invalid_grant', out) : reply.header('cache-control', 'no-store').send(out)
      }
      if (b.grant_type === 'refresh_token') {
        const out = await tx(async db => {
          const g = (await db.query(`select g.* from oauth_grants g join users u on u.id = g.user_id
              where g.refresh_hash = $1 and g.revoked_at is null and g.refresh_expires_at > $2 and u.status = 'active' for update of g`, [sha256(String(b.refresh_token ?? '')), at])).rows[0]
          if (!g || (b.client_id && g.client_id !== b.client_id)) return null
          return issue(db, { id: g.id, clientId: g.client_id, userId: g.user_id, scope: g.scope }, at)
        })
        return out ? reply.header('cache-control', 'no-store').send(out) : oauthError(reply, 400, 'invalid_grant', 'This connection has ended. Connect Nashr again.')
      }
      return oauthError(reply, 400, 'unsupported_grant_type', 'Use authorization_code or refresh_token.')
    })

    // RFC 7009: an app ends its own connection. Always 200, so nothing can be learned from the answer.
    scope.post('/oauth/revoke', async (req) => {
      const t = sha256(String(((req.body ?? {}) as any).token ?? ''))
      await pool.query(`update oauth_grants set revoked_at = $2 where (access_hash = $1 or refresh_hash = $1) and revoked_at is null`, [t, clock()])
      return {}
    })
  })
}

/** The consent page's calls and the person's list of connected apps (ordinary signed-in API routes). */
export function oauthRoutes(route: RouteFn) {
  const ALL = ['buyer', 'seller', 'admin', 'founder'] as any
  route('GET', '/api/oauth/request', ALL, async ({ db, me }, req) => {
    const q = req.query as Record<string, string>
    const c = await clientFor(db, q.client_id, q.redirect_uri)
    if (!c) return { error: 'This app is not registered with Nashr, or its return address does not match. Start again from the app.' }
    const u = (await db.query(`select u.name, u.email, u.role, c.name company from users u join companies c on c.id = u.company_id where u.id = $1`, [me.userId])).rows[0]
    return { app: { name: c.name, returnTo: new URL(q.redirect_uri).host || new URL(q.redirect_uri).protocol }, scope: normScope(q.scope),
      you: { name: u.name, email: u.email, company: u.company, role: u.role } }
  })

  route('POST', '/api/oauth/decide', ALL, async ({ db, at, me }, req) => {
    const b = req.body
    const c = await clientFor(db, b.client_id, b.redirect_uri)
    if (!c) return { error: 'This app is not registered with Nashr, or its return address does not match.' }
    const u = new URL(b.redirect_uri)
    if (b.state) u.searchParams.set('state', b.state)
    u.searchParams.set('iss', site())
    if (!b.approve) { u.searchParams.set('error', 'access_denied'); return { redirect: u.toString() } }
    if (!b.code_challenge) return { error: 'The app did not send a PKCE challenge. Start again from the app.' }
    const code = randomToken(), scope = normScope(b.scope)
    await db.query(`insert into oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, resource, expires_at)
      values ($1, $2, $3, $4, $5, $6, $7, $8)`, [sha256(code), c.id, me.userId, b.redirect_uri, b.code_challenge, scope, b.resource ?? null, new Date(at.getTime() + CODE_MINUTES * 60_000)])
    await audit(db, `user:${me.userId}`, 'ai_app.connected', 'user', me.userId, { app: c.name, scope }, at)
    u.searchParams.set('code', code)
    return { redirect: u.toString() }
  }, { type: 'object', required: ['client_id', 'redirect_uri', 'approve'], additionalProperties: false, properties: {
    client_id: { type: 'string', maxLength: 200 }, redirect_uri: { type: 'string', maxLength: 2000 }, approve: { type: 'boolean' },
    code_challenge: { type: 'string', maxLength: 200 }, scope: { type: 'string', maxLength: 50 }, state: { type: 'string', maxLength: 2000 }, resource: { type: 'string', maxLength: 500 } } })

  route('GET', '/api/me/ai-apps', ALL, async ({ db, me, at }) =>
    (await db.query(`select g.id, c.name, g.scope, g.created_at, g.last_used_at from oauth_grants g join oauth_clients c on c.id = g.client_id
      where g.user_id = $1 and g.revoked_at is null and g.refresh_expires_at > $2 order by g.created_at desc`, [me.userId, at])).rows
      .map(r => ({ id: r.id, name: r.name, canAct: r.scope.includes('act'), connectedAt: r.created_at, lastUsedAt: r.last_used_at })))

  route('POST', '/api/me/ai-apps/:id/disconnect', ALL, async ({ db, me, at }, req) => {
    const r = await db.query(`update oauth_grants set revoked_at = $3 where id = $1 and user_id = $2 and revoked_at is null returning id`, [req.params.id, me.userId, at])
    if (r.rowCount) await audit(db, `user:${me.userId}`, 'ai_app.disconnected', 'user', me.userId, { grant: req.params.id }, at)
    return { ok: true }
  })
}
