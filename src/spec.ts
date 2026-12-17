// Lines the coordinator writes into a task spec to steer supervision.
//   Scope: a.js, src/b          files and folders the worker may change
//   Check: npm test             a command run in the worktree when the worker finishes (repeatable)
//   Supervise: off              do not supervise this task
import { normalizeScope } from './evidence'

export type Spec = {
  scope: string[]
  checks: string[]
  supervise: boolean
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
    supervise: !/^\s*supervise\s*[:：]\s*(off|no|false)\b/im.test(spec)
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
