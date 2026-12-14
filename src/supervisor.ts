// Watches Muyu orchestration workers, checks their Git changes while they work, and mails the
// coordinator (the Run's owner) for a review. The coordinator steers the worker itself and replies
// to the supervisor with a verdict; the supervisor counts correction rounds and calls a takeover.
import type { OrcaWorkerApi } from 'orca/worker'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { muyu } from './cli'
import { langOf, systemLocale, t, verdictAliases, type Args, type Lang } from './i18n'
import type { JobView, SupervisorView } from './protocol'
import {
  capture, changedBetween, check, dropCopies, inspect, normalizeScope, saveCopies, watchRoot,
  type Baseline, type Check, type Evidence
} from './evidence'

// Settings (Muyu Settings → Muyu Supervisor) overwrite the first four on start and on change.
export const config = {
  enabled: true,
  minReviewIntervalMs: 60_000,
  maxRounds: 3,
  agents: [] as string[],
  tickMs: 20_000,
  inboxPollMs: 5_000,
  pendingTimeoutMs: 10 * 60_000,
  maxRuns: 20
}

type Phase = 'working' | 'review' | 'passed' | 'takeover' | 'closed'
type Pending = { messageId: string; seq: number; kind: 'progress' | 'delivery' | 'takeover'; sentAt: number }
export type Job = {
  id: string
  runId: string
  dispatchId: string
  dispatches: string[]
  taskId: string
  title: string
  agent: string
  terminal: string
  workspace: string
  root: string
  scope: string[]
  baseline: Baseline
  startedAt: number
  phase: Phase
  rounds: number
  seq: number
  lastReportAt: number
  lastFingerprint: string | null
  /** File hashes at the last review mail; the next diff is against copies taken then. */
  reported: [string, string][] | null
  /** File hashes when the current dispatch began, to check the worker's own report. */
  dispatchBase: [string, string][]
  reviewedDispatch: string | null
  /** Files the last review could not show in full; the next review shows them. */
  unshown?: string[]
  pending: Pending | null
  /** `text` is English; `key`/`args` let the panel show the entry in Muyu's language. */
  log: { at: number; text: string; key?: string; args?: Args }[]
  /** Latest inspection, for the panel. */
  checks?: Check[]
  files?: string[]
}
type State = { handle: string | null; jobs: Job[] }

type WorkerRow = {
  dispatchId: string
  taskId: string
  state: string
  liveness?: string
  agent?: string
  terminal?: string
  workspace?: string
  host?: string
}

const settled = new Set(['succeeded', 'failed', 'cancelled', 'canceled', 'stopped', 'abandoned', 'lost', 'exited'])
const active = (job: Job) => job.phase === 'working' || job.phase === 'review' || job.phase === 'takeover'
const rootOf = (workspace: string) => workspace.slice(workspace.indexOf('::') + 2)
const copiesOf = (job: Job) => join(tmpdir(), 'muyu-supervisor', job.id)
const icon: Record<Check['status'], string> = { pass: '✓', fail: '✗', warn: '!', info: 'i' }

export class Supervisor {
  private state: State = { handle: null, jobs: [] }
  private queue: Promise<unknown> = Promise.resolve()
  private watchers = new Map<string, () => void>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private intervals: ReturnType<typeof setInterval>[] = []
  private lastRefresh = 0
  /** Muyu's UI language as last reported by the panel (the worker cannot read it itself). */
  private lang: Lang = langOf(systemLocale())
  /** Dispatches seen and deliberately not supervised (agent filter or `Supervise: off`). */
  private ignored = new Set<string>()
  private refreshTimer: ReturnType<typeof setTimeout> | undefined

  constructor(private orca: OrcaWorkerApi) {}

