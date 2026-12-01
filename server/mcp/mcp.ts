import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { randomBytes } from 'node:crypto'
import { pool, tx } from '../core/db.js'
import { audit } from '../core/audit.js'
import { site } from '../core/mail.js'
import { rateLimit } from '../api/app.js'
import { bearerSession } from './oauth.js'
import { TOOLS, pageUrl, whoFor, type Tool } from './tools.js'

/*
 * Nashr's MCP server (Streamable HTTP, JSON responses, no server-side session): POST /mcp with a bearer token from Nashr's
 * OAuth. Each tool call is made to Nashr's own API, inside this process, as the connected person: the request carries a
 * per-process secret (so nothing outside can claim it) and the person's token, and the API's usual checks decide.
 */
export const INTERNAL = randomBytes(32).toString('hex')
export const MCP_HEADER = 'x-nashr-ai', MCP_TOKEN = 'x-nashr-ai-token'
const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const MAX_TEXT = 60_000 // characters per tool result: enough for any list, small enough for an AI's context

const INSTRUCTIONS = `Nashr is the UAE marketplace where brands, agencies and PR teams book advertising with media outlets (radio, TV, print, digital, podcasts, social).
You act for the signed-in person and see exactly what they see in Nashr. Call get_my_account first.
Money amounts in results are in fils: divide by 100 for AED. Times are UTC; the UAE is UTC+4.
You cannot move money: bids, purchases, offers, payments, proof approvals, refunds and payouts are confirmed by the person in Nashr. Use the prepare_* tools to give them the link.
Before any change (sending a message, accepting or declining, creating a campaign, approving a request), show the person what you will do and get their go-ahead.`

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })
const ok = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result })

function schemaOf(t: Tool) {
  return { type: 'object', properties: t.input, ...(t.required?.length ? { required: t.required } : {}), additionalProperties: false }
}
const describe = (t: Tool) => ({ name: t.name, title: t.title, description: t.description, inputSchema: schemaOf(t),
  annotations: { title: t.title, readOnlyHint: t.scope === 'read', destructiveHint: false, openWorldHint: false, idempotentHint: t.scope === 'read' } })

/** Light checks on a tool's arguments (the API validates again, strictly). */
function badArgs(t: Tool, a: Record<string, unknown>) {
  for (const k of t.required ?? []) if (a[k] == null || a[k] === '') return `Missing ${k}.`
  for (const k of Object.keys(a)) if (!(k in t.input)) return `Unknown argument ${k}.`
  for (const [k, s] of Object.entries(t.input)) {
    const v = a[k]; if (v == null) continue
    if (s.enum && !s.enum.includes(v)) return `${k} must be one of: ${s.enum.join(', ')}.`
    if (s.type === 'string' && typeof v !== 'string') return `${k} must be text.`
    if (s.type === 'number' && (typeof v !== 'number' || !Number.isFinite(v))) return `${k} must be a number.`
    if (s.type === 'boolean' && typeof v !== 'boolean') return `${k} must be true or false.`
    if (s.type === 'array' && !Array.isArray(v)) return `${k} must be a list.`
    if (typeof v === 'string' && (s.maxLength ? v.length > s.maxLength : v.length > 4000)) return `${k} is too long.`
    if (k.endsWith('Id') && typeof v === 'string' && !/^[\w-]{1,100}$/.test(v)) return `${k} is not a valid id.`
  }
  return null
}

const text = (v: unknown) => { let s = typeof v === 'string' ? v : JSON.stringify(v, null, 1); if (s.length > MAX_TEXT) s = s.slice(0, MAX_TEXT) + '\n… (cut short: narrow the search to see the rest)'; return s }

