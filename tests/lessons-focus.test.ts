// The panel lists the focused project's lessons; with no project in focus it lists them all.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Supervisor } from '../src/supervisor'

test('lessons follow the focused workspace', async () => {
  let posts = 0
  const orca = { panels: { post: () => posts++ }, host: { call: async () => undefined }, log: () => {} }
  const s = new Supervisor(orca as any) as any
  s.nameOf = async (_repo: string, fallback: string) => fallback
  const lesson = (id: string, repo: string, repoName: string) => ({ id, repo, repoName, text: id, source: 'coordinator', count: 1, firstAt: 0, lastAt: 0 })
  s.ledger.lessons = [lesson('a', 'repo-a', 'zn-web'), lesson('b', 'repo-b', 'xunxing')]

  assert.deepEqual(s.snapshot().lessons.map((l: any) => l.id), ['a', 'b'], 'no focus: every project')
  assert.equal(s.snapshot().lessonsProject, null)

  s.onFocus({ workspaceId: 'repo-b::/Users/x/xunxing', displayName: 'xunxing' })
  assert.deepEqual(s.snapshot().lessons.map((l: any) => l.id), ['b'])
  assert.equal(s.snapshot().lessonsProject, 'xunxing')
  assert.ok(posts > 0, 'the panel is told to reload')

  // A worktree of project A counts as project A.
  s.onFocus({ workspaceId: 'repo-a::/Users/x/orca/workspaces/zn-web/feature', displayName: 'feature' })
  assert.deepEqual(s.snapshot().lessons.map((l: any) => l.id), ['a'])

  s.onFocus({ workspaceId: 'repo-c::/Users/x/other', displayName: 'other' })
  assert.deepEqual(s.snapshot().lessons, [], 'a project without lessons shows none')

  s.onFocus(null)
  assert.equal(s.snapshot().lessons.length, 2)
})
