// The coordinator stops a worker and starts the task again in the same worktree path: the old job must
// close, or it keeps reviewing the new worker's changes.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Supervisor } from '../src/supervisor'

test('a later worker in the same worktree replaces the old job, also for saved jobs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sup-replace-'))
  const other = mkdtempSync(join(tmpdir(), 'sup-other-'))
  try {
    for (const dir of [root, other]) {
      const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' })
      git('init', '-q')
      writeFileSync(join(dir, 'a.js'), 'a\n')
      git('add', '.')
      git('commit', '-qm', 'one')
    }
    const orca = { panels: { post: () => {} }, host: { call: async () => undefined }, log: () => {}, storage: { set: () => {} } }
    const s = new Supervisor(orca as any) as any
    s.watch = () => {}
    s.sendLessons = async () => {}
    s.overlapAlert = async () => {}
    s.state = { handle: null, jobs: [] }
    const row = (dispatchId: string, path: string) => ({ dispatchId, runId: 'run', taskId: 't', agent: 'dsh', terminal: 'term_' + dispatchId, workspace: `repo::${path}` })

    const first = await s.track(row('ctx_first', root), root, 'remove evaluation', 'Scope: src')
    const elsewhere = await s.track(row('ctx_else', other), other, 'another feature', 'Scope: src')
    first.pending = { messageId: 'm', seq: 1, kind: 'progress', sentAt: Date.now() }
    const second = await s.track(row('ctx_second', root), root, 'remove evaluation', 'Scope: src')

    assert.equal(first.phase, 'closed')
    assert.equal(first.pending, null, 'no review left waiting on the old job')
    assert.match(first.log.at(-1).text, /replaced by dispatch ctx_second/)
    assert.equal(second.phase, 'working')
    assert.equal(elsewhere.phase, 'working', 'a worker in another worktree is untouched')
    assert.equal(s.ledger.stats.dsh?.finished ?? 0, 0, 'a replaced job does not count as finished')

    // Saved before this rule: an old job still working although a later one in its worktree has passed.
    const s2 = new Supervisor(orca as any) as any
    s2.watch = () => {}
    const saved = (id: string, phase: string, startedAt: number) => ({ ...JSON.parse(JSON.stringify(first)), id, dispatchId: id, phase, startedAt, pending: null, log: [] })
    const store: Record<string, unknown> = { state: { handle: null, jobs: [saved('ctx_old', 'working', 1), saved('ctx_new', 'passed', 2)] } }
    let savedJobs: any[] = []
    s2.orca.storage = { get: async (k: string) => store[k] ?? null, set: (k: string, v: any) => { if (k === 'state') savedJobs = v.jobs } }
    s2.orca.settings = { get: async () => ({ enabled: false }), onDidChange: () => {} }
    s2.orca.events = { on: () => {} }
    s2.loadSettings = async () => {}
    s2.refresh = async () => {}
    await s2.start()
    s2.stop()
    assert.deepEqual(s2.state.jobs.map((j: any) => j.phase), ['closed', 'passed'])
    assert.deepEqual(savedJobs.map((j: any) => j.phase), ['closed', 'passed'], 'saved at once, so it is not closed again after a restart')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(other, { recursive: true, force: true })
  }
})
