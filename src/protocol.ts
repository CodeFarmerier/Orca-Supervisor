// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export {}

export type CheckView = { name: string; status: 'pass' | 'fail' | 'warn' | 'info'; detail: string }

export type JobView = {
  id: string
  title: string
  agent: string
  root: string
  scope: string[]
  phase: 'working' | 'review' | 'passed' | 'takeover' | 'closed'
  rounds: number
  dispatchId: string
  dispatchCount: number
  startedAt: number
  lastReportAt: number
  pending: { seq: number; kind: 'progress' | 'delivery' | 'takeover'; sentAt: number } | null
  checks: CheckView[]
  files: string[]
  log: { at: number; text: string }[]
}

export type SupervisorView = {
  enabled: boolean
  handle: string | null
  settings: { reviewIntervalSeconds: number; maxRounds: number; agents: string }
  jobs: JobView[]
}

declare module 'orca' {
  interface PluginRequests {
    /** Everything the panel shows. */
    'supervisor.state': { output: SupervisorView }
    /** Stop tracking one feature (the worker keeps running). */
    'supervisor.forget': { input: { id: string }; output: boolean }
    /** Send a progress review now, ignoring the interval and any unanswered review. */
    'supervisor.reviewNow': { input: { id: string }; output: boolean }
  }
  interface PluginPanelEvents {
    /** Posted after anything the panel shows changes. */
    'supervisor.changed': Record<string, never>
  }
}
