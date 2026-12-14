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
  Heading,
  KeyValue,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  set,
  settings,
  Stack,
  Switch,
  Text,
  type PanelContext,
  type Tone
} from 'orca'
import { langOf, t, type Args } from './i18n'
import type { CheckView, JobView, SupervisorView } from './protocol'

const state = atom<SupervisorView | null>(null)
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

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('supervisor.changed', () => void load()))
  ctx.subscriptions.push(settings.onDidChange(() => void load()))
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
const logText = (e: JobView['log'][number]) => (e.key ? tr(e.key, e.args) : e.text)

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

export default function Panel() {
  const view = read(state)
  const failure = read(error)
  if (failure) return <Callout tone="danger" title={tr('panel.unavailable')}>{failure}</Callout>
  if (!view) return <Text muted>{tr('panel.loading')}</Text>
  const live = view.jobs.filter(isActive)
  const done = view.jobs.filter((j) => !isActive(j))
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>{tr('panel.title')}</Heading>
        <Switch label={tr('panel.toggle')} checked={view.enabled} onChange={(on) => void settings.set('enabled', on)} />
      </Row>
      <Text size="xs" muted>
        {tr('panel.summary', {
          interval: view.settings.reviewIntervalSeconds,
          rounds: view.settings.maxRounds,
          agents: view.settings.agents || tr('panel.agentsAll')
        })}
      </Text>
      {!view.enabled ? (
        <Callout tone="warning" title={tr('panel.paused.title')}>
          {tr('panel.paused.body')}
        </Callout>
      ) : null}
      {live.length ? (
        live.map((job) => <ActiveJob job={job} maxRounds={view.settings.maxRounds} />)
      ) : (
        <EmptyState icon="activity" title={tr('panel.empty.title')} description={tr('panel.empty.body')} />
      )}
      {done.length ? (
        <Collapsible title={tr('panel.finished', { n: done.length })}>
          <List>
            {done.map((job) => (
              <ListItem
                title={job.title}
                description={tr('panel.finishedItem', {
                  phase: tr('phase.' + job.phase),
                  rounds: job.rounds,
                  agent: job.agent,
                  root: job.root
                })}
                icon={job.phase === 'passed' ? 'check' : 'close'}
              />
            ))}
          </List>
        </Collapsible>
      ) : null}
      {view.handle ? (
        <Text size="xs" muted>
          {tr('panel.mailbox', { handle: view.handle })}
        </Text>
      ) : null}
    </Stack>
  )
}
