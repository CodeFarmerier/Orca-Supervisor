// `muyu plugin check` and `muyu plugin shot . --scenario <name>` render the panel against these
// seeded states (a stand-in host; nothing reaches the real plugin storage).
import { defineCheck } from 'orca/testing'

const root = '/tmp/muyu-supervisor-demo'
const now = Date.now()
const baseline = { root, head: 'a7ea1a8b6f16f00d', files: [] }

function job(over: Record<string, unknown>) {
  return {
    id: 'ctx_demo',
    runId: 'run_demo',
    dispatchId: 'ctx_demo',
    dispatches: ['ctx_demo'],
    taskId: 'task_demo',
    title: 'stats module',
    agent: 'dsh/["deepseek-official","deepseek-flash"]',
    terminal: 'structworker_demo',
    workspace: `repo::${root}`,
    root,
    scope: ['stats.js', 'stats.test.js'],
    baseline,
    startedAt: now - 4 * 60_000,
    phase: 'working',
    rounds: 1,
    seq: 3,
    lastReportAt: now - 90_000,
    lastFingerprint: null,
    reported: null,
    dispatchBase: [],
    reviewedDispatch: null,
    pending: { messageId: 'msg_demo', seq: 3, kind: 'progress', sentAt: now - 40_000 },
    checks: [
      { name: 'HEAD', status: 'pass', detail: 'a7ea1a8b6f16' },
      { name: 'scope', status: 'fail', detail: 'outside scope: package.json' },
      { name: 'dependencies', status: 'warn', detail: 'package.json' }
    ],
    files: ['package.json', 'stats.js', 'stats.test.js'],
    log: [
      { at: now - 240_000, text: 'supervising "stats module" (scope: stats.js, stats.test.js)' },
      { at: now - 150_000, text: 'sent progress review #1 (2 files, 0 failing checks)' },
      { at: now - 120_000, text: 'coordinator replied to #1: FIX: mode must return the smallest tie' },
      { at: now - 40_000, text: 'sent progress review #3 (3 files, 1 failing checks)' }
    ],
    ...over
  }
}

export default defineCheck({
  empty: {},
  active: {
    storage: {
      state: {
        handle: 'term_demo',
        jobs: [
          job({ id: 'ctx_done', phase: 'passed', title: 'text utils', pending: null, rounds: 0 }),
          job({ id: 'ctx_take', phase: 'takeover', title: 'csv export', rounds: 3, pending: { messageId: 'm', seq: 6, kind: 'takeover', sentAt: now - 10_000 } }),
          job({}),
          job({ id: 'ctx_blocked', title: 'refund rules', blocked: 'needs the refund policy for partial refunds', pending: null })
        ]
      },
      ledger: {
        lessons: [
          { id: 'l1', repo: 'repo', repoName: 'demo', text: 'In worker_done, list every file you changed in filesModified.', source: 'auto', count: 3, firstAt: now, lastAt: now },
          { id: 'l2', repo: 'repo', repoName: 'demo', text: 'Round money through a decimal-safe step; test 1.005 and 0.1+0.2.', source: 'coordinator', count: 1, firstAt: now, lastAt: now }
        ],
        stats: {
          'dsh/["deepseek-official","deepseek-flash"]': { finished: 5, firstPass: 3, rounds: 4, takeovers: 0, replans: 1, mismatches: 2, stalls: 1, gateFailures: 1, durationMs: 1500000 }
        }
      }
    }
  },
  paused: { settings: { enabled: false } },
  // A model with an effort for the workers, and a supervisor setting nothing can start.
  roles: { settings: { worker: 'gpt-6.2-astra high', supervisor: 'llama-9' } }
})