export function mcpEndpoint(app: FastifyInstance, clock: () => Date) {
  const cors = (reply: FastifyReply) => reply.header('access-control-allow-origin', '*')
    .header('access-control-allow-headers', 'authorization, content-type, mcp-protocol-version, mcp-session-id, last-event-id')
    .header('access-control-allow-methods', 'GET, POST, OPTIONS').header('access-control-expose-headers', 'www-authenticate, mcp-session-id')
  const challenge = (reply: FastifyReply, error?: string) => cors(reply).code(401)
    .header('www-authenticate', `Bearer resource_metadata="${site()}/.well-known/oauth-protected-resource/mcp"${error ? `, error="${error}"` : ''}, scope="read act"`)
    .send(rpcError(null, -32001, 'Connect your Nashr account first.'))

  for (const p of ['/mcp', '/oauth/token', '/oauth/register', '/oauth/revoke', '/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'])
    app.options(p, async (_req, reply) => cors(reply).code(204).send())
  app.get('/mcp', async (_req, reply) => cors(reply).code(405).header('allow', 'POST').send({ error: 'Nashr\'s MCP server answers POST requests (Streamable HTTP, JSON responses).' }))

  app.post('/mcp', async (req: FastifyRequest, reply) => {
    const at = clock()
    const auth = String(req.headers.authorization ?? '')
    const token = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim()
    if (!token) return challenge(reply)
    const who = await bearerSession(pool, token, at)
    if (!who) return challenge(reply, 'invalid_token')
    const role = whoFor(who.role)
    if (!role) return cors(reply).code(403).send(rpcError(null, -32003, 'This account cannot use Nashr\'s AI connector.'))
    if (!(await rateLimit(`mcp:${who.grantId}`, 120, at.getTime()))) return cors(reply).code(429).send(rpcError(null, -32005, 'Too many requests. Try again in a minute.'))
    cors(reply)

    const body = req.body as any
    const one = async (m: any) => {
      if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return rpcError(m?.id, -32600, 'Invalid request.')
      if (m.id === undefined) return null // a notification (initialized, cancelled, ...): nothing to answer
      const canAct = who.scope.split(' ').includes('act')
      const mine = TOOLS.filter(t => t.who.includes(role) && (t.scope === 'read' || canAct))
      switch (m.method) {
        case 'initialize': {
          const asked = m.params?.protocolVersion
          return ok(m.id, { protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'nashr', title: 'Nashr', version: process.env.NASHR_BUILD ?? 'dev', websiteUrl: site() }, instructions: INSTRUCTIONS })
        }
        case 'ping': return ok(m.id, {})
        case 'tools/list': return ok(m.id, { tools: mine.map(describe) })
        case 'resources/list': return ok(m.id, { resources: [] })
        case 'prompts/list': return ok(m.id, { prompts: [] })
        case 'tools/call': {
          const name = m.params?.name, args = m.params?.arguments ?? {}
          const t = TOOLS.find(x => x.name === name)
          if (!t || !t.who.includes(role)) return rpcError(m.id, -32602, `Unknown tool: ${String(name).slice(0, 60)}.`)
          if (t.scope === 'act' && !canAct) return ok(m.id, { isError: true, content: [{ type: 'text', text: 'This connection may only look, not change things. Reconnect Nashr and allow everyday actions to do this.' }] })
          if (typeof args !== 'object' || Array.isArray(args)) return rpcError(m.id, -32602, 'Arguments must be an object.')
          const bad = badArgs(t, args); if (bad) return ok(m.id, { isError: true, content: [{ type: 'text', text: bad }] })
          const result = await run(app, t, args, token, { role, canAct })
          if (t.scope === 'act' && !result.isError)
            await tx(db => audit(db, `user:${who.userId}`, 'ai_app.action', 'user', who.userId, { tool: t.name, grant: who.grantId }, at))
          return ok(m.id, result)
        }
        default: return rpcError(m.id, -32601, `Method not found: ${m.method}`)
      }
    }
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.slice(0, 20).map(one))).filter(Boolean)
      return out.length ? out : reply.code(202).send()
    }
    const out = await one(body)
    return out ?? reply.code(202).send()
  })
}

/** One tool: the API call(s) as the person, and the answer as text (or the error the API gave, word for word). */
async function run(app: FastifyInstance, t: Tool, a: any, token: string, conn: { role: string; canAct: boolean }) {
  const call = async (c: { method: string; path: string; query?: Record<string, unknown>; body?: unknown }) => {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(c.query ?? {})) if (v != null && v !== '' && !(typeof v === 'number' && !Number.isFinite(v))) qs.set(k, String(v))
    const r = await app.inject({ method: c.method as any, url: c.path + (qs.size ? `?${qs}` : ''),
      headers: { [MCP_HEADER]: INTERNAL, [MCP_TOKEN]: token, ...(c.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(c.body !== undefined ? { payload: JSON.stringify(c.body) } : {}) })
    let json: any; try { json = r.json() } catch { json = r.body }
    return { status: r.statusCode, json }
  }
  if (t.link) {
    const l = t.link(a), url = pageUrl(l.path)
    const look = l.check ? await call(l.check) : null
    if (look && look.status >= 400) return { isError: true, content: [{ type: 'text', text: look.json?.error ?? 'Not found.' }] }
    return { content: [{ type: 'text', text: text({ openInNashr: url, note: l.note, current: look?.json }) }], structuredContent: { openInNashr: url } }
  }
  const r = await call(t.call!(a))
  if (r.status >= 400) return { isError: true, content: [{ type: 'text', text: r.json?.error ? `${r.json.error}${r.json.details ? ` (${r.json.details.join(', ')})` : ''}` : `Nashr answered ${r.status}.` }] }
  const extra = t.name === 'get_my_account' ? { aiConnection: { as: conn.role === 'seller' ? 'publisher' : conn.role, mayChangeThings: conn.canAct, mayMoveMoney: false } } : {}
  return { content: [{ type: 'text', text: text(Object.keys(extra).length ? { ...r.json, ...extra } : r.json) }] }
}
