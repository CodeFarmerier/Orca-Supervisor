// An unanswered review: one reminder to the coordinator after 5 minutes, the user notified after 10.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { config, Supervisor } from '../src/supervisor'

function setup(kind: string, ageMs: number) {
  const orca = { panels: { post: () => {} }, host: { call: async () => undefined }, log: () => {} }
  const s = new Supervisor(orca as any) as any
  const events: string[] = []
  s.remind = async (job: any) => events.push(`remind #${job.pending.seq}`)
  s.notify = () => events.push('notify')
  s.save = async () => events.push('save')
  const job: any = { id: 'ctx_r', title: 't', phase: kind === 'delivery' ? 'review' : kind === 'takeover' ? 'takeover' : 'working', log: [],
    pending: { messageId: 'm1', seq: 2, kind, sentAt: Date.now() - ageMs } }
  return { s, job, events }
}

test('one reminder after 5 minutes, then the user after 10', async () => {
  const minute = 60_000
  let { s, job, events } = setup('delivery', 4 * minute)
  await s.staleCheck(job)
  assert.deepEqual(events, [], 'nothing before 5 minutes')

  job.pending.sentAt = Date.now() - config.remindAfterMs
  await s.staleCheck(job)
  await s.staleCheck(job)
  assert.deepEqual(events, ['remind #2', 'save'], 'reminded once, and saved so a restart does not remind again')

  job.pending.sentAt = Date.now() - config.pendingTimeoutMs
  await s.staleCheck(job)
  await s.staleCheck(job)
  assert.deepEqual(events, ['remind #2', 'save', 'notify'], 'then the user, once')

  // A later review gets its own reminder.
  job.pending = { messageId: 'm2', seq: 3, kind: 'progress', sentAt: Date.now() - config.remindAfterMs }
  await s.staleCheck(job)
  assert.deepEqual(events, ['remind #2', 'save', 'notify', 'remind #3', 'save'])
  ;({ s, job, events } = setup('takeover', config.remindAfterMs))
  await s.staleCheck(job)
  assert.deepEqual(events, [], 'a takeover is not reminded')
})
