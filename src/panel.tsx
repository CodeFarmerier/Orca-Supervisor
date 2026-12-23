// The Supervisor sidebar panel, in Muyu's UI language. No build step: Muyu strips the types and
// compiles the JSX on load.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  env,
  Field,
  Input,
  Heading,
  KeyValue,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  settings,
  Stack,
  Switch,
  Text,
  update,
  type PanelContext,
  type Tone
} from 'orca'
import { known, langOf, t, type Args } from './i18n'
import type { CheckView, JobView, LessonView, StatsView, SupervisorView } from './protocol'
import type { ModelOption } from './models'
import { optionKey, SETTINGS, type SettingMeta } from './settings-meta'

const state = atom<SupervisorView | null>(null)
/** Current setting values (defaults included), edits not yet saved, and per-field errors. */
const values = atom<Record<string, unknown> | null>(null)
const drafts = atom<Record<string, string>>({})
const fieldErrors = atom<Record<string, string>>({})
const saved = atom(false)
/** The dropdown or switch that just saved itself, to confirm it next to the field. */
const justSaved = atom<string | null>(null)
/** Muyu's model catalog; empty when it cannot be read, and the role settings fall back to text fields. */
const models = atom<ModelOption[]>([])
const error = atom<string | null>(null)
const tr = (key: string, args?: Args) => t(langOf(env.locale), key, args)

async function load(): Promise<void> {
  try {
    set(state, await plugin.request('supervisor.state'))
    set(error, null)
  } catch (e) {
    set(error, (e as Error).message)
  }
}

async function loadSettings(): Promise<void> {
  try {
    set(values, (await settings.get()) as Record<string, unknown>)
  } catch {
    // No settings access: the form stays hidden.
  }
  try {
    set(models, await plugin.request('supervisor.models'))
  } catch {
    set(models, [])
  }
}

/** Save edited text fields; integers are checked against the setting's range first. */
/** Dropdowns and switches save as soon as they change; confirm it beside the field. */
async function saveNow(key: string, value: unknown): Promise<void> {
  try {
    await settings.set(key, value as never)
    update(fieldErrors, (e) => Object.fromEntries(Object.entries(e).filter(([k]) => k !== key)))
    set(justSaved, key)
  } catch (e) {
    update(fieldErrors, (errs) => ({ ...errs, [key]: (e as Error).message }))
    set(justSaved, null)
  }
}

async function saveDrafts(): Promise<void> {
  const errors: Record<string, string> = {}
  for (const [key, raw] of Object.entries(read(drafts))) {
    const meta = SETTINGS.find((s) => s.key === key)
    if (!meta) continue
    let value: string | number = raw.trim()
    if (meta.type === 'integer') {
      const n = Number(value)
      if (!/^\d+$/.test(String(value)) || n < (meta.minimum ?? 0) || n > (meta.maximum ?? Number.MAX_SAFE_INTEGER)) {
        errors[key] = tr('settings.range', { min: meta.minimum ?? 0, max: meta.maximum ?? '∞' })
        continue
      }
      value = n
    }
    try {
      await settings.set(key, value)
    } catch (e) {
      errors[key] = (e as Error).message
    }
  }
  set(fieldErrors, errors)
  set(justSaved, null)
  update(drafts, (d) => Object.fromEntries(Object.entries(d).filter(([key]) => errors[key])))
  set(saved, !Object.keys(errors).length)
  await loadSettings()
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('supervisor.changed', () => void load()))
  ctx.subscriptions.push(
    settings.onDidChange(() => {
      void load()
      void loadSettings()
    })
  )
  void loadSettings()
  // The worker cannot read Muyu's language; tell it so the status bar and commands follow along.
  void plugin.request('supervisor.locale', { locale: env.locale }).catch(() => {})
  void load()
}

