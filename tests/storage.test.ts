// A worker that installs dependencies into an unignored cache must not overflow the plugin's state.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { capture, inspect } from '../src/evidence'
import { Supervisor } from '../src/supervisor'

test('untracked cache folders are skipped and reported once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sup-cache-'))
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' })
    git('init', '-q')
    writeFileSync(join(root, 'a.js'), 'a\n')
    git('add', '.')
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init')
    const baseline = await capture(root)
    writeFileSync(join(root, 'b.js'), 'b\n')
    for (const dir of ['.pnpm-store/v3/files/00', 'web/node_modules/x']) {
      mkdirSync(join(root, dir), { recursive: true })
      for (let i = 0; i < 50; i++) writeFileSync(join(root, dir, `f${i}`), String(i))
    }
    const ev = await inspect(baseline, ['.'], false)
    assert.deepEqual(ev.files, ['b.js'])
    assert.equal(ev.hashes.length, 1)
    const cache = ev.checks.find((c) => c.id === 'cache')
    assert.equal(cache?.status, 'warn')
    assert.equal(cache?.args?.count, 100)
    assert.match(String(cache?.args?.folders), /\.pnpm-store\/.*web\/node_modules\//)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an oversized state is saved with less detail, and the panel still hears about it', async () => {
  const saved: unknown[] = []
  const posted: string[] = []
  const orca = {
    storage: {
      set: async (_key: string, value: unknown) => {
        if (Buffer.byteLength(JSON.stringify(value)) > 262_144) throw new Error('value exceeds 262144 bytes')
        saved.push(value)
      }
    },
    panels: { post: (event: string) => posted.push(event) },
    host: { call: async () => undefined },
    log: () => {}
  }
  const s = new Supervisor(orca as any) as any
  const hashes = Array.from({ length: 3000 }, (_, i): [string, string] => [`.pnpm-store/v3/files/${i}`, 'f'.repeat(64)])
  const job = { id: 'ctx_big', phase: 'working', baseline: { root: '/r', head: 'h', files: hashes }, reported: hashes, dispatchBase: hashes, log: [] }
  s.state = { handle: null, jobs: [job] }
  await s.save()
  assert.equal(saved.length, 1)
  assert.deepEqual(posted, ['supervisor.changed'])
  // The live state keeps the hashes; only the saved copy drops them.
  assert.equal(job.reported.length, 3000)
  assert.equal((saved[0] as any).jobs[0].reported, null)
})
