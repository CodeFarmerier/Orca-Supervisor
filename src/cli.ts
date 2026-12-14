// Runs Muyu's own CLI. The plugin worker has no orchestration identity of its own:
// orchestration mail is sent as the supervisor's terminal (`--from <handle>`).
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

// The worker runs in ".../Muyu.app/Contents/Frameworks/Muyu Helper.app/...": use the outer app's CLI.
const app = process.execPath.match(/^(.*?\.app)\//)?.[1]
const bundled = app ? join(app, 'Contents', 'Resources', 'bin', 'muyu') : ''
export const cliPath = bundled && existsSync(bundled) ? bundled : 'muyu'

// Never let the CLI attribute plugin calls to whichever agent session started Muyu.
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) =>
      !/^ORCA_(AGENT_SESSION_ID|AGENT_SESSION_SPAWN_TOKEN|STRUCTURED_SESSION|TERMINAL_HANDLE)$/.test(name)
  )
)

export class CliError extends Error {
  constructor(
    message: string,
    readonly code?: string
  ) {
    super(message)
  }
}

export function muyu<T = any>(args: string[], timeout = 60_000): Promise<T> {
  return new Promise((resolve, reject) => {
    execFile(
      cliPath,
      [...args, '--json'],
      { timeout, maxBuffer: 16 * 1024 * 1024, env },
      (error, stdout) => {
        let response: any
        try {
          response = JSON.parse(stdout)
        } catch {
          return reject(new CliError(`muyu ${args.slice(0, 2).join(' ')}: ${error?.message ?? 'unreadable output'}`))
        }
        if (response.ok === true) return resolve(response.result as T)
        const reason = response.error?.message ?? response.error?.code ?? 'request not confirmed'
        reject(new CliError(String(reason).slice(0, 600), response.error?.code))
      }
    )
  })
}
