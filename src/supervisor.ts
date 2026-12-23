// Watches Muyu orchestration workers, checks their Git changes while they work, and mails the
// coordinator (the Run's owner) for a review. The coordinator steers the worker itself and replies
// to the supervisor with a verdict; the supervisor counts correction rounds, calls a takeover by the
// coordinator, raises stall alerts, runs the task's checks, keeps lessons and metrics.
import type { OrcaWorkerApi } from 'orca/worker'
import { writeFile, mkdir } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { muyu } from './cli'
import {
  capture, changedBetween, check, dropCopies, inspect, saveCopies, watchRoot,
  type Baseline, type Check, type Evidence
} from './evidence'
import { runChecks, type GateResult } from './gate'
import { flagsOf, labelOf, readCatalog, resolveChoice, type Choice, type ModelOption } from './models'
import { langOf, list, systemLocale, t, verdictAliases, type Args, type Lang } from './i18n'
import { addLesson, agentLabel, bump, emptyLedger, lessonsFor, lessonsIn, type Ledger } from './ledger'
import type { JobView, SupervisorView } from './protocol'
import { inScope, parseSpec, scopeOverlap } from './spec'
import { due, newWatch, observe, type AlertKind, type Watch } from './watchdog'

// Settings (Muyu Settings → Muyu Supervisor) overwrite the user-facing values on start and on change.
export const config = {
  enabled: true,
  /** The one mid-work direction check is due this long after the worker starts (or after a REPLAN). */
  earlyReviewMs: 3 * 60_000,
  maxRounds: 3,
  stallMs: 10 * 60_000,
  /** Who the coordinator starts as a worker; written to `workerFlagsFile` for its dispatch command. */
  worker: { agent: 'dsh', model: '', effort: '' } as Choice,
  /** null: the chat that starts the workers supervises them. Otherwise it hands the requirement to this choice. */
  supervisor: null as Choice | null,
  /** Settings that named nothing Muyu can start, shown in the panel. */
  settingProblems: [] as { key: string; detail: string }[],
  notifications: true,
  checkTimeoutMs: 10 * 60_000,
  tickMs: 20_000,
  inboxPollMs: 5_000,
  /** An unanswered review: the coordinator gets one reminder after this long … */
  remindAfterMs: 5 * 60_000,
  /** … and the user a notification after this long. */
  pendingTimeoutMs: 10 * 60_000,
  maxRuns: 20,
  /** Every this many mid-work FIX replies, ask the coordinator whether the worker is converging. */
  steerAlertEvery: 5
}

type Phase = 'working' | 'review' | 'passed' | 'takeover' | 'closed'
type Kind = 'progress' | 'delivery' | 'takeover' | 'alert'
type Pending = { messageId: string; seq: number; kind: Kind; sentAt: number }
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
  /** Muyu repo id (the part of the workspace id before `::`): lessons and ownership are per repo. */
  repo: string
  root: string
  scope: string[]
  /** The original task spec (bounded). */
  spec: string
  checkCmds: string[]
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
  watch?: Watch
  looping?: boolean
  humanWait?: boolean
  blocked?: string
  gating?: boolean
  gate?: GateResult[]
  overlapWarned?: string[]
  /** "Review now" from the panel: send even if nothing changed since the last review. */
  forceReview?: boolean
  /** Pending review seq for which the "no answer" notification went out. */
  staleNotified?: number
  /** Pending review seq for which the coordinator was reminded. */
  remindedSeq?: number
  /** FIX replies to progress reviews and alerts: steering mid-work, which uses no round. */
  steers?: number
  /** The failing checks in the last review mail; only a new failure is mailed mid-work. */
  failingSent?: string[]
  /** When the early direction check started counting; null once it went out (absent on older jobs: done). */
  earlyFrom?: number | null
}
/** `optOut`: terminals of workers started with `Supervise: off`; their follow-up dispatches stay unsupervised. */
type State = { handle: string | null; jobs: Job[]; optOut?: string[] }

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
type Row = WorkerRow & { runId: string }

const settled = new Set(['succeeded', 'failed', 'cancelled', 'canceled', 'stopped', 'abandoned', 'lost', 'exited'])
/**
 * Whether the coordinator still owes this feature a reply: an unanswered review, or a takeover
 * that ends with DONE (after a TAKEOVER verdict nothing is pending, yet DONE is still to come).
 */
export const awaitsReply = (job: Pick<Job, 'pending' | 'phase'>) => !!job.pending || job.phase === 'takeover'
const active = (job: Job) => job.phase === 'working' || job.phase === 'review' || job.phase === 'takeover'
const rootOf = (workspace: string) => workspace.slice(workspace.indexOf('::') + 2)
const repoOf = (workspace: string) => (workspace.includes('::') ? workspace.slice(0, workspace.indexOf('::')) : workspace)
const scratch = (...parts: string[]) => join(tmpdir(), 'muyu-supervisor', ...parts)
const copiesOf = (job: Job) => scratch(job.id)
/** The coordinator's dispatch command reads its `--agent/--model/--effort` flags from this file. */
export const workerFlagsFile = join(homedir(), '.muyu-supervisor', 'worker-flags')
/** Who supervises: empty means the chat itself; otherwise the flags to start a supervising coordinator. */
export const supervisorFlagsFile = join(homedir(), '.muyu-supervisor', 'supervisor-flags')
/** The failing checks, as compared between reviews. */
export const failingOf = (checks: Check[]) => checks.filter((c) => c.status === 'fail').map((c) => `${c.id}: ${c.detail}`)
/** Muyu refuses storage values over 262,144 bytes; leave room for its own encoding. */
const storageLimit = 240_000
const icon: Record<Check['status'], string> = { pass: '✓', fail: '✗', warn: '!', info: 'i' }

