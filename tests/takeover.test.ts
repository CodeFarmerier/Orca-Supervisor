// After the coordinator replies TAKEOVER itself, the supervisor must keep reading its inbox for DONE.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { awaitsReply, Supervisor } from '../src/supervisor'

test('a feature taken over keeps the inbox open until DONE', async () => {
  const orca = { panels: { post: () => {} }, host: { call: async () => undefined }, log: () => {} }
  const s = new Supervisor(orca as any) as any
  s.notify = () => {}
  const job: any = {
    id: 'ctx_t', repo: 'r', root: '/r', agent: 'dsh', phase: 'review', rounds: 3, seq: 21, startedAt: Date.now(), log: [],
    pending: { messageId: 'm21', seq: 21, kind: 'delivery', sentAt: Date.now() }
  }
  s.state = { handle: 'term_x', jobs: [job] }
  await s.verdict(job, 21, 'TAKEOVER 主控接手')
  assert.equal(job.pending, null)
  assert.equal(job.phase, 'takeover')
  assert.ok(awaitsReply(job), 'DONE is still to come')
  await s.verdict(job, 21, 'DONE')
  assert.equal(job.phase, 'closed')
  assert.ok(!awaitsReply(job))
})
