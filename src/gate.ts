// Runs a task's `Check:` commands in the worker's worktree when it finishes, so the coordinator
// gets real pass/fail evidence instead of the worker's word.
import { spawn } from 'node:child_process'

export type GateResult = { command: string; ok: boolean; code: number | null; ms: number; tail: string; timedOut: boolean }

const secret = /-----BEGIN [^\n]*PRIVATE KEY|(?:password|passwd|secret|api[-_]?key|authorization|token)["'\s]*[:=]\s*\S|\b(?:gh[pousr]_|github_pat_|sk-|AKIA|xox[baprs]-|Bearer\s+)[\w./+=-]{12,}/i

/**
 * The plugin process is started by the Muyu app, so its PATH may lack node, npm and friends.
 * Run each command in the user's login shell, which loads their usual PATH.
 */
function shell(): string {
  const s = process.env.SHELL
  return s && /\/(zsh|bash|sh|fish)$/.test(s) ? s : '/bin/zsh'
}

export function runCheck(root: string, command: string, timeoutMs: number): Promise<GateResult> {
  const started = Date.now()
  return new Promise((resolve) => {
    const child = spawn(shell(), ['-lc', command], {
      cwd: root,
      env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    const keep = (chunk: Buffer) => {
      output += chunk.toString('utf8')
      if (output.length > 200_000) output = output.slice(-100_000)
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 5000).unref()
    }, timeoutMs)
    const finish = (code: number | null) => {
      clearTimeout(timer)
      const lines = output.replace(/\x1b\[[0-9;]*m/g, '').trimEnd().split('\n')
      let tail = lines.slice(-40).join('\n')
      if (secret.test(tail)) tail = '[output may contain credentials; hidden]'
      resolve({ command, ok: code === 0 && !timedOut, code, ms: Date.now() - started, tail, timedOut })
    }
    child.on('error', () => finish(null))
    child.on('close', (code) => finish(code))
  })
}

export async function runChecks(root: string, commands: string[], timeoutMs = 10 * 60_000): Promise<GateResult[]> {
  const results: GateResult[] = []
  for (const command of commands) results.push(await runCheck(root, command, timeoutMs))
  return results
}