export class Supervisor {
  private state: State = { handle: null, jobs: [] }
  private ledger: Ledger = emptyLedger()
  private queue: Promise<unknown> = Promise.resolve()
  private watchers = new Map<string, () => void>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private intervals: ReturnType<typeof setInterval>[] = []
  private lastRefresh = 0
  /** Muyu's UI language as last reported by the panel (the worker cannot read it itself). */
  private lang: Lang = langOf(systemLocale())
  /** How much `persistable` had to drop at the last save, so the log says it once. */
  private saveLevel = 0
  /** Dispatches seen and deliberately not supervised (`Supervise: off`, or a follow-up of one). */
  private ignored = new Set<string>()
  private refreshTimer: ReturnType<typeof setTimeout> | undefined
  /** Muyu repo id → project name, for labelling lessons. */
  private repoNames = new Map<string, string>()

  constructor(private orca: OrcaWorkerApi) {}

  async start(): Promise<void> {
    const saved = (await this.orca.storage.get('state')) as State | null
    if (saved?.jobs) this.state = saved
    for (const job of this.state.jobs) this.upgrade(job)
    const ledger = (await this.orca.storage.get('ledger')) as Ledger | null
    if (ledger?.lessons) this.ledger = ledger
    if (this.closeReplaced()) await this.save()
    const locale = await this.orca.storage.get('locale')
    if (typeof locale === 'string') this.lang = langOf(locale)
    await this.loadSettings()
    try {
      this.orca.settings.onDidChange(() => {
        void this.loadSettings().then(() => {
          this.changed()
          if (config.enabled) this.enqueue(() => this.refresh())
        })
      })
    } catch {
      // No settings access: defaults stay in force.
    }
    for (const job of this.state.jobs) if (job.phase === 'working') this.watch(job)
    this.intervals.push(setInterval(() => this.enqueue(() => this.refresh()), config.tickMs))
    this.intervals.push(setInterval(() => this.enqueue(() => this.readInbox()), config.inboxPollMs))
    this.orca.events.on('agent.status.changed', (event: any) => this.onStatus(event))
    // The panel lists the lessons of the project in focus; the first event carries the current one.
    this.orca.events.on('workspace.changed', (event: any) => void this.onFocus(event?.context ?? null))
    this.enqueue(() => this.refresh())
  }

  /** Muyu repo id and name of the focused workspace; null when none is focused or it is not a known project. */
  private focused: { repo: string; name: string } | null = null
  private focusSeq = 0
  private inFocus = (repo: string) => !this.focused || repo === this.focused.repo
  /** Worktree identity key (`wt2:local:…`) or instance id → Muyu repo id. */
  private worktreeRepos = new Map<string, string>()

  async onFocus(context: { workspaceId?: string; displayName?: string } | null): Promise<void> {
    const seq = ++this.focusSeq
    const id = context?.workspaceId ?? ''
    const repo = id ? await this.repoOfFocus(id) : ''
    if (seq !== this.focusSeq || repo === (this.focused?.repo ?? '')) return
    const name = repo ? await this.nameOf(repo, context?.displayName || repo) : ''
    if (seq !== this.focusSeq) return
    this.focused = repo ? { repo, name } : null
    this.changed()
  }

  /** `workspace.changed` names a worktree as `identity:wt2:local:<instance>`, jobs as `<repo>::<path>`. */
  private async repoOfFocus(id: string): Promise<string> {
    if (id.includes('::')) return repoOf(id)
    const key = id.replace(/^identity:/, '')
    if (!this.worktreeRepos.has(key)) {
      for (const w of await this.worktrees()) {
        if (!w.repoId) continue
        if (w.identity?.key) this.worktreeRepos.set(w.identity.key, w.repoId)
        if (w.instanceId) this.worktreeRepos.set(w.instanceId, w.repoId)
      }
    }
    return this.worktreeRepos.get(key) ?? ''
  }

  private async worktrees(): Promise<{ repoId?: string; instanceId?: string; identity?: { key?: string } }[]> {
    try {
      return (await muyu<{ worktrees: any[] }>(['worktree', 'list', '--limit', '1000'])).worktrees ?? []
    } catch (error: any) {
      this.orca.log(`worktree list: ${error.message}`)
      return []
    }
  }

  stop(): void {
    for (const i of this.intervals) clearInterval(i)
    for (const t of this.timers.values()) clearTimeout(t)
    for (const dispose of this.watchers.values()) dispose()
  }

  /** Fill fields added in later versions on jobs saved by earlier ones. */
  private upgrade(job: Job): void {
    job.repo ??= repoOf(job.workspace)
    job.spec ??= ''
    job.checkCmds ??= []
    // A check run cannot survive a restart: run it again.
    if (job.gating) {
      job.gating = false
      job.reviewedDispatch = null
      if (job.phase === 'review') job.phase = 'working'
    }
  }

  /** Muyu's model catalog, for resolving the role settings and for the panel's dropdowns. */
  async models(): Promise<ModelOption[]> {
    return readCatalog()
  }

