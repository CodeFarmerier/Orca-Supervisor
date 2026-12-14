// Stall and loop detection for a running worker. Pure functions over a small record kept per job.
export type AlertKind = 'idle' | 'human' | 'loop' | 'gone'

export type Watch = {
  /** When the worktree last changed (or when supervision began). */
  lastChangeAt: number
  /** Distinct worktree fingerprints in the order they appeared (bounded). */
  history: string[]
  /** Last time each alert was raised, to avoid repeating it. */
  raised: Partial<Record<AlertKind, number>>
}

export const newWatch = (now: number): Watch => ({ lastChangeAt: now, history: [], raised: {} })

/**
 * Record the current fingerprint. Returns true when the worktree has come back to a state it was
 * already in at least twice before (A → B → A → B → A): the worker is undoing and redoing work.
 */
export function observe(w: Watch, fingerprint: string, now: number): boolean {
  if (w.history[w.history.length - 1] === fingerprint) return false
  const seen = w.history.filter((f) => f === fingerprint).length
  w.history.push(fingerprint)
  if (w.history.length > 30) w.history.shift()
  w.lastChangeAt = now
  return seen >= 2
}

export type WorkerState = { live: boolean; settled: boolean; waitingOnHuman: boolean }

/** Which alerts are due now. Each kind fires once, and `idle` again only after another quiet period. */
export function due(w: Watch, worker: WorkerState, now: number, idleMs: number, looping: boolean): AlertKind[] {
  const out: AlertKind[] = []
  const fire = (kind: AlertKind, again: number | null) => {
    const last = w.raised[kind]
    if (last === undefined || (again !== null && now - last >= again)) {
      w.raised[kind] = now
      out.push(kind)
    }
  }
  if (worker.settled) return out
  if (!worker.live) fire('gone', null)
  if (worker.waitingOnHuman) fire('human', null)
  else delete w.raised.human
  if (looping) fire('loop', idleMs)
  // Idle: quiet for `idleMs`, and not already reported since the last change.
  const lastIdle = w.raised.idle
  if (worker.live && now - w.lastChangeAt >= idleMs && (lastIdle === undefined || lastIdle < w.lastChangeAt)) {
    w.raised.idle = now
    out.push('idle')
  }
  return out
}
