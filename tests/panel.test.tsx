// The role settings as dropdowns: one setting holds "model [effort]".
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel'

const view = {
  enabled: true,
  handle: null,
  settings: { earlyReviewMinutes: 3, maxRounds: 3, stallMinutes: 10, worker: 'codex · gpt-6.2-astra · high', supervisor: '', problems: [] },
  jobs: [],
  project: null,
  lessons: [],
  stats: []
}
const models = [
  { agent: 'claude', model: 'claude-sonnet-5-5', label: 'Sonnet 5.5', efforts: [] },
  { agent: 'codex', model: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', efforts: [{ value: 'high', label: 'High' }, { value: 'xhigh', label: 'Extra high' }] },
  { agent: 'dsh', model: '', label: 'dsh', efforts: [] }
]

async function open(settings: Record<string, string>) {
  const host = mockHost({
    settings,
    requests: { 'supervisor.state': view, 'supervisor.models': models, 'supervisor.locale': true }
  })
  const p = await mount(panel, { host, locale: 'en-US' })
  await p.toggle({ label: 'Settings' })
  return { p, host }
}

test('a model and an effort make one setting', async () => {
  const { p, host } = await open({ worker: 'gpt-6.2-astra high' })
  assert.equal(p.valueOf({ label: 'Who does the work' }), 'gpt-6.2-astra')
  assert.equal(p.valueOf({ label: 'Reasoning effort' }), 'high')
  await p.select({ label: 'Reasoning effort' }, 'xhigh')
  assert.equal(host.data().settings.worker, 'gpt-6.2-astra xhigh')
  // A new model starts at its own default effort; a model without efforts shows no effort field.
  await p.select({ label: 'Who does the work' }, 'claude-sonnet-5-5')
  assert.equal(host.data().settings.worker, 'claude-sonnet-5-5')
  assert.equal(p.find({ label: 'Reasoning effort' }), null)
  assert.deepEqual(p.errors, [])
})

test('empty supervisor means this chat; a typed model outside the catalog stays selectable', async () => {
  const { p, host } = await open({ supervisor: '', worker: 'gpt-7' })
  assert.equal(p.valueOf({ label: 'Who supervises' }), '(default)')
  assert.equal(p.valueOf({ label: 'Who does the work' }), 'gpt-7')
  await p.select({ label: 'Who supervises' }, 'gpt-6.2-astra')
  assert.equal(host.data().settings.supervisor, 'gpt-6.2-astra')
})

test('a dropdown saves at once and says so; Save appears only for typed fields', async () => {
  const { p, host } = await open({ worker: 'dsh' })
  assert.equal(p.find({ type: 'Button', text: 'Save' }), null, 'nothing typed: no Save button')
  await p.select({ label: 'Who does the work' }, 'gpt-6.2-astra')
  assert.equal(host.data().settings.worker, 'gpt-6.2-astra')
  assert.ok(p.find({ text: 'Saved.' }), 'the change is confirmed')
  await p.type({ label: 'Minutes before the direction check' }, '5', { replace: true })
  assert.equal(p.find({ text: 'Saved.' }), null)
  await p.press({ type: 'Button', text: 'Save' })
  assert.equal(host.data().settings.earlyReviewMinutes, 5)
  assert.ok(p.find({ text: 'Saved.' }))
  assert.equal(p.find({ type: 'Button', text: 'Save' }), null)
  assert.deepEqual(p.errors, [])
})