  private async loadSettings(): Promise<void> {
    let s: Record<string, unknown>
    try {
      s = (await this.orca.settings.get()) as Record<string, unknown>
    } catch (error: any) {
      // e.g. a dev reload before `settings:own` is approved: run with the defaults.
      this.orca.log(`settings unavailable, using defaults: ${error?.message ?? error}`)
      return this.writeWorkerFlags()
    }
    const num = (key: string) => (typeof s[key] === 'number' ? (s[key] as number) : Number.NaN)
    config.enabled = s.enabled !== false
    if (num('earlyReviewMinutes') >= 1) config.earlyReviewMs = num('earlyReviewMinutes') * 60_000
    if (num('maxRounds') >= 1) config.maxRounds = Math.floor(num('maxRounds'))
    if (num('stallMinutes') >= 1) config.stallMs = num('stallMinutes') * 60_000
    const options = await this.models()
    const problems: { key: string; detail: string }[] = []
    const choice = (key: string): Choice | null => {
      try {
        return resolveChoice(typeof s[key] === 'string' ? (s[key] as string) : '', options)
      } catch (error: any) {
        problems.push({ key, detail: String(error?.message ?? error) })
        this.orca.log(`setting ${key} ignored: ${error?.message ?? error}`)
        return null
      }
    }
    config.worker = choice('worker') ?? { agent: 'dsh', model: '', effort: '' }
    config.supervisor = choice('supervisor')
    config.settingProblems = problems
    config.notifications = s.notifications !== false
    if (num('checkTimeoutMinutes') >= 1) config.checkTimeoutMs = num('checkTimeoutMinutes') * 60_000
    await this.writeWorkerFlags()
  }

  /**
   * Publish the choices for the coordinator's instructions: `worker-flags` for its
   * `worker-start $(cat …)`, and `supervisor-flags`, empty when the chat itself supervises.
   */
  private async writeWorkerFlags(): Promise<void> {
    try {
      await mkdir(dirname(workerFlagsFile), { recursive: true })
      await writeFile(workerFlagsFile, flagsOf(config.worker) + '\n')
      await writeFile(supervisorFlagsFile, config.supervisor ? flagsOf(config.supervisor) + '\n' : '')
    } catch (error: any) {
      this.orca.log(`worker flags not written: ${error?.message ?? error}`)
    }
  }

  // ---- what the panel, status bar and commands show ----

  private needsYou(job: Job): boolean {
    if (!active(job)) return false
    const stale = !!job.pending && Date.now() - job.pending.sentAt > config.pendingTimeoutMs
    return !!job.blocked || !!job.humanWait || stale
  }

