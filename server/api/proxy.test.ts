import { test, expect } from 'vitest'
import Fastify from 'fastify'
import { trustedHop } from './app.js'

// Which address counts as the visitor's, for rate limits: what they write in X-Forwarded-For themselves never counts (security review).
const ipFor = async (xff: string) => {
  const app = Fastify({ trustProxy: trustedHop })
  app.get('/', async req => req.ip)
  return (await app.inject({ url: '/', headers: { 'x-forwarded-for': xff }, remoteAddress: '127.0.0.1' })).body
}

test('through Cloudflare: the visitor Cloudflare saw, not what they wrote in the header', async () => {
  expect(await ipFor('6.6.6.6, 94.200.1.2, 172.70.1.1')).toBe('94.200.1.2')
  expect(await ipFor('94.200.1.2, 2606:4700:10::ac43:1')).toBe('94.200.1.2')
})

test('straight to the server: the connecting address, whatever the header says', async () => {
  expect(await ipFor('6.6.6.6, 94.200.1.2')).toBe('94.200.1.2')
  expect(await ipFor('6.6.6.6')).toBe('6.6.6.6') // the web server's own entry for the connecting visitor
})