const phaseTone: Record<JobView['phase'], Tone> = {
  working: 'accent',
  review: 'warning',
  takeover: 'danger',
  passed: 'success',
  closed: 'neutral'
}
const checkTone: Record<CheckView['status'], Tone> = { pass: 'success', fail: 'danger', warn: 'warning', info: 'neutral' }
const isActive = (j: JobView) => j.phase === 'working' || j.phase === 'review' || j.phase === 'takeover'
// Entries recorded before translations existed carry only English text.
const checkLabel = (c: CheckView) => (c.id ? tr('check.' + c.id) : c.name)
const checkDetail = (c: CheckView) => (c.key ? tr(c.key, c.args) : c.detail)
const logText = (e: JobView['log'][number]) => (e.key && known(e.key) ? tr(e.key, e.args) : e.text)
const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : '–')
const minutes = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`)

function Checks({ checks }: { checks: CheckView[] }) {
  if (!checks.length) return <Text muted size="xs">{tr('panel.noInspection')}</Text>
  return <KeyValue items={checks.map((c) => ({ label: checkLabel(c), value: checkDetail(c), tone: checkTone[c.status] }))} />
}

function ActiveJob({ job, maxRounds }: { job: JobView; maxRounds: number }) {
  const waiting = job.pending
  return (
    <Card title={job.title} description={`${job.agent} · ${job.root}`}>
      <Stack gap="sm">
        <Row gap="xs" wrap>
          <Badge tone={phaseTone[job.phase]}>{tr('phase.' + job.phase)}</Badge>
          <Badge tone={job.rounds >= maxRounds ? 'danger' : job.rounds ? 'warning' : 'neutral'}>
            {tr('badge.rounds', { n: job.rounds, max: maxRounds })}
          </Badge>
          {job.steers ? <Badge>{tr('badge.steers', { n: job.steers })}</Badge> : null}
          {job.blocked ? <Badge tone="danger">{tr('badge.blocked', { detail: job.blocked })}</Badge> : null}
          {job.humanWait ? <Badge tone="danger">{tr('badge.humanWait')}</Badge> : null}
          {job.gating ? <Badge tone="accent">{tr('badge.gating')}</Badge> : job.checkCmds.length ? <Badge>{tr('badge.checks', { n: job.checkCmds.length })}</Badge> : null}
          {job.dispatchCount > 1 ? <Badge>{tr('badge.dispatches', { n: job.dispatchCount })}</Badge> : null}
          {job.scope.includes('.') ? null : <Badge>{tr('badge.scope', { scope: job.scope.join(', ') })}</Badge>}
        </Row>
        {waiting ? (
          <Text size="xs" tone="warning">
            {tr('panel.waiting', { kind: '@kind.' + waiting.kind, seq: waiting.seq })}
            <RelativeTime at={waiting.sentAt} />
          </Text>
        ) : (
          <Text size="xs" muted>
            {tr(job.lastReportAt ? 'panel.lastReview' : 'panel.since')}
            <RelativeTime at={job.lastReportAt || job.startedAt} />
          </Text>
        )}
        <Text size="xs" weight="medium">{tr('panel.changedFiles', { n: job.files.length })}</Text>
        {job.files.length ? (
          <Text size="xs" muted>
            {job.files.slice(0, 12).join(', ') + (job.files.length > 12 ? ' …' : '')}
          </Text>
        ) : null}
        <Checks checks={job.checks} />
        {job.gate.length ? (
          <KeyValue
            label={tr('panel.gate')}
            items={job.gate.map((g) => ({
              label: g.command,
              value: tr(g.ok ? 'gate.pass' : 'gate.fail', { command: '', code: g.code ?? '-', s: Math.round(g.ms / 1000) }).trim(),
              tone: g.ok ? 'success' : 'danger',
              code: true
            }))}
          />
        ) : null}
        <Collapsible title={tr('panel.history')}>
          <Stack gap="xs">
            {[...job.log].reverse().map((entry) => (
              <Text size="xs">
                <RelativeTime at={entry.at} muted />
                {` · ${logText(entry)}`}
              </Text>
            ))}
          </Stack>
        </Collapsible>
        <Row gap="xs">
          <Button
            size="sm"
            icon="refresh"
            disabled={job.phase !== 'working'}
            tooltip={tr('btn.reviewNow.tip')}
            onPress={() => plugin.request('supervisor.reviewNow', { id: job.id }).then(load)}
          >
            {tr('btn.reviewNow')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            tone="danger"
            icon="close"
            tooltip={tr('btn.stop.tip')}
            onPress={() => plugin.request('supervisor.forget', { id: job.id }).then(load)}
          >
            {tr('btn.stop')}
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function Lane({ title, tone, jobs, maxRounds }: { title: string; tone: Tone; jobs: JobView[]; maxRounds: number }) {
  if (!jobs.length) return null
  return (
    <Stack gap="sm">
      <Row gap="xs" align="center">
        <Text weight="semibold">{title}</Text>
        <Badge tone={tone}>{String(jobs.length)}</Badge>
      </Row>
      {jobs.map((job) => (
        <ActiveJob job={job} maxRounds={maxRounds} />
      ))}
    </Stack>
  )
}

function Lessons({ lessons, project }: { lessons: LessonView[]; project: string | null }) {
  return (
    <Collapsible title={project ? tr('panel.lessonsOf', { n: lessons.length, project }) : tr('panel.lessons', { n: lessons.length })}>
      {lessons.length ? (
        <Stack gap="xs">
          {lessons.map((l) => (
            <Row justify="between" align="start" gap="sm">
              <Stack gap="none">
                <Text size="xs">{l.text}</Text>
                <Text size="xs" muted>
                  {project
                    ? tr('panel.lessonItemHere', { count: l.count, source: tr('source.' + l.source) })
                    : tr('panel.lessonItem', { repo: l.repoName || l.repo, count: l.count, source: tr('source.' + l.source) })}
                </Text>
              </Stack>
              <Button size="xs" variant="ghost" icon="delete" tooltip={tr('btn.deleteLesson')} onPress={() => plugin.request('supervisor.lessons.delete', { id: l.id }).then(load)}>
                {tr('btn.deleteLesson')}
              </Button>
            </Row>
          ))}
        </Stack>
      ) : (
        <Text size="xs" muted>{tr(project ? 'panel.lessons.emptyHere' : 'panel.lessons.empty')}</Text>
      )}
    </Collapsible>
  )
}

function Metrics({ stats }: { stats: StatsView[] }) {
  return (
    <Collapsible title={tr('panel.metrics')}>
      {stats.length ? (
        <Stack gap="sm">
          {stats.map((s) => (
            <KeyValue
              label={s.agent}
              items={[
                { label: tr('metric.finished'), value: s.finished },
                { label: tr('metric.firstPass'), value: pct(s.firstPass, s.finished), tone: s.finished && s.firstPass / s.finished >= 0.7 ? 'success' : 'warning' },
                { label: tr('metric.rounds'), value: s.rounds },
                { label: tr('metric.steers'), value: s.steers ?? 0 },
                { label: tr('metric.takeovers'), value: s.takeovers, tone: s.takeovers ? 'danger' : 'neutral' },
                { label: tr('metric.replans'), value: s.replans },
                { label: tr('metric.mismatches'), value: s.mismatches, tone: s.mismatches ? 'warning' : 'neutral' },
                { label: tr('metric.stalls'), value: s.stalls },
                { label: tr('metric.gateFailures'), value: s.gateFailures },
                { label: tr('metric.duration'), value: s.finished ? minutes(s.durationMs / s.finished) : '–' }
              ]}
            />
          ))}
          <Button size="xs" variant="ghost" icon="delete" onPress={() => plugin.request('supervisor.metrics.reset').then(load)}>
            {tr('btn.resetMetrics')}
          </Button>
        </Stack>
      ) : (
        <Text size="xs" muted>{tr('panel.metrics.empty')}</Text>
      )}
    </Collapsible>
  )
}

/** Muyu's Select refuses an empty option value; the UI uses a placeholder for "agent default". */
const DEFAULT_OPTION = '(default)'
const toOption = (v: string) => (v === '' ? DEFAULT_OPTION : v)
const fromOption = (v: string) => (v === DEFAULT_OPTION ? '' : v)

const effortLabel = (e: { value: string; label: string }) => (known(`effort.${e.value}`) ? tr(`effort.${e.value}`) : e.label)

/** A role setting ("gpt-6.2-astra high") as a model dropdown plus, when the model has them, an effort dropdown. */
function ModelPicker({ meta, value }: { meta: SettingMeta; value: string }) {
  const [first = '', effort = ''] = value.trim().split(/\s+/)
  const options = read(models)
  const picked = options.find((o) => (o.model || o.agent) === first)
  const choices = [
    { value: DEFAULT_OPTION, label: tr(`set.${meta.key}.opt.default`) },
    ...options.map((o) => ({ value: o.model || o.agent, label: o.model ? `${o.agent} · ${o.label}` : o.agent })),
    // Typed in Settings and not in the catalog: keep it selectable.
    ...(first && !picked ? [{ value: first, label: first }] : [])
  ]
  const title = tr(`set.${meta.key}.title`)
  return (
    <Field label={title} description={tr(`set.${meta.key}.desc`)} error={read(fieldErrors)[meta.key]}>
      <Stack gap="xs">
        <Select
          label={title}
          labelHidden
          value={toOption(first)}
          options={choices}
          // Efforts differ between models: a new model starts at its default.
          onChange={(v) => void saveNow(meta.key, fromOption(v))}
        />
        {picked?.efforts.length ? (
          <Select
            label={tr('set.effort')}
            value={toOption(effort)}
            options={[{ value: DEFAULT_OPTION, label: tr('opt.default') }, ...picked.efforts.map((e) => ({ value: e.value, label: effortLabel(e) }))]}
            onChange={(v) => void saveNow(meta.key, fromOption(v) ? `${first} ${fromOption(v)}` : first)}
          />
        ) : null}
        <SavedNote field={meta.key} />
      </Stack>
    </Field>
  )
}

function SavedNote({ field }: { field: string }) {
  return read(justSaved) === field ? <Text size="xs" tone="success">{tr('settings.saved')}</Text> : null
}

function SettingsForm() {
  const current = read(values)
  if (!current) return null
  const edits = read(drafts)
  const errors = read(fieldErrors)
  const dirty = Object.keys(edits).length > 0
  return (
    <Collapsible title={tr('panel.settings')}>
      <Stack gap="md">
        <Text size="xs" muted>{tr('panel.settings.hint')}</Text>
        {SETTINGS.filter((s) => s.key !== 'enabled').map((s) => {
          const title = tr(`set.${s.key}.title`)
          const desc = tr(`set.${s.key}.desc`)
          if (s.type === 'boolean') {
            return (
              <Stack gap="xs">
                <Switch label={title} checked={(current[s.key] ?? s.default) !== false} onChange={(on) => void saveNow(s.key, on)} />
                <Text size="xs" muted>{desc}</Text>
                <SavedNote field={s.key} />
              </Stack>
            )
          }
          if (s.models && read(models).length) return <ModelPicker meta={s} value={String(current[s.key] ?? s.default)} />
          if (s.enum) {
            return (
              <Field label={title} description={desc} error={errors[s.key]}>
                <Stack gap="xs">
                  <Select
                    label={title}
                    labelHidden
                    value={toOption(String(current[s.key] ?? s.default))}
                    options={s.enum.map((v) => ({ value: toOption(v), label: tr(optionKey(s.key, v)) }))}
                    onChange={(v) => void saveNow(s.key, fromOption(v))}
                  />
                  <SavedNote field={s.key} />
                </Stack>
              </Field>
            )
          }
          return (
            <Field label={title} description={desc} error={errors[s.key]}>
              <Input
                label={title}
                labelHidden
                value={edits[s.key] ?? String(current[s.key] ?? s.default)}
                placeholder={s.placeholder}
                invalid={!!errors[s.key]}
                onChange={(v) => {
                  set(saved, false)
                  set(justSaved, null)
                  update(drafts, (d) => ({ ...d, [s.key]: v }))
                }}
                onSubmit={() => void saveDrafts()}
              />
            </Field>
          )
        })}
        {/* Only typed fields wait for Save; dropdowns and switches have already saved. */}
        {dirty ? (
          <Row gap="sm" align="center">
            <Button size="sm" icon="check" onPress={() => saveDrafts()}>
              {tr('btn.save')}
            </Button>
          </Row>
        ) : read(saved) ? (
          <Text size="xs" tone="success">{tr('settings.saved')}</Text>
        ) : null}
      </Stack>
    </Collapsible>
  )
}

export default function Panel() {
  const view = read(state)
  const failure = read(error)
  if (failure) return <Callout tone="danger" title={tr('panel.unavailable')}>{failure}</Callout>
  if (!view) return <Text muted>{tr('panel.loading')}</Text>
  const s = view.settings
  const live = view.jobs.filter(isActive)
  const needsYou = live.filter((j) => j.needsYou)
  const coordinator = live.filter((j) => !j.needsYou && (j.pending || j.phase === 'review' || j.phase === 'takeover'))
  const working = live.filter((j) => !needsYou.includes(j) && !coordinator.includes(j))
  const done = view.jobs.filter((j) => !isActive(j))
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>{tr('panel.title')}</Heading>
        <Switch label={tr('panel.toggle')} checked={view.enabled} onChange={(on) => void settings.set('enabled', on)} />
      </Row>
      <Stack gap="none">
        <Text size="xs" muted>
          {tr('panel.summary', { early: s.earlyReviewMinutes, rounds: s.maxRounds, supervisor: s.supervisor || tr('panel.thisChat') })}
        </Text>
        <Text size="xs" muted>
          {tr('panel.settingsLine2', { stall: s.stallMinutes, worker: s.worker })}
        </Text>
      </Stack>
      {s.problems.map((p) => (
        <Callout tone="warning">{tr('set.problem', { title: tr(`set.${p.key}.title`), detail: p.detail })}</Callout>
      ))}
      {!view.enabled ? (
        <Callout tone="warning" title={tr('panel.paused.title')}>
          {tr('panel.paused.body')}
        </Callout>
      ) : null}
      {live.length ? (
        <Stack gap="md">
          <Lane title={tr('lane.needsYou')} tone="danger" jobs={needsYou} maxRounds={s.maxRounds} />
          <Lane title={tr('lane.coordinator')} tone="warning" jobs={coordinator} maxRounds={s.maxRounds} />
          <Lane title={tr('lane.working')} tone="accent" jobs={working} maxRounds={s.maxRounds} />
        </Stack>
      ) : (
        <EmptyState icon="activity" title={tr('panel.empty.title')} description={tr('panel.empty.body')} />
      )}
      {done.length ? (
        <Collapsible title={view.project ? tr('panel.finishedOf', { n: done.length, project: view.project }) : tr('panel.finished', { n: done.length })}>
          <List>
            {done.map((job) => (
              <ListItem
                title={job.title}
                description={tr('panel.finishedItem', { phase: tr('phase.' + job.phase), rounds: job.rounds, agent: job.agent, root: job.root })}
                icon={job.phase === 'passed' ? 'check' : 'close'}
              />
            ))}
          </List>
        </Collapsible>
      ) : null}
      <Lessons lessons={view.lessons} project={view.project} />
      <Metrics stats={view.stats} />
      <SettingsForm />
      {view.handle ? (
        <Text size="xs" muted>
          {tr('panel.mailbox', { handle: view.handle })}
        </Text>
      ) : null}
    </Stack>
  )
}