  snapshot(): SupervisorView {
    const view = (job: Job): JobView => ({
      id: job.id,
      title: job.title,
      agent: agentLabel(job.agent),
      root: job.root,
      scope: job.scope,
      phase: job.phase,
      rounds: job.rounds,
      steers: job.steers ?? 0,
      dispatchId: job.dispatchId,
      dispatchCount: job.dispatches.length,
      startedAt: job.startedAt,
      lastReportAt: job.lastReportAt,
      pending: job.pending && { seq: job.pending.seq, kind: job.pending.kind, sentAt: job.pending.sentAt },
      checks: job.checks ?? [],
      files: job.files ?? [],
      checkCmds: job.checkCmds,
      gating: !!job.gating,
      gate: (job.gate ?? []).map((g) => ({ command: g.command, ok: g.ok, code: g.code, ms: g.ms })),
      needsYou: this.needsYou(job),
      blocked: job.blocked ?? null,
      humanWait: !!job.humanWait,
      log: job.log.slice(-30)
    })
    const repoName = (repo: string) => basename(this.state.jobs.find((j) => j.repo === repo)?.root ?? repo)
    return JSON.parse(
      JSON.stringify({
        enabled: config.enabled,
        handle: this.state.handle,
        settings: {
          earlyReviewMinutes: Math.round(config.earlyReviewMs / 60_000),
          maxRounds: config.maxRounds,
          stallMinutes: Math.round(config.stallMs / 60_000),
          worker: labelOf(config.worker),
          supervisor: config.supervisor ? labelOf(config.supervisor) : '',
          problems: config.settingProblems
        },
        // Running features from every project (they may need you); finished ones of the focused project.
        jobs: [...this.state.jobs].reverse().filter((j) => active(j) || this.inFocus(j.repo)).map(view),
        project: this.focused?.name ?? null,
        lessons: this.ledger.lessons
          .filter((l) => this.inFocus(l.repo))
          .sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
          .map((l) => ({ ...l, repoName: l.repoName || repoName(l.repo) })),
        stats: Object.entries(this.ledger.stats).map(([agent, s]) => ({ agent: agentLabel(agent), ...s }))
      })
    )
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
        }) + (this.needsYou(j) ? ' · ' + this.text('lane.needsYou') : '')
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
      job.forceReview = true
      this.note(job, 'log.reviewRequested')
      await this.progress(job)
      return true
    })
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

  deleteLesson(id: string) {
    return this.enqueue(async () => {
      const before = this.ledger.lessons.length
      this.ledger.lessons = this.ledger.lessons.filter((l) => l.id !== id)
      await this.saveLedger()
      return this.ledger.lessons.length < before
    })
  }

  resetMetrics() {
    return this.enqueue(async () => {
      this.ledger.stats = {}
      await this.saveLedger()
      return true
    })
  }

  /** Tell open panels and the status bar that something changed. */
  private changed(): void {
    this.orca.panels.post('supervisor.changed', {})
    const live = this.state.jobs.filter(active)
    const waiting = live.filter((j) => j.pending).length
    const alarm = live.some((j) => j.phase === 'takeover' || this.needsYou(j))
    void this.orca.host
      .call('statusBar.update', {
        id: 'supervisor',
        text: !config.enabled ? this.text('sb.off') : live.length ? this.text('sb.supervising', { n: live.length }) : this.text('sb.idle'),
        tone: !config.enabled ? 'neutral' : alarm ? 'danger' : waiting ? 'warning' : live.length ? 'accent' : 'neutral',
        tooltip: this.summary()
      })
      .catch(() => {})
  }

  private notify(titleKey: string, bodyKey: string, args: Args): void {
    if (!config.notifications) return
    void this.orca.host
      .call('notifications.show', { title: this.text(titleKey, args), body: this.text(bodyKey, args) })
      .catch(() => {})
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
    // A failed write only loses what a restart would remember; the panel must still follow along.
    try {
      await this.orca.storage.set('state', this.persistable())
    } catch (error: any) {
      this.orca.log(`state not saved: ${error?.message ?? error}`)
    }
    this.changed()
  }

  /**
   * The state as one storage value under Muyu's limit. File hash lists, which grow with the
   * worktree, go first: from finished features, then from all of them (a restart then compares
   * the next review against HEAD instead of the last review). The live state keeps everything.
   */
  private persistable(): State {
    // JSON round trip drops undefined fields that Muyu would reject as non-JSON.
    const plain = JSON.parse(JSON.stringify(this.state)) as State
    const fits = () => Buffer.byteLength(JSON.stringify(plain)) <= storageLimit
    const strip = (j: Job) => {
      j.baseline.files = []
      j.reported = null
      j.dispatchBase = []
    }
    let level = 0
    if (!fits()) {
      level = 1
      plain.jobs.filter((j) => !active(j)).forEach(strip)
    }
    if (!fits()) {
      level = 2
      plain.jobs.forEach(strip)
    }
    if (!fits()) {
      level = 3
      for (const j of plain.jobs) {
        j.files = j.files?.slice(0, 200)
        j.unshown = j.unshown?.slice(0, 200)
        j.log = j.log.slice(-10)
      }
    }
    if (level !== this.saveLevel) {
      this.saveLevel = level
      if (level) this.orca.log(`state is large: saved with less detail (level ${level}); a restart compares the next reviews against HEAD`)
    }
    return plain
  }

  private async saveLedger(): Promise<void> {
    try {
      await this.orca.storage.set('ledger', JSON.parse(JSON.stringify(this.ledger)))
    } catch (error: any) {
      this.orca.log(`ledger not saved: ${error?.message ?? error}`)
    }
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

  /** The project's name as Muyu shows it (worktree folders are named after the task, not the project). */
  private projectName(job: Job): Promise<string> {
    return this.nameOf(job.repo, basename(job.root))
  }

  private async nameOf(repo: string, fallback: string): Promise<string> {
    if (!this.repoNames.has(repo)) {
      try {
        const { repos } = await muyu<{ repos: { id: string; displayName?: string; path?: string }[] }>(['repo', 'list'])
        for (const r of repos) this.repoNames.set(r.id, r.displayName || basename(r.path ?? r.id))
      } catch (error: any) {
        this.orca.log(`repo list: ${error.message}`)
      }
    }
    return this.repoNames.get(repo) ?? fallback
  }

  // ---- discovery ----

  private async taskSpec(row: Row): Promise<{ title: string; spec: string }> {
    try {
      const { tasks } = await muyu<{ tasks: { id: string; task_title?: string; spec?: string }[] }>([
        'orchestration', 'task-list', '--run', row.runId, '--full'
      ])
      const task = tasks.find((t) => t.id === row.taskId)
      return { title: task?.task_title || row.taskId, spec: task?.spec ?? '' }
    } catch (error: any) {
      this.orca.log(`task lookup failed for ${row.taskId}: ${error.message}`)
      return { title: row.taskId, spec: '' }
    }
  }

  private async refresh(): Promise<void> {
    this.lastRefresh = Date.now()
    if (!config.enabled) return
    const { runs } = await muyu<{ runs: { id: string; legacy?: boolean }[] }>(['orchestration', 'run-list'])
    const rows = new Map<string, Row>()
    for (const run of runs.filter((r) => !r.legacy).slice(-config.maxRuns)) {
      const { workers } = await muyu<{ workers: WorkerRow[] }>(['orchestration', 'worker-list', '--run', run.id, '--limit', '100'])
      for (const w of workers) rows.set(w.dispatchId, { ...w, runId: run.id })
    }
    let changed = false
    for (const row of rows.values()) {
      if (row.host && row.host !== 'local') continue
      if (this.ignored.has(row.dispatchId) || this.state.jobs.some((j) => j.dispatches.includes(row.dispatchId))) continue
      const running = !settled.has(row.state) && row.liveness !== 'exited'
      // A follow-up's text is only the new message, without the original `Supervise: off`.
      if (row.terminal && this.state.optOut?.includes(row.terminal)) {
        this.ignored.add(row.dispatchId)
        continue
      }
      // A follow-up dispatch reuses the worker's terminal: it continues that job.
      const parent = this.state.jobs.find((j) => j.terminal && j.terminal === row.terminal && (j.phase === 'working' || j.phase === 'review'))
      if (parent) {
        this.attach(parent, row)
        changed = true
        continue
      }
      if (!running || !row.workspace) continue
      if (await this.classify(row)) changed = true
    }
    for (const job of this.state.jobs) {
      if (job.phase === 'working') {
        const row = rows.get(job.dispatchId)
        if (row && settled.has(row.state)) await this.delivery(job, row.state)
        else {
          await this.progress(job)
          await this.watchdog(job, row)
        }
      }
      await this.staleCheck(job)
    }
    if (changed) await this.save()
  }

  /** A follow-up dispatch (on the same worker terminal) continues an existing job. */
  private attach(job: Job, row: Row): void {
    job.dispatchId = row.dispatchId
    job.dispatches.push(row.dispatchId)
    job.taskId = row.taskId
    job.runId = row.runId
    job.phase = 'working'
    job.lastFingerprint = null
    job.dispatchBase = job.reported ?? job.baseline.files
    job.watch = newWatch(Date.now())
    this.note(job, 'log.followUp', { dispatch: row.dispatchId, agent: agentLabel(row.agent ?? '') })
    this.watch(job)
  }

  /** A worker we have not seen: an opt-out (`Supervise: off`, e.g. a supervising coordinator) or a new job. */
  private async classify(row: Row): Promise<boolean> {
    const root = rootOf(row.workspace!)
    if (!root.startsWith('/')) return false
    const { title, spec: text } = await this.taskSpec(row)
    const spec = parseSpec(text)
    if (!spec.supervise) {
      this.ignored.add(row.dispatchId)
      if (!row.terminal) return false
      // Remember the terminal (bounded), so follow-ups sent to this worker are not supervised either.
      this.state.optOut = [...(this.state.optOut ?? []).filter((t) => t !== row.terminal), row.terminal].slice(-200)
      return true
    }
    await this.track(row, root, title, text)
    return true
  }

  private async track(row: Row, root: string, title: string, text: string): Promise<Job> {
    const spec = parseSpec(text)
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
      repo: repoOf(row.workspace!),
      root,
      scope: spec.scope,
      spec: text.slice(0, 8000),
      checkCmds: spec.checks,
      baseline,
      startedAt: Date.now(),
      earlyFrom: Date.now(),
      phase: 'working',
      rounds: 0,
      seq: 0,
      lastReportAt: 0,
      lastFingerprint: null,
      reported: null,
      dispatchBase: baseline.files,
      reviewedDispatch: null,
      pending: null,
      log: [],
      watch: newWatch(Date.now())
    }
    // Files already modified before the worker started: keep copies, so the first review shows only
    // what the worker changed in them rather than everything since HEAD.
    if (baseline.files.length) {
      job.reported = baseline.files
      await saveCopies(root, copiesOf(job), baseline.files.map(([f]) => f)).catch((e) => this.orca.log(`copies: ${e.message}`))
    }
    this.state.jobs.push(job)
    this.closeReplaced()
    this.note(job, 'log.supervising', { title, root, scope: spec.scope.join(', ') })
    if (spec.checks.length) this.note(job, 'log.checksPlanned', { n: spec.checks.length })
    this.watch(job)
    await this.sendLessons(job)
    await this.overlapAlert(job)
    return job
  }

  /**
   * A later worker in the same worktree replaces an earlier one (the coordinator stopped it and started
   * again): otherwise the old job keeps reviewing the new worker's changes. Also run on load, for jobs
   * saved before this rule.
   */
  private closeReplaced(): boolean {
    let closed = false
    for (const old of this.state.jobs) {
      if (!active(old)) continue
      const next = this.state.jobs.find((j) => j !== old && j.root === old.root && j.startedAt > old.startedAt)
      if (!next) continue
      this.close(old, 'closed', 'log.replaced', { dispatch: next.dispatchId })
      closed = true
    }
    return closed
  }

  /** Tell a new worker what reviews in this project keep finding, at no cost to the coordinator. */
  private async sendLessons(job: Job): Promise<void> {
    const lessons = lessonsFor(this.ledger, job.repo)
    if (!lessons.length) return
    const body = [
      'Notes from earlier reviews in this project. Follow them in this task; no reply is needed.',
      ...lessons.map((l) => `- ${l.text}`)
    ].join('\n')
    try {
      const handle = await this.ensureHandle(job.root)
      await muyu(['orchestration', 'send', '--from', handle, '--to', `dispatch:${job.dispatchId}`, '--type', 'status', '--subject', 'Notes from earlier reviews', '--body', body])
      this.note(job, 'log.lessonsSent', { n: lessons.length })
    } catch (error: any) {
      this.orca.log(`lessons not sent to ${job.dispatchId}: ${error.message}`)
    }
  }

  /** Warn when a new task's scope overlaps another live task's in the same repo. */
  private async overlapAlert(job: Job): Promise<void> {
    const hits = this.state.jobs
      .filter((o) => o !== job && active(o) && o.repo === job.repo)
      .map((o) => ({ other: o, paths: scopeOverlap(job.scope, o.scope) }))
      .filter((h) => h.paths.length)
    if (!hits.length) return
    job.overlapWarned = hits.map((h) => h.other.id)
    const detail = hits.map((h) => `"${h.other.title}" (${h.other.dispatchId}): ${list(h.paths)}`).join('; ')
    await this.mail(job, 'alert', null, '', { kinds: ['overlap'], detail })
  }

  // ---- watchdog ----

  private async watchdog(job: Job, row: Row | undefined): Promise<void> {
    job.watch ??= newWatch(job.startedAt)
    let waiting = false
    let live = row ? row.liveness !== 'exited' && row.liveness !== 'lost' : true
    try {
      const info = await muyu<any>(['orchestration', 'worker-show', '--dispatch', job.dispatchId])
      waiting = info.waitingOnHuman === true || info.waitingOnHuman === 'yes' || !!info.observation?.agentWait
      live = info.liveness ? info.liveness !== 'exited' && info.liveness !== 'lost' : live
      if (settled.has(info.state)) return
    } catch (error: any) {
      this.orca.log(`worker-show ${job.dispatchId}: ${error.message}`)
    }
    if (job.humanWait !== waiting) {
      job.humanWait = waiting
      this.changed()
    }
    const kinds = due(job.watch, { live, settled: false, waitingOnHuman: waiting }, Date.now(), config.stallMs, !!job.looping)
    job.looping = false
    if (!kinds.length) return
    if (kinds.includes('idle') || kinds.includes('loop')) bump(this.ledger, job.agent, { stalls: 1 })
    if (kinds.includes('human')) this.notify('notif.human', 'notif.humanBody', { title: job.title })
    for (const kind of kinds) this.note(job, 'log.alert', { kind: '@alert.' + kind })
    await this.mail(job, 'alert', null, '', { kinds })
    await this.saveLedger()
  }

  /**
   * An unanswered review: remind the coordinator once (it may have acted on the mail and not replied),
   * then notify the user. A takeover is not reminded: DONE comes when the work is done.
   */
  private async staleCheck(job: Job): Promise<void> {
    if (!active(job) || !job.pending) return
    const age = Date.now() - job.pending.sentAt
    if (job.pending.kind !== 'takeover' && job.remindedSeq !== job.pending.seq && age >= config.remindAfterMs) {
      job.remindedSeq = job.pending.seq
      await this.remind(job).catch((error) => this.orca.log(`reminder: ${error?.message ?? error}`))
      // Saved, or a restart would remind again.
      await this.save()
    }
    if (job.staleNotified === job.pending.seq || age < config.pendingTimeoutMs) return
    job.staleNotified = job.pending.seq
    this.notify('notif.stale', 'notif.staleBody', { title: job.title, seq: job.pending.seq })
    this.changed()
  }

  /** Same `[sup id#seq]` tag as the review, so a reply to either answers it. */
  private async remind(job: Job): Promise<void> {
    const { seq, kind, messageId, sentAt } = job.pending!
    const label = kind === 'progress' ? 'Progress review' : kind === 'delivery' ? 'Delivery review' : 'Attention'
    const minutes = Math.max(1, Math.round((Date.now() - sentAt) / 60_000))
    const body = [
      `${label} #${seq} for "${job.title}" was sent ${minutes} minutes ago and has no reply yet; the supervisor is waiting for it.`,
      'If you have already acted on it (for example sent the worker fixes), reply now with the verdict.',
      `Reply once, to the review${messageId ? ` (muyu orchestration reply --id ${messageId} --body "...")` : ''} or to this mail, starting with OK, PASS, FIX, REPLAN, TAKEOVER or BLOCKED.`
    ].join('\n')
    const handle = await this.ensureHandle(job.root)
    await muyu(['orchestration', 'send', '--from', handle, '--to', `run:${job.runId}`, '--type', 'question', '--subject', `[sup ${job.id}#${seq}] Reminder: ${label}: ${job.title}`, '--body', body])
    this.note(job, 'log.reminded', { seq })
  }

  // ---- reviews ----

  /** Checks that need the other jobs: files owned by, or also changed by, another live task. */
  private crossChecks(job: Job, ev: Evidence): Check[] {
    const out: Check[] = []
    for (const other of this.state.jobs) {
      if (other === job || !active(other) || other.repo !== job.repo) continue
      const owned = ev.files.filter((f) => !other.scope.includes('.') && inScope(f, other.scope) && !(!job.scope.includes('.') && inScope(f, job.scope)))
      if (owned.length) out.push(check('ownership', 'warn', 'ownership.warn', { other: other.title, files: list(owned) }))
      const both = ev.files.filter((f) => (other.files ?? []).includes(f))
      if (both.length && other.root !== job.root) out.push(check('overlap', 'warn', 'overlap.warn', { other: other.title, files: list(both) }))
    }
    return out
  }

  private async progress(job: Job): Promise<void> {
    if (!config.enabled) return
    let ev = await inspect(job.baseline, job.scope, false)
    ev.checks.push(...this.crossChecks(job, ev))
    if (ev.fingerprint !== job.lastFingerprint && JSON.stringify(ev.files) !== JSON.stringify(job.files)) {
      job.checks = ev.checks
      job.files = ev.files
      this.changed()
    }
    job.watch ??= newWatch(job.startedAt)
    if (observe(job.watch, ev.fingerprint, Date.now())) job.looping = true
    if (!ev.files.length || ev.fingerprint === job.lastFingerprint) return
    // Nothing changed since the last review mail (e.g. right after a follow-up starts): stay quiet.
    if (job.reported && !changedBetween(job.reported, ev.hashes).length && !job.forceReview) {
      job.lastFingerprint = ev.fingerprint
      return
    }
    const force = job.forceReview
    job.forceReview = false
    // Mid-work the coordinator hears once early, to check the direction, and then only of a new failing
    // check (and the watchdog's alerts) until delivery. "Review now" sends regardless.
    if (!force && failingOf(ev.checks).every((f) => job.failingSent?.includes(f))) {
      if (job.earlyFrom == null) return
      if (job.pending && Date.now() - job.pending.sentAt < config.pendingTimeoutMs) return
      const wait = job.earlyFrom + config.earlyReviewMs - Date.now()
      if (wait > 0) return this.schedule(job.root, wait)
    }
    ev = await this.evidence(job)
    ev.checks.push(...this.crossChecks(job, ev))
    job.earlyFrom = null
    await this.mail(job, 'progress', ev)
  }

  private async delivery(job: Job, workerState: string): Promise<void> {
    if (job.reviewedDispatch === job.dispatchId) return
    job.phase = 'review'
    job.reviewedDispatch = job.dispatchId
    job.humanWait = false
    this.unwatchIfIdle(job.root)
    if (!job.checkCmds.length) return this.deliveryMail(job, workerState)
    // Run the task's checks outside the queue so long test runs do not hold up other features.
    job.gating = true
    this.note(job, 'log.gateRunning', { n: job.checkCmds.length })
    await this.save()
    const dispatch = job.dispatchId
    void runChecks(job.root, job.checkCmds, config.checkTimeoutMs)
      .catch((error) => [{ command: job.checkCmds.join(' && '), ok: false, code: null, ms: 0, tail: String(error?.message ?? error), timedOut: false }])
      .then((results) =>
        this.enqueue(async () => {
          if (job.dispatchId !== dispatch || !job.gating) return
          job.gating = false
          job.gate = results
          const failed = results.filter((r) => !r.ok).length
          if (failed) bump(this.ledger, job.agent, { gateFailures: 1 })
          this.note(job, 'log.gateDone', { passed: results.length - failed, total: results.length })
          await this.deliveryMail(job, workerState)
        })
      )
  }

  private async deliveryMail(job: Job, workerState: string): Promise<void> {
    const ev = await this.evidence(job)
    ev.checks.push(...this.crossChecks(job, ev))
    const report = await this.claims(job, ev)
    ev.checks.push(report)
    if (report.key === 'report.unreported' || report.key === 'report.both') {
      bump(this.ledger, job.agent, { mismatches: 1 })
      addLesson(this.ledger, job.repo, await this.projectName(job), 'In worker_done, list every file you changed in filesModified, including modified source files, not only new files.', 'auto', Date.now())
    }
    for (const g of job.gate ?? []) {
      ev.checks.push(check('gate', g.ok ? 'pass' : 'fail', g.ok ? 'gate.pass' : g.timedOut ? 'gate.timeout' : 'gate.fail', { command: g.command, code: g.code ?? '-', s: Math.round(g.ms / 1000) }))
    }
    await this.saveLedger()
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

  private async mail(job: Job, kind: Kind, ev: Evidence | null, workerState = '', alert?: { kinds: (AlertKind | 'overlap' | 'steers')[]; detail?: string }): Promise<void> {
    const handle = await this.ensureHandle(job.root)
    const seq = ++job.seq
    const tag = `[sup ${job.id}#${seq}]`
    const subject =
      kind === 'progress' ? `${tag} Progress review: ${job.title}`
      : kind === 'delivery' ? `${tag} Delivery review: ${job.title}`
      : kind === 'alert' ? `${tag} Attention: ${job.title}`
      : `${tag} Take over: ${job.title}`
    const body = await this.compose(job, kind, ev, workerState, alert)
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
    if (ev) job.failingSent = failingOf(ev.checks)
    if (ev) this.note(job, 'log.sent', { kind: '@kind.' + kind, seq, files: ev.files.length, failing: ev.checks.filter((c) => c.status === 'fail').length })
    else this.note(job, 'log.sentNotice', { kind: '@kind.' + kind, seq })
    if (kind === 'takeover') this.notify('notif.takeover', 'notif.takeoverBody', { title: job.title })
    await this.save()
  }

  private async compose(job: Job, kind: Kind, ev: Evidence | null, workerState: string, alert?: { kinds: string[]; detail?: string }): Promise<string> {
    const max = config.maxRounds
    const send = `muyu orchestration send --to dispatch:${job.dispatchId} --subject "Supervisor feedback" --body "<concrete fixes>"`
    const lines = [
      `Muyu Supervisor · ${agentLabel(job.agent)} worker · dispatch ${job.dispatchId} · correction rounds used ${job.rounds}/${max}`,
      `Worktree: ${job.root}${job.scope.includes('.') ? '' : `   Scope: ${job.scope.join(', ')}`}`
    ]
    const verdictHelp = 'Add a line LESSON: <general rule> to your reply when the problem is one future workers in this project should avoid; the supervisor passes lessons to new workers.'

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

    if (kind === 'alert') {
      const said: Record<string, string> = {
        idle: `The worker is live but has changed no files for ${Math.round(config.stallMs / 60_000)} minutes. Look at what it is doing (muyu orchestration worker-read --dispatch ${job.dispatchId} --limit 20) and nudge or redirect it with send if it is stuck.`,
        loop: 'The worktree keeps returning to an earlier state: the worker appears to be undoing and redoing the same change. Read its output and give it a concrete direction, or stop it.',
        human: `The worker is waiting on a prompt only a human can answer (an approval or a question in its session). Tell the user, or answer it if it is within the task's authority.`,
        gone: `The worker is no longer live but has not reported. Check muyu orchestration worker-show --dispatch ${job.dispatchId}; retry it or take over.`,
        steers: `You have sent this worker ${job.steers ?? 0} corrections mid-work (FIX on progress reviews and alerts); it may not be converging. If the task is unclear, send clearer requirements and reply REPLAN: <what changed>; if the worker cannot do it, reply TAKEOVER. Otherwise reply OK and let it reach delivery.`,
        overlap: `This task's Scope overlaps another live task in the same project: ${alert?.detail ?? ''}. Parallel edits to the same files will conflict at integration. Narrow one of the scopes (send the worker a correction), or let them run in sequence.`
      }
      lines.push('', ...(alert?.kinds ?? []).map((k) => '- ' + said[k]))
      lines.push('', 'Reply OK once handled (it does not use a correction round). REPLAN: <what changed> if the task itself was wrong, TAKEOVER to do it yourself, BLOCKED: <reason> if it needs the user.')
      return lines.join('\n')
    }

    if (ev) {
      const fileList = (files: string[]) => `${files.slice(0, 20).join(', ')}${files.length > 20 ? ' …' : ''}`
      lines.push('', `Changed since supervision began (${ev.files.length}): ${fileList(ev.files)}`)
      const first = job.seq - 1 === 0
      const delta = job.reported && changedBetween(job.reported, ev.hashes)
      if (delta && !first) lines.push(`Changed since review #${job.seq - 1} (${delta.length}): ${delta.length ? fileList(delta) : 'nothing'}`)
      lines.push('Checks:', ...ev.checks.map((c) => `  ${icon[c.status]} ${c.name}: ${c.detail}`))
      const failedGate = (job.gate ?? []).filter((g) => !g.ok)
      if (kind === 'delivery' && failedGate.length) {
        lines.push('', 'Failed check output (last lines):')
        for (const g of failedGate) lines.push(`$ ${g.command}`, g.tail || '(no output)', '')
      }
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
        'This is the one mid-work review: after it you hear again at delivery, or earlier only if a check newly fails or the worker stalls or loops.',
        '- On track → reply OK',
        `- Off track → send it fixes now (it gets them mid-task): ${send}`,
        '  then reply FIX: <one-line summary>   (steering mid-work uses no round; only fixes after delivery do)',
        '  Keep mid-work FIX for direction and clear mistakes; collect small issues for the delivery review.',
        '- The task spec itself was wrong → send the worker the corrected requirements, then reply REPLAN: <what changed>   (does not use a round)',
        '- Not salvageable → reply TAKEOVER and do it yourself.',
        verdictHelp
      )
      return lines.join('\n')
    }

    // Delivery review.
    const last = job.rounds >= max
    const gateRan = (job.gate ?? []).length > 0
    const gateOk = gateRan && (job.gate ?? []).every((g) => g.ok)
    lines.push(
      `The worker reports it has finished (state: ${workerState}). Check its worker_done claims against this evidence; do not trust the report alone.`,
      gateRan
        ? gateOk
          ? 'The task\'s Check commands passed in the worktree (the "check" lines above); you do not need to rerun them, but do verify behaviour the checks do not cover.'
          : 'The task\'s Check commands FAILED (output above): send the failure to the worker unless the check itself is wrong.'
        : 'The task had no Check: lines, so nothing was run for you: run the relevant checks yourself before PASS.'
    )
    lines.push('- Accept → reply PASS')
    if (last) lines.push('- Not acceptable → this was the last round: reply TAKEOVER and finish it yourself.')
    else {
      lines.push(
        `- Needs work → send fixes (this reopens the worker): ${send}`,
        `  then reply FIX: <one-line summary>   (uses correction round ${job.rounds + 1}/${max})`
      )
    }
    lines.push(
      '- The task spec itself was wrong → send the worker the corrected requirements, then reply REPLAN: <what changed>   (does not use a round)',
      '- Take over now → reply TAKEOVER',
      verdictHelp
    )
    return lines.join('\n')
  }

  // ---- verdicts ----

  private async readInbox(): Promise<void> {
    if (!this.state.handle || !this.state.jobs.some(awaitsReply)) return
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
    if (messages.length) {
      await this.save()
      await this.saveLedger()
    }
  }

  private async verdict(job: Job, seq: number, body: string): Promise<void> {
    // The first token is the verdict: an English keyword or a Chinese alias (通过, 修复, 接管 …).
    const token = body.match(/^[^\s:：,，。.\-]+/)?.[0] ?? ''
    const word = verdictAliases[token] ?? token.toUpperCase()
    const detail = body.slice(token.length).replace(/^\s*[:：,，-]\s*/, '').split(/\n|\|\s*(?:LESSON|教训|经验)/i)[0].trim()
    const current = job.pending?.seq === seq
    // What the reply answers: a late reply to an older mail is judged by where the feature stands.
    const midWork = current ? job.pending!.kind === 'progress' || job.pending!.kind === 'alert' : job.phase === 'working'
    this.note(job, 'log.replied', { seq, body: body.slice(0, 200) })
    if (current) job.pending = null
    const lessons = lessonsIn(body)
    const project = lessons.length ? await this.projectName(job) : ''
    for (const text of lessons) {
      if (addLesson(this.ledger, job.repo, project, text, 'coordinator', Date.now())) this.note(job, 'log.lesson', { text })
    }
    const toTakeover = async () => {
      job.phase = 'takeover'
      bump(this.ledger, job.agent, { takeovers: 1 })
      this.note(job, 'log.roundLimit')
      await this.mail(job, 'takeover', null)
    }
    switch (word) {
      case 'OK':
        return
      case 'PASS':
        if (job.phase === 'review') this.close(job, 'passed', 'log.accepted')
        return
      case 'FIX':
        if (midWork) {
          // Steering a running worker: counted, but only a rejected delivery uses a round.
          job.steers = (job.steers ?? 0) + 1
          bump(this.ledger, job.agent, { steers: 1 })
          job.lastFingerprint = null
          this.note(job, 'log.steer', { detail })
          if (job.steers % config.steerAlertEvery === 0) await this.mail(job, 'alert', null, '', { kinds: ['steers'] })
          return
        }
        if (job.rounds >= config.maxRounds) return toTakeover()
        job.rounds++
        bump(this.ledger, job.agent, { rounds: 1 })
        job.phase = 'working'
        job.lastFingerprint = null
        this.watch(job)
        this.note(job, 'log.round', { round: job.rounds, max: config.maxRounds, detail })
        return
      case 'REPLAN': {
        // A corrected task may come with a new `Scope:` line.
        if (/^\s*scope\s*[:：]/im.test(body)) {
          job.scope = parseSpec(body).scope
          this.note(job, 'log.scopeChanged', { scope: job.scope.join(', ') })
        }
        job.phase = 'working'
        job.lastFingerprint = null
        // The corrected task gets its own direction check.
        job.earlyFrom = Date.now()
        bump(this.ledger, job.agent, { replans: 1 })
        this.watch(job)
        this.note(job, 'log.replan', { detail })
        return
      }
      case 'TAKEOVER':
        job.phase = 'takeover'
        bump(this.ledger, job.agent, { takeovers: 1 })
        this.note(job, 'log.tookOver')
        return
      case 'DONE':
        if (job.phase === 'takeover') this.close(job, 'closed', 'log.takeoverDone')
        return
      case 'BLOCKED':
        job.blocked = detail || 'blocked'
        this.note(job, 'log.blocked', { detail })
        this.notify('notif.blocked', 'notif.blockedBody', { title: job.title, detail })
        return
      default:
        this.note(job, 'log.noKeyword')
        if (current) job.pending = { messageId: '', seq, kind: 'progress', sentAt: Date.now() }
    }
  }

  private close(job: Job, phase: 'passed' | 'closed', why: 'log.forgotten' | 'log.accepted' | 'log.takeoverDone' | 'log.replaced', args?: Args): void {
    if (why !== 'log.forgotten' && why !== 'log.replaced') {
      bump(this.ledger, job.agent, {
        finished: 1,
        firstPass: phase === 'passed' && job.rounds === 0 ? 1 : 0,
        durationMs: Date.now() - job.startedAt
      })
      void this.saveLedger()
    }
    job.phase = phase
    job.pending = null
    job.blocked = undefined
    job.humanWait = false
    this.note(job, why, args)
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
