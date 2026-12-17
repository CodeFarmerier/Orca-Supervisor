// Run with: npm test (muyu plugin test .)
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { flagsOf, optionsOf, resolveChoice } from '../src/models'

const catalog = optionsOf([
  { agent: 'codex', discovered: { models: [{ id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', efforts: [{ value: 'high', label: 'High' }, { value: 'xhigh', label: 'Extra high' }] }] } },
  { agent: 'claude', discovered: { models: [{ id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', efforts: [] }, { id: 'claude-fable-5-2[1m]', label: 'Fable 1M' }] } },
  { agent: 'dsh', discovered: { models: [{ id: '["deepseek-official","deepseek-v4-pro"]', label: 'DeepSeek-V4-Pro' }] } }
])
const flags = (text: string) => {
  const c = resolveChoice(text, catalog)
  return c && flagsOf(c)
}

test('the agent follows from the model', () => {
  assert.equal(flags('gpt-6.2-astra high'), '--agent codex --model gpt-6.2-astra --effort high')
  assert.equal(flags('GPT-6.2-Astra'), '--agent codex --model gpt-6.2-astra')
  assert.equal(flags('claude-sonnet-5-5'), '--agent claude --model claude-sonnet-5-5')
})

test('agents that run their own model get no --model', () => {
  assert.equal(flags('dsh'), '--agent dsh')
  assert.equal(flags('deepseek-v4-pro'), '--agent dsh')
  assert.equal(flags('dsh high'), '--agent dsh')
})

test('models missing from the catalog are guessed by prefix', () => {
  assert.equal(flags('gpt-7 high'), '--agent codex --model gpt-7 --effort high')
  assert.equal(flags('opus'), '--agent claude --model opus')
  assert.equal(flags('cursor'), '--agent cursor')
})

test('empty means the role default; nonsense is refused', () => {
  assert.equal(resolveChoice('  ', catalog), null)
  assert.throws(() => resolveChoice('llama-9', catalog), /not a model/)
  assert.throws(() => resolveChoice('gpt-6.2-astra ultra', catalog), /not an effort/)
  assert.throws(() => resolveChoice('gpt-6.2-astra high; rm -rf ~', catalog))
  assert.ok(!catalog.some((o) => o.model.includes('[')), 'glob characters never reach the flags file')
})
