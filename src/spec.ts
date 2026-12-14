// Lines the coordinator writes into a task spec to steer supervision.
//   Scope: a.js, src/b          files and folders the worker may change
//   Check: npm test             a command run in the worktree when the worker finishes (repeatable)
//   Review: cross               ask for a second reviewer from another model family
//   Supervise: off              do not supervise this task
//   Second review for: <id>     this task is the read-only second review of feature <id>
//   Escalation of: <id>         this task continues feature <id> with a stronger worker
import { normalizeScope } from './evidence'

export type Spec = {
  scope: string[]
  checks: string[]
  supervise: boolean
  crossReview: boolean
  reviewFor: string | null
  escalationOf: string | null
}

const line = (name: string) => new RegExp(`^\\s*${name}\\s*[:：]\\s*(.+?)\\s*$`, 'gim')
const strip = (s: string) => s.trim().replace(/^`+|`+$/g, '').trim()

export function parseSpec(text: string | undefined | null): Spec {
  const spec = text ?? ''
  const scopeLine = line('scope').exec(spec)?.[1]
  let scope = ['.']
  try {
    if (scopeLine) scope = normalizeScope(scopeLine.split(/[,，\s]+/).map(strip).filter(Boolean))
  } catch {
    scope = ['.']
  }
  const checks = [...spec.matchAll(line('check'))].map((m) => strip(m[1])).filter(Boolean)
  return {
    scope,
    checks: [...new Set(checks)].slice(0, 10),
    supervise: !/^\s*supervise\s*[:：]\s*(off|no|false)\b/im.test(spec),
    crossReview: /^\s*review\s*[:：]\s*cross\b/im.test(spec),
    reviewFor: line('second review for').exec(spec)?.[1]?.trim().split(/\s+/)[0] ?? null,
    escalationOf: line('escalation of').exec(spec)?.[1]?.trim().split(/\s+/)[0] ?? null
  }
}

/** Whether two scopes can touch the same path ('.' means unspecified and is not compared). */
export function scopeOverlap(a: string[], b: string[]): string[] {
  if (a.includes('.') || b.includes('.')) return []
  const hits = new Set<string>()
  for (const x of a) {
    for (const y of b) {
      if (x === y || x.startsWith(y + '/')) hits.add(x)
      else if (y.startsWith(x + '/')) hits.add(y)
    }
  }
  return [...hits].sort()
}

/** Whether `file` lies inside one of `scope`'s entries. */
export const inScope = (file: string, scope: string[]) => scope.some((p) => p === '.' || file === p || file.startsWith(p + '/'))
