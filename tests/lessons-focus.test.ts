// The panel lists the focused project's lessons and finished features; with no project in focus, all of them.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Supervisor } from '../src/supervisor'

test('lessons and finished features follow the focused workspace', async () => {
  let posts = 0
  const orca = { panels: { post: () => posts++ }, host: { call: async () => undefined }, log: () => {} }
  const s = new Supervisor(orca as any) as any
  s.nameOf = async (_repo: string, fallback: string) => fallback
  // Muyu names the focused worktree by its identity; the worktree list maps it to its project.
  s.worktrees = async () => [{ repoId: 'repo-b', instanceId: 'inst-b', identity: { key: 'wt2:local:inst-b' } }]
  const lesson = (id: string, repo: string, repoName: string) => ({ id, repo, repoName, text: id, source: 'coordinator', count: 1, firstAt: 0, lastAt: 0 })
  s.ledger.lessons = [lesson('a', 'repo-a', 'zn-web'), lesson('b', 'repo-b', 'xunxing')]
  const job = (id: string, repo: string, phase: string) => ({ id, repo, phase, agent: 'dsh', dispatchId: 'd', title: id, root: '/' + id, scope: [], rounds: 0, log: [], checkCmds: [], files: [], checks: [], dispatches: [] })
  s.state = { handle: null, jobs: [job('done-a', 'repo-a', 'passed'), job('done-b', 'repo-b', 'passed'), job('live-a', 'repo-a', 'working')] }
  const jobs = () => s.snapshot().jobs.map((j: any) => j.id).sort()

  assert.deepEqual(s.snapshot().lessons.map((l: any) => l.id), ['a', 'b'], 'no focus: every project')
  assert.deepEqual(jobs(), ['done-a', 'done-b', 'live-a'])
  assert.equal(s.snapshot().project, null)

  await s.onFocus({ workspaceId: 'identity:wt2:local:inst-b', displayName: 'main' })
  assert.deepEqual(s.snapshot().lessons.map((l: any) => l.id), ['b'])
  assert.equal(s.snapshot().project, 'main')
  assert.deepEqual(jobs(), ['done-b', 'live-a'], "finished features of the focused project, running ones of every project")
  assert.ok(posts > 0, 'the panel is told to reload')

  // A worktree of project A counts as project A.
  await s.onFocus({ workspaceId: 'repo-a::/Users/x/orca/workspaces/zn-web/feature', displayName: 'feature' })
  assert.deepEqual(s.snapshot().lessons.map((l: any) => l.id), ['a'])

  await s.onFocus({ workspaceId: 'repo-c::/Users/x/other', displayName: 'other' })
  assert.deepEqual(s.snapshot().lessons, [], 'a project without lessons shows none')

  await s.onFocus({ workspaceId: 'identity:wt2:local:unknown', displayName: 'x' })
  assert.equal(s.snapshot().project, null, 'an unknown workspace: every project')

  await s.onFocus({ workspaceId: 'repo-a::/a' })
  await s.onFocus(null)
  assert.equal(s.snapshot().lessons.length, 2)
})
