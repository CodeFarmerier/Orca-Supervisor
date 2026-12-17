// "Who does the work" / "who supervises" is one setting each: a model, optionally followed by a
// reasoning effort ("gpt-6.2-astra high"), or just an agent id ("dsh"). The agent is looked up in
// Muyu's model catalog, which lists the models each agent has discovered.
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** One choice in the panel's dropdown. `model` is empty for agents that run their own configured model. */
export type ModelOption = { agent: string; model: string; label: string; efforts: { value: string; label: string }[] }
export type Choice = { agent: string; model: string; effort: string }

/** Agents Muyu lets pick a model at launch (`worker-start --model`); the rest, dsh included, refuse it. */
const LAUNCH_MODEL = new Set(['claude', 'codex', 'cursor', 'antigravity', 'grok', 'muse', 'omp', 'pi'])
/** Agent ids accepted on their own even when the catalog has not seen them. */
const KNOWN_AGENTS = new Set([...LAUNCH_MODEL, 'dsh', 'zcode', 'opencode', 'opencode2'])
/** Read with `$(cat …)` in a shell command: only plain id characters may get in. */
export const safeId = (value: string) => /^[A-Za-z0-9._:@/+-]*$/.test(value)

const catalogFile = join(homedir(), 'Library', 'Application Support', 'Muyu', 'agent-model-catalog.db')

/** Every model in Muyu's catalog, one entry per agent for agents that cannot take a model. */
export function readCatalog(file = catalogFile): Promise<ModelOption[]> {
  return new Promise((resolve) => {
    execFile('/usr/bin/sqlite3', ['-readonly', '-json', file, 'select value from rows order by seq'], { timeout: 10_000 }, (error, stdout) => {
      if (error) return resolve([])
      try {
        resolve(optionsOf((JSON.parse(stdout || '[]') as { value: string }[]).map((r) => JSON.parse(r.value))))
      } catch {
        resolve([])
      }
    })
  })
}

/** Catalog rows (`{agent, discovered: {models}, live?: {models}}`) to dropdown options. */
export function optionsOf(rows: any[]): ModelOption[] {
  const byKey = new Map<string, ModelOption>()
  for (const row of rows) {
    const agent = String(row?.agent ?? '')
    if (!agent || !safeId(agent)) continue
    if (!LAUNCH_MODEL.has(agent)) {
      byKey.set(agent, { agent, model: '', label: agent, efforts: [] })
      continue
    }
    for (const m of [...(row.discovered?.models ?? []), ...(row.live?.models ?? [])]) {
      const model = String(m?.id ?? '')
      // `claude-fable-5-2[1m]` and the like would be glob patterns in `$(cat …)`.
      if (!model || !safeId(model)) continue
      const efforts = (Array.isArray(m.efforts) ? m.efforts : [])
        .map((e: any) => ({ value: String(e?.value ?? ''), label: String(e?.label ?? e?.value ?? '') }))
        .filter((e: { value: string }) => e.value && safeId(e.value))
      byKey.set(`${agent}\n${model}`, { agent, model, label: String(m.label || model), efforts })
    }
  }
  return [...byKey.values()]
}

/** `gpt-*` is Codex, `claude-*`/opus/sonnet/... is Claude, `deepseek*` is dsh: used when the catalog does not know a model. */
function guessAgent(model: string): string {
  if (/^(gpt-|o\d)/i.test(model)) return 'codex'
  if (/^(claude|opus|sonnet|haiku|fable)/i.test(model)) return 'claude'
  if (/^deepseek/i.test(model)) return 'dsh'
  return ''
}

/**
 * `"gpt-6.2-astra high"` → `{agent: 'codex', model: 'gpt-6.2-astra', effort: 'high'}`; `""` → null.
 * Throws with a message for the log when the text names nothing Muyu can start.
 */
export function resolveChoice(text: string, options: ModelOption[]): Choice | null {
  const [first = '', effort = '', ...rest] = text.trim().split(/\s+/).filter(Boolean)
  if (!first) return null
  if (rest.length || !safeId(first) || !safeId(effort)) throw new Error(`"${text}": write a model, optionally followed by an effort, such as "gpt-6.2-astra high"`)
  const lower = first.toLowerCase()
  const hit =
    options.find((o) => o.model && o.model === first) ??
    options.find((o) => o.model && o.label.toLowerCase() === lower) ??
    options.find((o) => !o.model && o.agent === first)
  let choice: Choice
  if (hit) choice = { agent: hit.agent, model: hit.model, effort }
  else if (KNOWN_AGENTS.has(first)) choice = { agent: first, model: '', effort }
  else {
    const agent = guessAgent(first)
    if (!agent) throw new Error(`"${first}" is not a model in Muyu's catalog or a known agent`)
    choice = { agent, model: LAUNCH_MODEL.has(agent) ? first : '', effort }
  }
  if (!choice.model) {
    // Muyu takes --effort only together with --model.
    choice.effort = ''
    return choice
  }
  const efforts = hit?.efforts ?? []
  if (effort && efforts.length && !efforts.some((e) => e.value === effort)) {
    throw new Error(`"${effort}" is not an effort of ${choice.model}; it takes ${efforts.map((e) => e.value).join(', ')}`)
  }
  return choice
}

/** `--agent a --model m --effort e`. */
export const flagsOf = (c: Choice) => `--agent ${c.agent}` + (c.model ? ` --model ${c.model}` + (c.effort ? ` --effort ${c.effort}` : '') : '')
/** `codex · gpt-6.2-astra · high` for the panel. */
export const labelOf = (c: Choice) => [c.agent, c.model, c.effort].filter(Boolean).join(' · ')
