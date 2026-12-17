// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { ModelOption } from './models'

/** `name`/`detail` are English; `id`/`key`/`args` (when present) are shown in Muyu's language. */
export type CheckView = {
  id?: string
  key?: string
  args?: Record<string, string | number>
  name: string
  status: 'pass' | 'fail' | 'warn' | 'info'
  detail: string
}

export type JobView = {
  id: string
  title: string
  agent: string
  root: string
  scope: string[]
  phase: 'working' | 'review' | 'passed' | 'takeover' | 'closed'
  rounds: number
  /** FIX replies mid-work, which use no round. */
  steers: number
  dispatchId: string
  dispatchCount: number
  startedAt: number
  lastReportAt: number
  pending: { seq: number; kind: 'progress' | 'delivery' | 'takeover' | 'alert'; sentAt: number } | null
  checks: CheckView[]
  files: string[]
  /** The task's `Check:` commands, run when the worker finishes. */
  checkCmds: string[]
  gating: boolean
  gate: { command: string; ok: boolean; code: number | null; ms: number }[]
  /** Something only the user can resolve: BLOCKED, a worker waiting on a human, an unanswered review. */
  needsYou: boolean
  blocked: string | null
  humanWait: boolean
  log: { at: number; text: string; key?: string; args?: Record<string, string | number> }[]
}

export type SupervisorView = {
  enabled: boolean
  handle: string | null
  settings: {
    /** Minutes after a worker starts before its one mid-work direction check. */
    earlyReviewMinutes: number
    maxRounds: number
    stallMinutes: number
    /** `dsh` or `codex · gpt-6.2-astra · high`: who the coordinator starts as a worker. */
    worker: string
    /** Empty: the chat that starts the workers supervises them. */
    supervisor: string
    /** Role settings that named nothing Muyu can start (`detail` is English). */
    problems: { key: string; detail: string }[]
  }
  jobs: JobView[]
  /** The focused project: `lessons` are only its lessons. null: no project in focus, `lessons` are all of them. */
  lessonsProject: string | null
  lessons: LessonView[]
  stats: StatsView[]
}

export type LessonView = { id: string; repo: string; repoName: string; text: string; source: 'coordinator' | 'auto'; count: number; lastAt: number }
export type StatsView = {
  agent: string
  finished: number
  firstPass: number
  rounds: number
  steers: number
  takeovers: number
  replans: number
  mismatches: number
  stalls: number
  gateFailures: number
  durationMs: number
}

declare module 'orca' {
  interface PluginRequests {
    /** Everything the panel shows. */
    'supervisor.state': { output: SupervisorView }
    /** Muyu's model catalog: the choices for "who does the work" and "who supervises". */
    'supervisor.models': { output: ModelOption[] }
    /** Stop tracking one feature (the worker keeps running). */
    'supervisor.forget': { input: { id: string }; output: boolean }
    /** Muyu's UI locale, which only panels can read; the worker uses it for the status bar etc. */
    'supervisor.locale': { input: { locale: string }; output: boolean }
    /** Clear all per-agent metrics. */
    'supervisor.metrics.reset': { output: boolean }
    /** Forget one lesson. */
    'supervisor.lessons.delete': { input: { id: string }; output: boolean }
    /** Send a progress review now, even after the direction check and with a review unanswered. */
    'supervisor.reviewNow': { input: { id: string }; output: boolean }
  }
  interface PluginPanelEvents {
    /** Posted after anything the panel shows changes. */
    'supervisor.changed': Record<string, never>
  }
}
