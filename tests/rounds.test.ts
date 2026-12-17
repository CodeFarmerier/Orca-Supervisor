// Only a rejected delivery uses a correction round; FIX while the worker runs only steers it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Supervisor } from '../src/supervisor'

test('mid-work FIX steers, delivery FIX uses rounds, the last one calls the takeover', async () => {
  const orca = { panels: { post: () => {} }, host: { call: async () => undefined }, log: () => {} }
  const s = new Supervisor(orca as any) as any
  const mailed: string[] = []
  s.mail = async (job: any, kind: string) => {
    mailed.push(kind)
    job.pending = { messageId: 'm', seq: ++job.seq, kind, sentAt: Date.now() }
  }
  s.watch = () => {}
  s.notify = () => {}
  const job: any = { id: 'ctx_r', repo: 'r', root: '/r', agent: 'dsh', phase: 'working', rounds: 0, seq: 0, startedAt: Date.now(), log: [], pending: null }
  s.state = { handle: 'term_x', jobs: [job] }
  const review = (kind: string) => {
    job.seq++
    job.pending = { messageId: `m${job.seq}`, seq: job.seq, kind, sentAt: Date.now() }
    if (kind === 'delivery') job.phase = 'review'
    return job.seq
  }

  for (let i = 0; i < 5; i++) await s.verdict(job, review('progress'), 'FIX: steer')
  await s.verdict(job, review('alert'), 'FIX: steer after a stall alert')
  assert.equal(job.rounds, 0)
  assert.equal(job.steers, 6)
  assert.equal(job.phase, 'working')
  assert.equal(s.ledger.stats.dsh.steers, 6)

  for (const n of [1, 2, 3]) {
    await s.verdict(job, review('delivery'), 'FIX: rework')
    assert.equal(job.rounds, n)
    assert.equal(job.phase, 'working')
  }
  assert.deepEqual(mailed, ['alert'], 'the 5th mid-work FIX asks whether the worker is converging')
  await s.verdict(job, review('delivery'), 'FIX: still wrong')
  assert.equal(job.phase, 'takeover')
  assert.deepEqual(mailed, ['alert', 'takeover'])
})
