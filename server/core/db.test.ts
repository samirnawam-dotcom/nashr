import { expect, test, vi } from 'vitest'
import pg from 'pg'
import { pool } from './db.js'

// Live log, 18 Dec: "terminating connection due to administrator command" (57P01) on an idle connection crashed the app.
test('the database closing an idle connection does not stop the app; the next query works', async () => {
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
  const c = await pool.connect(); const pid = (await c.query('select pg_backend_pid() pid')).rows[0].pid; c.release() // now idle in the pool
  const other = new pg.Client({ connectionString: process.env.DATABASE_URL }) // from outside the pool, as the host would
  await other.connect()
  try { await other.query('select pg_terminate_backend($1)', [pid]) } finally { await other.end() }
  await new Promise(r => setTimeout(r, 300))
  expect(quiet).toHaveBeenCalledWith(expect.stringContaining('57P01'))
  expect((await pool.query('select 1 one')).rows[0].one).toBe(1)
  quiet.mockRestore()
})
