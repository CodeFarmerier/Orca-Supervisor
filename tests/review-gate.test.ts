// A failing check the coordinator has already seen must not mail a review on every file change.
// The job has no `earlyFrom`, like a job from before the direction check: it counts as already done.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { capture } from '../src/evidence'
import { failingOf, Supervisor } from '../src/supervisor'

test('after the direction check a known failure stays quiet; a new one is mailed at once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sup-gate-'))
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' })
    git('init', '-q')
    writeFileSync(join(root, 'a.js'), 'a\n')
    git('add', '.')
    git('commit', '-qm', 'one')
    const baseline = await capture(root)
    // The coordinator moves the worktree to another base: the HEAD check fails from now on.
    writeFileSync(join(root, 'base.js'), 'base\n')
    git('add', '.')
    git('commit', '-qm', 'two')

    const orca = { panels: { post: () => {} }, host: { call: async () => undefined }, log: () => {} }
    const s = new Supervisor(orca as any) as any
    const sent: string[][] = []
    s.schedule = () => {}
    s.mail = async (job: any, _kind: string, ev: any) => {
      sent.push(failingOf(ev.checks))
      job.lastReportAt = Date.now()
      job.pending = { messageId: 'm', seq: sent.length, kind: 'progress', sentAt: Date.now() }
      job.reported = ev.hashes
      job.failingSent = failingOf(ev.checks)
    }
    const job: any = {
      id: 'ctx_gate', root, scope: ['src'], baseline, phase: 'working', seq: 0, lastReportAt: 0, lastFingerprint: null,
      reported: null, dispatchBase: baseline.files, startedAt: Date.now(), log: [], pending: null
    }
    s.state = { handle: null, jobs: [job] }

    writeFileSync(join(root, 'src.js'), '1\n')
    await s.progress(job)
    assert.equal(sent.length, 1, 'the first failure is mailed at once')
    for (const n of [2, 3, 4]) {
      writeFileSync(join(root, 'src.js'), `${n}\n`)
      await s.progress(job)
    }
    assert.equal(sent.length, 1, 'the same failure does not mail again while the review is unanswered')
    writeFileSync(join(root, 'other.js'), 'outside scope\n')
    await s.progress(job)
    assert.equal(sent.length, 2, 'a new failure (a file outside the scope) is mailed at once')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
