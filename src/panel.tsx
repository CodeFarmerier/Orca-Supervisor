// The Supervisor sidebar panel. No build step: Muyu strips the types and compiles the JSX on load.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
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
import type { CheckView, JobView, SupervisorView } from './protocol'

const state = atom<SupervisorView | null>(null)
const error = atom<string | null>(null)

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
  void load()
}

const phaseTone: Record<JobView['phase'], Tone> = {
  working: 'accent',
  review: 'warning',
  takeover: 'danger',
  passed: 'success',
  closed: 'neutral'
}
const phaseLabel: Record<JobView['phase'], string> = {
  working: 'Working',
  review: 'Delivery review',
  takeover: 'Takeover',
  passed: 'Passed',
  closed: 'Closed'
}
const checkTone: Record<CheckView['status'], Tone> = { pass: 'success', fail: 'danger', warn: 'warning', info: 'neutral' }
const isActive = (j: JobView) => j.phase === 'working' || j.phase === 'review' || j.phase === 'takeover'

function Checks({ checks }: { checks: CheckView[] }) {
  if (!checks.length) return <Text muted size="xs">No changes inspected yet.</Text>
  return (
    <KeyValue
      items={checks.map((c) => ({ label: c.name, value: c.detail, tone: checkTone[c.status] }))}
    />
  )
}

function ActiveJob({ job, maxRounds }: { job: JobView; maxRounds: number }) {
  const waiting = job.pending
  return (
    <Card title={job.title} description={`${job.agent} · ${job.root}`}>
      <Stack gap="sm">
        <Row gap="xs" wrap>
          <Badge tone={phaseTone[job.phase]}>{phaseLabel[job.phase]}</Badge>
          <Badge tone={job.rounds >= maxRounds ? 'danger' : job.rounds ? 'warning' : 'neutral'}>
            {`Rounds ${job.rounds}/${maxRounds}`}
          </Badge>
          {job.dispatchCount > 1 ? <Badge>{`${job.dispatchCount} dispatches`}</Badge> : null}
          {job.scope.includes('.') ? null : <Badge>{`Scope: ${job.scope.join(', ')}`}</Badge>}
        </Row>
        {waiting ? (
          <Text size="xs" tone="warning">
            {`Waiting for the coordinator's verdict on ${waiting.kind} review #${waiting.seq}, sent `}
            <RelativeTime at={waiting.sentAt} />
          </Text>
        ) : job.lastReportAt ? (
          <Text size="xs" muted>
            {'Last review '}
            <RelativeTime at={job.lastReportAt} />
          </Text>
        ) : (
          <Text size="xs" muted>
            {'Supervising since '}
            <RelativeTime at={job.startedAt} />
          </Text>
        )}
        <Text size="xs" weight="medium">{`Changed files (${job.files.length})`}</Text>
        {job.files.length ? <Text size="xs" muted>{job.files.slice(0, 12).join(', ') + (job.files.length > 12 ? ' …' : '')}</Text> : null}
        <Checks checks={job.checks} />
        <Collapsible title="History">
          <Stack gap="xs">
            {[...job.log].reverse().map((entry) => (
              <Text size="xs">
                <RelativeTime at={entry.at} muted />
                {` · ${entry.text}`}
              </Text>
            ))}
          </Stack>
        </Collapsible>
        <Row gap="xs">
          <Button
            size="sm"
            icon="refresh"
            disabled={job.phase !== 'working'}
            tooltip="Send a progress review now"
            onPress={() => plugin.request('supervisor.reviewNow', { id: job.id }).then(load)}
          >
            Review now
          </Button>
          <Button
            size="sm"
            variant="ghost"
            tone="danger"
            icon="close"
            tooltip="Stop tracking this feature; the worker keeps running"
            onPress={() => plugin.request('supervisor.forget', { id: job.id }).then(load)}
          >
            Stop tracking
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const view = read(state)
  const failure = read(error)
  if (failure) return <Callout tone="danger" title="Supervisor unavailable">{failure}</Callout>
  if (!view) return <Text muted>Loading…</Text>
  const live = view.jobs.filter(isActive)
  const done = view.jobs.filter((j) => !isActive(j))
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>Supervisor</Heading>
        <Switch
          label="Supervise"
          checked={view.enabled}
          onChange={(on) => void settings.set('enabled', on)}
        />
      </Row>
      <Text size="xs" muted>
        {`Review at most every ${view.settings.reviewIntervalSeconds}s · takeover after ${view.settings.maxRounds} rounds · agents: ${view.settings.agents || 'all'}`}
      </Text>
      {!view.enabled ? (
        <Callout tone="warning" title="Paused">
          New workers are not picked up and no reviews are sent. Verdict replies are still read.
        </Callout>
      ) : null}
      {live.length ? (
        live.map((job) => <ActiveJob job={job} maxRounds={view.settings.maxRounds} />)
      ) : (
        <EmptyState
          icon="activity"
          title="No features under supervision"
          description="Start a worker with muyu orchestration worker-start; it is picked up within seconds. Add a line `Scope: a.js, src/b` to its task to enable the scope check."
        />
      )}
      {done.length ? (
        <Collapsible title={`Finished (${done.length})`}>
          <List>
            {done.map((job) => (
              <ListItem
                title={job.title}
                description={`${phaseLabel[job.phase]} · ${job.rounds} round(s) · ${job.agent} · ${job.root}`}
                icon={job.phase === 'passed' ? 'check' : 'close'}
              />
            ))}
          </List>
        </Collapsible>
      ) : null}
      {view.handle ? (
        <Text size="xs" muted>
          {'Mailbox terminal: '}
          {view.handle}
          {' (keep the "Muyu Supervisor" tab open)'}
        </Text>
      ) : null}
    </Stack>
  )
}
