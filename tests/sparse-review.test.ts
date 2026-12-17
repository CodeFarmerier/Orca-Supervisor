// Mid-work the coordinator gets one early direction check, then silence until delivery unless a check
// newly fails; every 5th mid-work FIX asks whether the worker is converging.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { capture } from '../src/evidence'
import { config, failingOf, Supervisor } from '../src/supervisor'

const fakeOrca = () => ({ panels: { post: () => {} }, host: { call: async () => undefined }, log: () => {}, storage: { set: () => {} } })

test('one direction check after the delay, then quiet until REPLAN or "Review now"', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sup-sparse-'))
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' })
    git('init', '-q')
    writeFileSync(join(root, 'a.js'), 'a\n')
    git('add', '.')
    git('commit', '-qm', 'one')
    const baseline = await capture(root)

    const s = new Supervisor(fakeOrca() as any) as any
    const sent: string[] = []
    const scheduled: number[] = []
    s.schedule = (_root: string, ms: number) => scheduled.push(ms)
    s.watch = () => {}
    s.mail = async (job: any, kind: string, ev: any) => {
      sent.push(kind)
      job.seq++
      job.lastReportAt = Date.now()
      job.pending = { messageId: 'm', seq: job.seq, kind, sentAt: Date.now() }
      if (ev) {
        job.lastFingerprint = ev.fingerprint
        job.reported = ev.hashes
        job.failingSent = failingOf(ev.checks)
      }
    }
    const now = Date.now()
    const job: any = {
      id: 'ctx_sparse', root, scope: ['.'], baseline, phase: 'working', seq: 0, rounds: 0, lastReportAt: 0, lastFingerprint: null,
      reported: null, dispatchBase: baseline.files, startedAt: now, earlyFrom: now, log: [], pending: null, agent: 'dsh', repo: 'r'
    }
    s.state = { handle: null, jobs: [job] }

    writeFileSync(join(root, 'a.js'), '1\n')
    await s.progress(job)
    assert.deepEqual(sent, [], 'nothing before the delay')
    assert.ok(scheduled.length && scheduled[0] > 0 && scheduled[0] <= config.earlyReviewMs, 'the check is scheduled for when it is due')

    job.earlyFrom = now - config.earlyReviewMs
    await s.progress(job)
    assert.deepEqual(sent, ['progress'], 'the direction check goes out once due')
    await s.verdict(job, job.seq, 'OK')

    for (const n of [2, 3, 4]) {
      writeFileSync(join(root, 'a.js'), `${n}\n`)
      await s.progress(job)
    }
    assert.deepEqual(sent, ['progress'], 'later changes are not reviewed')

    await s.verdict(job, job.seq, 'REPLAN: narrower task')
    job.earlyFrom = Date.now() - config.earlyReviewMs
    writeFileSync(join(root, 'a.js'), '5\n')
    await s.progress(job)
    assert.deepEqual(sent, ['progress', 'progress'], 'a REPLAN gets its own direction check')
    await s.verdict(job, job.seq, 'OK')

    writeFileSync(join(root, 'a.js'), '6\n')
    await s.progress(job)
    assert.equal(sent.length, 2)
    await s.reviewNow(job.id)
    assert.deepEqual(sent, ['progress', 'progress', 'progress'], '"Review now" always sends')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('every 5th mid-work FIX sends an attention mail', async () => {
  const s = new Supervisor(fakeOrca() as any) as any
  const sent: { kind: string; kinds?: string[] }[] = []
  s.mail = async (job: any, kind: string, _ev: any, _w: string, alert?: { kinds: string[] }) => {
    sent.push({ kind, kinds: alert?.kinds })
    job.seq++
    job.pending = { messageId: 'm', seq: job.seq, kind, sentAt: Date.now() }
  }
  const job: any = { id: 'ctx_steer', phase: 'working', seq: 1, rounds: 0, steers: 0, agent: 'dsh', repo: 'r', log: [],
    pending: { messageId: 'm', seq: 1, kind: 'progress', sentAt: Date.now() } }
  s.state = { handle: null, jobs: [job] }
  for (let i = 1; i <= 5; i++) {
    await s.verdict(job, job.seq, `FIX: correction ${i}`)
    if (!job.pending) job.pending = { messageId: 'm', seq: ++job.seq, kind: 'progress', sentAt: Date.now() }
  }
  assert.equal(job.steers, 5)
  assert.equal(job.rounds, 0, 'mid-work FIX uses no round')
  assert.deepEqual(sent, [{ kind: 'alert', kinds: ['steers'] }])
})