  async start(): Promise<void> {
    const saved = (await this.orca.storage.get('state')) as State | null
    if (saved?.jobs) this.state = saved
    const locale = await this.orca.storage.get('locale')
    if (typeof locale === 'string') this.lang = langOf(locale)
    await this.loadSettings()
    try {
      this.orca.settings.onDidChange(() => {
      void this.loadSettings().then(() => {
        this.ignored.clear()
        this.changed()
        if (config.enabled) this.enqueue(() => this.refresh())
      })
    })
    } catch {
      // No settings access: defaults stay in force.
    }
    for (const job of this.state.jobs) if (active(job)) this.watch(job)
    this.intervals.push(setInterval(() => this.enqueue(() => this.refresh()), config.tickMs))
    this.intervals.push(setInterval(() => this.enqueue(() => this.readInbox()), config.inboxPollMs))
    this.orca.events.on('agent.status.changed', (event: any) => this.onStatus(event))
    this.enqueue(() => this.refresh())
  }

  stop(): void {
    for (const i of this.intervals) clearInterval(i)
    for (const t of this.timers.values()) clearTimeout(t)
    for (const dispose of this.watchers.values()) dispose()
  }

  private async loadSettings(): Promise<void> {
    let s: Record<string, unknown>
    try {
      s = (await this.orca.settings.get()) as Record<string, unknown>
    } catch (error: any) {
      // e.g. a dev reload before `settings:own` is approved: run with the defaults.
      this.orca.log(`settings unavailable, using defaults: ${error?.message ?? error}`)
      return
    }
    config.enabled = s.enabled !== false
    const interval = Number(s.reviewIntervalSeconds)
    if (interval >= 15) config.minReviewIntervalMs = interval * 1000
    const rounds = Number(s.maxRounds)
    if (rounds >= 1) config.maxRounds = Math.floor(rounds)
    config.agents = String(s.agents ?? '').split(/[,\s]+/).map((a) => a.trim()).filter(Boolean)
  }

  snapshot(): SupervisorView {
    const view = (job: Job): JobView => ({
      id: job.id,
      title: job.title,
      agent: job.agent.split('/')[0],
      root: job.root,
      scope: job.scope,
      phase: job.phase,
      rounds: job.rounds,
      dispatchId: job.dispatchId,
      dispatchCount: job.dispatches.length,
      startedAt: job.startedAt,
      lastReportAt: job.lastReportAt,
      pending: job.pending && { seq: job.pending.seq, kind: job.pending.kind, sentAt: job.pending.sentAt },
      checks: job.checks ?? [],
      files: job.files ?? [],
      log: job.log.slice(-30)
    })
    return {
      enabled: config.enabled,
      handle: this.state.handle,
      settings: {
        reviewIntervalSeconds: Math.round(config.minReviewIntervalMs / 1000),
        maxRounds: config.maxRounds,
        agents: config.agents.join(', ')
      },
      jobs: JSON.parse(JSON.stringify([...this.state.jobs].reverse().map(view)))
    }
  }

  /** The panel reports Muyu's locale each time it opens. */
  async setLocale(locale: string): Promise<boolean> {
    const lang = langOf(locale)
    await this.orca.storage.set('locale', locale)
    if (lang === this.lang) return false
    this.lang = lang
    this.changed()
    return true
  }

  text(key: string, args?: Args): string {
    return t(this.lang, key, args)
  }

  summary(): string {
    const live = this.state.jobs.filter(active)
    if (!config.enabled) return this.text('sum.paused')
    if (!live.length) return this.text('sum.none')
    return live
      .map((j) =>
        this.text('sum.line', {
          title: j.title,
          phase: this.text('phase.' + j.phase),
          rounds: j.rounds,
          max: config.maxRounds,
          waiting: j.pending ? this.text('sum.waiting', { seq: j.pending.seq }) : ''
        })
      )
      .join('\n')
  }

  reviewNow(id: string) {
    return this.enqueue(async () => {
      const job = this.state.jobs.find((j) => j.id === id)
      if (!job || job.phase !== 'working') return false
      job.pending = null
      job.lastReportAt = 0
      job.lastFingerprint = null
      this.note(job, 'log.reviewRequested')
      await this.progress(job)
      return true
    })
  }

