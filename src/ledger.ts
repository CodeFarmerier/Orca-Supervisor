// Lessons (recurring review findings, per project) and metrics (per worker agent).
export type Lesson = {
  id: string
  /** Muyu repo id: lessons belong to one project. */
  repo: string
  repoName: string
  text: string
  source: 'coordinator' | 'auto'
  count: number
  firstAt: number
  lastAt: number
}

export type Stats = {
  finished: number
  firstPass: number
  rounds: number
  /** FIX replies mid-work (no round used). */
  steers: number
  takeovers: number
  replans: number
  mismatches: number
  stalls: number
  gateFailures: number
  durationMs: number
}

export type Ledger = { lessons: Lesson[]; stats: Record<string, Stats> }

export const emptyLedger = (): Ledger => ({ lessons: [], stats: {} })
export const emptyStats = (): Stats => ({
  finished: 0, firstPass: 0, rounds: 0, steers: 0, takeovers: 0, replans: 0, mismatches: 0, stalls: 0, gateFailures: 0, durationMs: 0
})

const normal = (text: string) => text.toLowerCase().replace(/[\s。．.!！]+$/g, '').replace(/\s+/g, ' ').trim()

export function addLesson(ledger: Ledger, repo: string, repoName: string, text: string, source: Lesson['source'], now: number): Lesson | null {
  const clean = text.trim().slice(0, 400)
  if (clean.length < 8) return null
  const same = ledger.lessons.find((l) => l.repo === repo && normal(l.text) === normal(clean))
  if (same) {
    same.count++
    same.lastAt = now
    return same
  }
  const lesson: Lesson = { id: `l${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, repo, repoName, text: clean, source, count: 1, firstAt: now, lastAt: now }
  ledger.lessons.push(lesson)
  // Bounded per project: drop the least repeated, oldest ones.
  const mine = ledger.lessons.filter((l) => l.repo === repo)
  if (mine.length > 40) {
    const drop = mine.sort((a, b) => a.count - b.count || a.lastAt - b.lastAt)[0]
    ledger.lessons = ledger.lessons.filter((l) => l !== drop)
  }
  return lesson
}

/** The lessons a new worker in `repo` should hear: most repeated first, then most recent. */
export function lessonsFor(ledger: Ledger, repo: string, max = 8): Lesson[] {
  return ledger.lessons
    .filter((l) => l.repo === repo)
    .sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
    .slice(0, max)
}

export function bump(ledger: Ledger, agent: string, change: Partial<Stats>): void {
  const s = (ledger.stats[agent] ??= emptyStats())
  for (const [key, value] of Object.entries(change) as [keyof Stats, number][]) s[key] = (s[key] ?? 0) + value
}

/** `LESSON: …` (or 教训/经验：…) anywhere in a verdict reply; one per line. */
export function lessonsIn(body: string): string[] {
  return [...body.matchAll(/(?:^|\n|\|)\s*(?:LESSON|教训|经验)\s*[:：]\s*([^\n|]+)/gi)].map((m) => m[1].trim()).filter(Boolean)
}

/** `dsh/["deepseek-official","deepseek-flash"]` → `dsh · deepseek-flash` */
export function agentLabel(agent: string): string {
  const [name, rest] = [agent.split('/')[0], agent.slice(agent.indexOf('/') + 1)]
  if (!agent.includes('/')) return agent
  const model = rest.match(/"([^"]+)"\s*\]?\s*$/)?.[1] ?? rest
  return `${name} · ${model}`
}