  /** Tell open panels and the status bar that something changed. */
  private changed(): void {
    this.orca.panels.post('supervisor.changed', {})
    const live = this.state.jobs.filter(active)
    const waiting = live.filter((j) => j.pending).length
    const takeover = live.some((j) => j.phase === 'takeover')
    void this.orca.host
      .call('statusBar.update', {
        id: 'supervisor',
        text: !config.enabled ? this.text('sb.off') : live.length ? this.text('sb.supervising', { n: live.length }) : this.text('sb.idle'),
        tone: !config.enabled ? 'neutral' : takeover ? 'danger' : waiting ? 'warning' : live.length ? 'accent' : 'neutral',
        tooltip: this.summary()
      })
      .catch(() => {})
  }

  forget(id: string) {
    return this.enqueue(async () => {
      const job = this.state.jobs.find((j) => j.id === id)
      if (!job) throw new Error(`no job ${id}`)
      this.close(job, 'closed', 'log.forgotten')
      await this.save()
      return true
    })
  }

  // ---- plumbing ----

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work)
    this.queue = next.catch((error) => this.orca.log(`error: ${error?.message ?? error}`))
    return next
  }

  private async save(): Promise<void> {
    // Keep finished jobs for the record, but bounded.
    const finished = this.state.jobs.filter((j) => !active(j))
    if (finished.length > 50) {
      const drop = new Set(finished.slice(0, finished.length - 50).map((j) => j.id))
      this.state.jobs = this.state.jobs.filter((j) => !drop.has(j.id))
    }
    // JSON round trip drops undefined fields that Muyu would reject as non-JSON.
    await this.orca.storage.set('state', JSON.parse(JSON.stringify(this.state)))
    this.changed()
  }

  private note(job: Job, key: string, args?: Args): void {
    const text = t('en', key, args)
    // Muyu storage and panel replies accept JSON only: never store an undefined field.
    job.log.push(args ? { at: Date.now(), text, key, args } : { at: Date.now(), text, key })
    if (job.log.length > 100) job.log.shift()
    this.orca.log(`[${job.id}] ${text}`)
  }

  private watch(job: Job): void {
    if (this.watchers.has(job.root)) return
    this.watchers.set(job.root, watchRoot(job.root, () => this.schedule(job.root, 0)))
  }

  private unwatchIfIdle(root: string): void {
    if (this.state.jobs.some((j) => j.root === root && j.phase === 'working')) return
    this.watchers.get(root)?.()
    this.watchers.delete(root)
  }

  /** Re-check every working job in `root` after `delayMs`, coalescing bursts. */
  private schedule(root: string, delayMs: number): void {
    const key = 'eval:' + root
    if (this.timers.has(key)) return
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key)
        this.enqueue(async () => {
          for (const job of this.state.jobs) if (job.root === root && job.phase === 'working') await this.progress(job)
        })
      }, Math.max(delayMs, 3000))
    )
  }

  private onStatus(event: { workspaceId?: string | null; worktreeId?: string; state: string }): void {
    const workspace = event.worktreeId ?? event.workspaceId ?? ''
    const known = this.state.jobs.some((j) => j.workspace === workspace && active(j))
    // A finished turn may be a finished worker; an unknown working agent may be a new one.
    if (event.state === 'done' || !known) return this.refreshSoon()
    this.schedule(rootOf(workspace), 0)
  }

  private refreshSoon(): void {
    if (this.refreshTimer) return
    const wait = Math.max(0, this.lastRefresh + 5000 - Date.now())
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined
      this.enqueue(() => this.refresh())
    }, wait + 1500)
  }

  // ---- discovery ----

  private async refresh(): Promise<void> {
    this.lastRefresh = Date.now()
    if (!config.enabled) return
    const { runs } = await muyu<{ runs: { id: string; legacy?: boolean }[] }>(['orchestration', 'run-list'])
    const rows = new Map<string, WorkerRow & { runId: string }>()
    for (const run of runs.filter((r) => !r.legacy).slice(-config.maxRuns)) {
      const { workers } = await muyu<{ workers: WorkerRow[] }>(['orchestration', 'worker-list', '--run', run.id, '--limit', '100'])
      for (const w of workers) rows.set(w.dispatchId, { ...w, runId: run.id })
    }
    let changed = false
    for (const row of rows.values()) {
      if (row.host && row.host !== 'local') continue
      if (this.ignored.has(row.dispatchId) || this.state.jobs.some((j) => j.dispatches.includes(row.dispatchId))) continue
      const running = !settled.has(row.state) && row.liveness !== 'exited'
      // A follow-up dispatch reuses the worker's terminal: it continues that job.
      const parent = this.state.jobs.find((j) => j.terminal && j.terminal === row.terminal && (j.phase === 'working' || j.phase === 'review'))
      if (parent) {
        parent.dispatchId = row.dispatchId
        parent.dispatches.push(row.dispatchId)
        parent.taskId = row.taskId
        parent.phase = 'working'
        parent.lastFingerprint = null
        parent.dispatchBase = parent.reported ?? parent.baseline.files
        this.note(parent, 'log.followUp', { dispatch: row.dispatchId })
        this.watch(parent)
        changed = true
      } else if (running && row.workspace) {
        const agent = (row.agent ?? '').split('/')[0]
        if (config.agents.length && !config.agents.includes(agent)) {
          this.ignored.add(row.dispatchId)
          continue
        }
        const job = await this.track(row)
        if (job) changed = true
      }
    }
    for (const job of this.state.jobs) {
      if (job.phase !== 'working') continue
      const row = rows.get(job.dispatchId)
      if (row && settled.has(row.state)) await this.delivery(job, row.state)
      else await this.progress(job)
    }
    if (changed) await this.save()
  }

  private async track(row: WorkerRow & { runId: string }): Promise<Job | null> {
    const root = rootOf(row.workspace!)
    if (!root.startsWith('/')) return null
    let title = row.taskId
    let scope = ['.']
    try {
      const { tasks } = await muyu<{ tasks: { id: string; task_title?: string; spec?: string }[] }>([
        'orchestration', 'task-list', '--run', row.runId, '--full'
      ])
      const task = tasks.find((t) => t.id === row.taskId)
      if (task?.task_title) title = task.task_title
      if (/^\s*supervise\s*[:：]\s*(off|no|false)\s*$/im.test(task?.spec ?? '')) {
        this.ignored.add(row.dispatchId)
        return null
      }
      const line = task?.spec?.match(/^\s*scope\s*[:：]\s*(.+)$/im)?.[1]
      if (line) scope = normalizeScope(line.split(/[,，\s]+/))
    } catch (error: any) {
      this.orca.log(`task lookup failed for ${row.taskId}: ${error.message}`)
    }
    const baseline = await capture(root)
    const job: Job = {
      id: row.dispatchId,
      runId: row.runId,
      dispatchId: row.dispatchId,
      dispatches: [row.dispatchId],
      taskId: row.taskId,
      title,
      agent: row.agent ?? 'unknown',
      terminal: row.terminal ?? '',
      workspace: row.workspace!,
      root,
      scope,
      baseline,
      startedAt: Date.now(),
      phase: 'working',
      rounds: 0,
      seq: 0,
      lastReportAt: 0,
      lastFingerprint: null,
      reported: null,
      dispatchBase: baseline.files,
      reviewedDispatch: null,
      pending: null,
      log: []
    }
    // Files already modified before the worker started: keep copies, so the first review shows only
    // what the worker changed in them rather than everything since HEAD.
    if (baseline.files.length) {
      job.reported = baseline.files
      await saveCopies(root, copiesOf(job), baseline.files.map(([f]) => f)).catch((e) => this.orca.log(`copies: ${e.message}`))
    }
    this.state.jobs.push(job)
    this.note(job, 'log.supervising', { title, root, scope: scope.join(', ') })
    this.watch(job)
    return job
  }

  // ---- reviews ----

  private async progress(job: Job): Promise<void> {
    if (!config.enabled) return
    let ev = await inspect(job.baseline, job.scope, false)
    if (ev.fingerprint !== job.lastFingerprint && JSON.stringify(ev.files) !== JSON.stringify(job.files)) {
      job.checks = ev.checks
      job.files = ev.files
      this.changed()
    }
    if (!ev.files.length || ev.fingerprint === job.lastFingerprint) return
    const failing = ev.checks.some((c) => c.status === 'fail')
    if (!failing) {
      if (job.pending && Date.now() - job.pending.sentAt < config.pendingTimeoutMs) return
      const wait = job.lastReportAt + config.minReviewIntervalMs - Date.now()
      if (wait > 0) return this.schedule(job.root, wait)
    }
    ev = await this.evidence(job)
    await this.mail(job, 'progress', ev)
  }

  private async delivery(job: Job, workerState: string): Promise<void> {
    if (job.reviewedDispatch === job.dispatchId) return
    const ev = await this.evidence(job)
    ev.checks.push(await this.claims(job, ev))
    job.phase = 'review'
    job.reviewedDispatch = job.dispatchId
    this.unwatchIfIdle(job.root)
    await this.mail(job, 'delivery', ev, workerState)
  }

  private evidence(job: Job) {
    return inspect(job.baseline, job.scope, true, this.since(job), job.unshown ?? [])
  }

  private since(job: Job) {
    return job.reported ? { copies: copiesOf(job), hashes: job.reported } : undefined
  }

  /** Compare the worker's own filesModified with what Git shows changed during this dispatch. */
  private async claims(job: Job, ev: Evidence): Promise<Check> {
    const actual = changedBetween(job.dispatchBase ?? job.baseline.files, ev.hashes)
    let claimed: string[] | null = null
    try {
      const { tasks } = await muyu<{ tasks: { id: string; result?: string }[] }>(['orchestration', 'task-list', '--run', job.runId, '--full'])
      const result = JSON.parse(tasks.find((t) => t.id === job.taskId)?.result ?? 'null')
      if (Array.isArray(result?.filesModified)) {
        claimed = result.filesModified.map((f: string) => (f.startsWith(job.root + '/') ? f.slice(job.root.length + 1) : f.replace(/^\.\//, '')))
      }
    } catch (error: any) {
      this.orca.log(`report lookup failed: ${error.message}`)
    }
    if (!claimed) return check('report', 'info', 'report.none')
    const unreported = actual.filter((f) => !claimed!.includes(f))
    const untouched = claimed.filter((f) => !actual.includes(f))
    if (!unreported.length && !untouched.length) return check('report', 'pass', 'report.match', { count: actual.length })
    const args = { unreported: unreported.join(', '), untouched: untouched.join(', ') }
    return check('report', 'warn', unreported.length && untouched.length ? 'report.both' : unreported.length ? 'report.unreported' : 'report.untouched', args)
  }

  private async mail(job: Job, kind: Pending['kind'], ev: Evidence | null, workerState = ''): Promise<void> {
    const handle = await this.ensureHandle(job.root)
    const seq = ++job.seq
    const tag = `[sup ${job.id}#${seq}]`
    const subject =
      kind === 'progress' ? `${tag} Progress review: ${job.title}`
      : kind === 'delivery' ? `${tag} Delivery review: ${job.title}`
      : `${tag} Take over: ${job.title}`
    const body = this.compose(job, kind, ev, workerState)
    const { messageId } = await muyu<{ messageId: string }>([
      'orchestration', 'send', '--from', handle, '--to', `run:${job.runId}`,
      '--type', 'question', '--subject', subject, '--body', body
    ])
    job.pending = { messageId, seq, kind, sentAt: Date.now() }
    if (ev) {
      job.lastFingerprint = ev.fingerprint
      job.reported = ev.hashes
      job.checks = ev.checks
      job.files = ev.files
      job.unshown = ev.unshown
      await saveCopies(job.root, copiesOf(job), ev.files).catch((e) => this.orca.log(`copies: ${e.message}`))
    }
    job.lastReportAt = Date.now()
    if (ev) this.note(job, 'log.sent', { kind: '@kind.' + kind, seq, files: ev.files.length, failing: ev.checks.filter((c) => c.status === 'fail').length })
    else this.note(job, 'log.sentNotice', { kind: '@kind.' + kind, seq })
    await this.save()
  }

  private compose(job: Job, kind: Pending['kind'], ev: Evidence | null, workerState: string): string {
    const max = config.maxRounds
    const send = `muyu orchestration send --to dispatch:${job.dispatchId} --subject "Supervisor feedback" --body "<concrete fixes>"`
    const lines = [
      `Muyu Supervisor · ${job.agent} worker · dispatch ${job.dispatchId} · correction rounds used ${job.rounds}/${max}`,
      `Worktree: ${job.root}${job.scope.includes('.') ? '' : `   Scope: ${job.scope.join(', ')}`}`
    ]
    if (kind === 'takeover') {
      lines.push(
        '',
        `This feature has used all ${max} correction rounds and still does not pass. By the supervision rule you now take it over:`,
        `1. If the worker is still live, stop it: muyu orchestration worker-stop --dispatch ${job.dispatchId}`,
        `2. Finish the work yourself in ${job.root}, keeping the original requirements.`,
        'Reply DONE when finished, or BLOCKED: <reason> if you cannot.'
      )
      return lines.join('\n')
    }
    if (ev) {
      const list = (files: string[]) => `${files.slice(0, 20).join(', ')}${files.length > 20 ? ' …' : ''}`
      lines.push('', `Changed since supervision began (${ev.files.length}): ${list(ev.files)}`)
      const first = job.seq - 1 === 0
      const delta = job.reported && changedBetween(job.reported, ev.hashes)
      if (delta && !first) lines.push(`Changed since review #${job.seq - 1} (${delta.length}): ${delta.length ? list(delta) : 'nothing'}`)
      lines.push('Checks:', ...ev.checks.map((c) => `  ${icon[c.status]} ${c.name}: ${c.detail}`))
      const heading = !delta
        ? 'Diff against HEAD (may be truncated):'
        : first
          ? 'Diff since supervision began; earlier uncommitted changes are excluded (may be truncated):'
          : 'Diff since the previous review (may be truncated):'
      if (ev.diff) lines.push('', heading, ev.diff)
      if (delta) lines.push(`Full diff: git -C ${job.root} diff HEAD`)
    }
    lines.push('')
    if (kind === 'progress') {
      lines.push(
        'The worker is still running. Review direction and clear mistakes only, against the original task.',
        '- On track → reply OK',
        `- Off track → send it fixes now (it gets them mid-task): ${send}`,
        `  then reply FIX: <one-line summary>   (uses correction round ${job.rounds + 1}/${max})`,
        '- Not salvageable → reply TAKEOVER and do it yourself.'
      )
    } else {
      const last = job.rounds >= max
      lines.push(
        `The worker reports it has finished (state: ${workerState}). Check its worker_done claims against this evidence; do not trust the report alone.`,
        '- Accept → reply PASS',
        last
          ? `- Not acceptable → this was the last round: reply TAKEOVER and finish it yourself.`
          : `- Needs work → send fixes (this reopens the worker): ${send}\n  then reply FIX: <one-line summary>   (uses correction round ${job.rounds + 1}/${max})`,
        '- Take over now → reply TAKEOVER'
      )
    }
    return lines.join('\n')
  }

  // ---- verdicts ----

  private async readInbox(): Promise<void> {
    if (!this.state.handle || !this.state.jobs.some((j) => j.pending)) return
    let messages: { id: string; subject?: string; body?: string }[]
    try {
      ;({ messages } = await muyu<{ messages: any[] }>(['orchestration', 'check', '--terminal', this.state.handle]))
    } catch (error: any) {
      return this.orca.log(`inbox: ${error.message}`)
    }
    for (const m of messages) {
      const match = /\[sup (\S+)#(\d+)\]/.exec(m.subject ?? '')
      const job = match && this.state.jobs.find((j) => j.id === match[1])
      if (!job) {
        this.orca.log(`ignored message ${m.id}: ${m.subject}`)
        continue
      }
      await this.verdict(job, Number(match[2]), (m.body ?? '').trim())
    }
    if (messages.length) await this.save()
  }

  private async verdict(job: Job, seq: number, body: string): Promise<void> {
    // The first token is the verdict: an English keyword or a Chinese alias (通过, 修复, 接管 …).
    const token = body.match(/^[^\s:：,，。.\-]+/)?.[0] ?? ''
    const word = verdictAliases[token] ?? token.toUpperCase()
    const detail = body.slice(token.length).replace(/^\s*[:：,，-]\s*/, '')
    const current = job.pending?.seq === seq
    this.note(job, 'log.replied', { seq, body: body.slice(0, 200) })
    if (current) job.pending = null
    switch (word) {
      case 'OK':
        return
      case 'PASS':
        if (job.phase === 'review') this.close(job, 'passed', 'log.accepted')
        return
      case 'FIX':
        if (job.rounds >= config.maxRounds) {
          job.phase = 'takeover'
          this.note(job, 'log.roundLimit')
          return this.mail(job, 'takeover', null)
        }
        job.rounds++
        job.phase = 'working'
        job.lastFingerprint = null
        this.watch(job)
        this.note(job, 'log.round', { round: job.rounds, max: config.maxRounds, detail })
        return
      case 'TAKEOVER':
        job.phase = 'takeover'
        this.note(job, 'log.tookOver')
        return
      case 'DONE':
        if (job.phase === 'takeover') this.close(job, 'closed', 'log.takeoverDone')
        return
      case 'BLOCKED':
        this.note(job, 'log.blocked', { detail })
        void this.orca.host
          .call('notifications.show', { title: this.text('notif.blocked'), body: this.text('notif.blockedBody', { title: job.title, detail }) })
          .catch(() => {})
        return
      default:
        this.note(job, 'log.noKeyword')
        if (current) job.pending = { messageId: '', seq, kind: 'progress', sentAt: Date.now() }
    }
  }

  private close(job: Job, phase: 'passed' | 'closed', why: 'log.forgotten' | 'log.accepted' | 'log.takeoverDone'): void {
    job.phase = phase
    job.pending = null
    this.note(job, why)
    this.unwatchIfIdle(job.root)
    void dropCopies(copiesOf(job))
  }

  // ---- the supervisor's own mailbox ----

  private async ensureHandle(root: string): Promise<string> {
    if (this.state.handle) {
      try {
        const { terminal } = await muyu<{ terminal: { status?: string } }>(['terminal', 'show', '--terminal', this.state.handle])
        if (!terminal.status || terminal.status === 'running') return this.state.handle
      } catch {
        // Closed or gone: open a new one below.
      }
    }
    const { terminal } = await muyu<{ terminal: { handle: string } }>([
      'terminal', 'create', '--worktree', `path:${root}`, '--title', 'Muyu Supervisor',
      '--command', "printf 'Muyu Supervisor mailbox: verdicts sent here are read by the plugin. Keep this tab open.\\n'; exec cat >/dev/null"
    ])
    this.state.handle = terminal.handle
    this.orca.log(`supervisor mailbox terminal ${terminal.handle}`)
    await this.save()
    return terminal.handle
  }
}
