// Git evidence for a worker's checkout: what changed since the baseline, and mechanical checks.
// Ported from Orca-Supervisor's worker/evidence.mjs (CodeFarmerier/Orca-Supervisor).
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, watch, type Stats } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readlink, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { list, t, type Args } from './i18n'

const execute = promisify(execFile)
const previewLimit = 12_000
const sensitivePath =
  /(?:^|\/)(?:\.env(?:$|\.)|\.(?:ssh|aws|npmrc|pypirc|netrc|git-credentials)(?:$|\/)|id_(?:rsa|ed25519|ecdsa)|[^/]*(?:secret|credential|private[-_]key|access[-_]token|keystore|firebase-adminsdk)|google-services\.json)|\.(?:pem|key|p12|pfx|jks|kdbx|gpg)$/i
const sensitiveText =
  /-----BEGIN [^\n]*PRIVATE KEY|(?:password|passwd|secret|api[-_]?key|authorization|token|access[-_]?key|private[-_]?key)["'\s]*[:=]\s*\S|\b(?:gh[pousr]_|github_pat_|sk-|AKIA|xox[baprs]-|Bearer\s+|eyJ)[\w./+=-]{12,}|:\/\/[^\s/]+:[^\s/]+@|^[+ -][a-z0-9+/]{64,}=*$/im
const dependency =
  /(?:^|\/)(?:package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|pubspec\.(?:yaml|lock)|Cargo\.(?:toml|lock)|go\.(?:mod|sum)|pom\.xml|build\.gradle(?:\.kts)?|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Podfile(?:\.lock)?|composer\.(?:json|lock))$/i
/**
 * Package-manager and tool caches. Untracked files under them are skipped: a worker that installs
 * dependencies into a cache the repo does not ignore (a `.pnpm-store` with 25,000 files) would
 * otherwise be hashed, copied and stored on every review.
 */
const cacheFolder =
  /^(.*?(?:^|\/)(?:node_modules|\.pnpm-store|bower_components|\.yarn\/(?:cache|unplugged)|\.npm|\.venv|__pycache__|\.gradle|\.tox|\.mypy_cache|\.pytest_cache|\.ruff_cache|\.cache)\/)/
const digest = (data: string) => createHash('sha256').update(data).digest('hex')

export type Baseline = { root: string; head: string; files: [string, string][] }
/** `id`/`key`/`args` let the panel show a check in Muyu's language; `name`/`detail` are English. */
export type Check = { id?: string; key?: string; args?: Args; name: string; status: 'pass' | 'fail' | 'warn' | 'info'; detail: string }

/** Build a check; the English name and detail are kept for review mail and older panels. */
export function check(id: string, status: Check['status'], key: string, args: Args = {}): Check {
  return { id, key, args, status, name: t('en', 'check.' + id), detail: t('en', key, args) }
}
export type Evidence = {
  files: string[]
  outside: string[]
  checks: Check[]
  diff: string
  fingerprint: string
  head: string
  /** Hash of every file Git reports as changed relative to HEAD, for later comparisons. */
  hashes: [string, string][]
  /** Files whose diff was cut off or left out because the preview hit its size limit. */
  unshown: string[]
}

/** Files whose content differs between two hash lists. */
export function changedBetween(before: [string, string][], after: [string, string][]): string[] {
  const a = new Map(before)
  const b = new Map(after)
  return [...new Set([...a.keys(), ...b.keys()])].filter((f) => a.get(f) !== b.get(f)).sort()
}

type Entry = { hash: string; stat: Stats | null; type: string; tracked: boolean; dirtySubmodule: boolean }

async function git(root: string, args: string[], check = false, differences = false): Promise<string> {
  const env: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))
  ) as Record<string, string>
  env.GIT_NO_LAZY_FETCH = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  try {
    const { stdout } = await execute(
      'git',
      ['--no-optional-locks', '--literal-pathspecs', '--no-pager', '-c', 'core.fsmonitor=false', '-c', 'color.ui=false', ...args],
      { cwd: root, env, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }
    )
    return stdout
  } catch (error: any) {
    // `diff --check` exits 2 when it finds problems; its output is never forwarded.
    if (check && error.code === 2) return 'whitespace'
    // `diff --no-index` exits 1 when the files differ; stdout holds the patch.
    if (differences && error.code === 1) return String(error.stdout ?? '')
    throw new Error(`git ${args[0]} failed (${error.code ?? 'timeout'}) in ${root}`)
  }
}

function checkPath(file: string): void {
  if (!file || /[\\:\x00-\x1f�]/.test(file) || file.split('/').some((p) => !p || p === '..' || p === '.' || /^\.git$/i.test(p))) {
    throw new Error(`unsupported path in Git status: ${JSON.stringify(file)}`)
  }
}

// Check every existing parent; never follow a symlink.
async function fileInfo(root: string, file: string): Promise<Stats | null> {
  let absolute = root
  const target = path.join(root, file)
  for (const part of file.split('/')) {
    absolute = path.join(absolute, part)
    let stat: Stats
    try {
      stat = await lstat(absolute)
    } catch (error: any) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
      throw error
    }
    if (absolute === target) return stat
    if (stat.isSymbolicLink()) throw new Error('path crosses a symlink; checks stopped')
  }
  return null
}

export function normalizeScope(scope: string[] | undefined): string[] {
  const paths = (scope ?? []).map((s) => s.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '')).filter(Boolean)
  for (const p of paths) {
    if (p === '.') continue
    if (/[*?]/.test(p)) throw new Error(`scope entries must be files or folders, not globs: ${p}`)
    checkPath(p)
  }
  return paths.length ? [...new Set(paths)] : ['.']
}

async function snapshot(root: string) {
  const dir = await realpath(root)
  const output = await git(dir, [
    'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-z', '--no-renames',
    '--untracked-files=all', '--ignore-submodules=none'
  ])
  const entries = new Map<string, Entry>()
  /** Cache folder → untracked files skipped in it. */
  const skipped = new Map<string, number>()
  let head = ''
  for (const row of output.split('\0')) {
    if (row.startsWith('# branch.oid ')) head = row.slice(13)
    if (!row || row.startsWith('# ')) continue
    const cache = row.startsWith('? ') ? cacheFolder.exec(row.slice(2))?.[1] : undefined
    if (cache) {
      skipped.set(cache, (skipped.get(cache) ?? 0) + 1)
      continue
    }
    // Porcelain v2: ordinary and unmerged records have seven and nine fields before the path.
    const match = /^(?:1 (?:[^ ]+ ){7}|u (?:[^ ]+ ){9}|\? )([\s\S]+)$/.exec(row)
    if (!match) continue
    const file = match[1]
    checkPath(file)
    const stat = await fileInfo(dir, file)
    const previous = entries.get(file)
    const hash = createHash('sha256').update(previous?.hash ?? '').update(row).update('\0')
    if (stat?.isFile()) {
      for await (const block of createReadStream(path.join(dir, file))) hash.update(block as Buffer)
    } else if (stat?.isSymbolicLink()) {
      hash.update(await readlink(path.join(dir, file)))
    }
    const sub = row.split(' ', 3)[2]
    const dirtySubmodule = row[0] !== '?' && !!sub?.startsWith('S') && (sub[2] === 'M' || sub[3] === 'U')
    entries.set(file, { hash: hash.digest('hex'), stat, type: row[0], tracked: row[0] !== '?' || Boolean(previous), dirtySubmodule })
  }
  if (!head) throw new Error('could not read HEAD')
  return { dir, head, entries, skipped }
}

export async function capture(root: string): Promise<Baseline> {
  const { dir, head, entries } = await snapshot(root)
  return { root: dir, head, files: [...entries].map(([name, e]) => [name, e.hash]) }
}

const diffArgs = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--submodule=short']

async function preview(root: string, head: string, file: string, entry: Entry | undefined): Promise<string> {
  if (sensitivePath.test(file)) return '[sensitive file, content hidden]'
  if (!entry) return '[no longer changed relative to HEAD; compare with the state before dispatch]'
  if (entry.stat && (!entry.stat.isFile() || entry.stat.nlink > 1)) return '[link or submodule; inspect locally]'
  if ((entry.stat?.size ?? 0) > 1024 * 1024) return '[larger than 1 MiB; preview omitted]'
  let patch: string
  if (entry.type === '?' || head === '(initial)') {
    if (!entry.stat) return '[removed]'
    const source = await readFile(path.join(root, file), 'utf8')
    if (source.includes('\0') || source.includes('�')) return '[binary or non-UTF-8]'
    patch = source.split('\n').map((line) => '+' + line).join('\n')
  } else {
    patch = await git(root, [...diffArgs, head, '--', file])
  }
  if (sensitiveText.test(patch)) return '[may contain credentials; hidden]'
  return patch || '[same as HEAD; check the index or file mode]'
}

export type Since = { copies: string; hashes: [string, string][] }

/** `carry`: files a previous review could not show (truncated); shown again against HEAD. */
export async function inspect(baseline: Baseline, scope: string[], includeDiff: boolean, since?: Since, carry: string[] = []): Promise<Evidence> {
  const { dir, head, entries, skipped } = await snapshot(baseline.root)
  const before = new Map(baseline.files)
  const files = [...new Set([...before.keys(), ...entries.keys()])]
    .filter((file) => before.get(file) !== entries.get(file)?.hash)
    .sort()
  const outside = files.filter((f) => !scope.some((p) => p === '.' || f === p || f.startsWith(p + '/')))
  const preexisting = files.filter((f) => before.has(f))
  const dependencies = files.filter((f) => dependency.test(f))
  const sensitive = files.filter((f) => sensitivePath.test(f))
  const conflicts = [...entries].filter(([, e]) => e.type === 'u').map(([f]) => f)
  const dirtyModules = [...entries].filter(([, e]) => e.dirtySubmodule).map(([f]) => f)
  const checks: Check[] = []
  const add = (id: string, status: Check['status'], key: string, args: Args = {}) => checks.push(check(id, status, key, args))
  const sample = (names: string[]) => list(names)

  if (head === baseline.head) add('head', 'pass', 'head.pass', { head: head.slice(0, 12) })
  else add('head', 'fail', 'head.fail', { from: baseline.head.slice(0, 12), to: head.slice(0, 12) })
  if (!scope.includes('.')) {
    if (outside.length) add('scope', 'fail', 'scope.fail', { files: sample(outside) })
    else add('scope', 'pass', 'scope.pass', { count: files.length })
  }
  if (preexisting.length) add('preexisting', 'warn', 'preexisting.warn', { files: sample(preexisting) })
  if (dependencies.length) add('dependencies', 'warn', 'dependencies.warn', { files: sample(dependencies) })
  if (sensitive.length) add('sensitive', 'warn', 'sensitive.warn', { count: sensitive.length })
  if (conflicts.length) add('conflicts', 'fail', 'conflicts.fail', { files: sample(conflicts) })
  if (dirtyModules.length) add('submodules', 'fail', 'submodules.fail', { files: sample(dirtyModules) })
  if (skipped.size) {
    const count = [...skipped.values()].reduce((a, b) => a + b, 0)
    add('cache', 'warn', 'cache.warn', { count, folders: sample([...skipped.keys()].sort()) })
  }

  const tracked = files.filter((f) => entries.get(f)?.tracked)
  if (tracked.length) {
    let bad = false
    for (let i = 0; i < tracked.length && !bad; ) {
      const batch: string[] = []
      let size = 0
      while (i < tracked.length && size < 8000) {
        size += tracked[i].length + 4
        batch.push(tracked[i++])
      }
      for (const flags of [[], ['--cached']]) {
        if (await git(dir, [...diffArgs, '--check', ...flags, '--', ...batch], true)) bad = true
      }
    }
    add('whitespace', bad ? 'fail' : 'pass', bad ? 'whitespace.fail' : 'whitespace.pass')
  }

  const hashes: [string, string][] = [...entries].map(([n, e]) => [n, e.hash])
  let diff = ''
  let unshown: string[] = []
  if (includeDiff) {
    const delta = since ? changedBetween(since.hashes, hashes).filter((f) => files.includes(f) || before.has(f)) : files
    const carried = carry.filter((f) => files.includes(f) && !delta.includes(f))
    const targets = [...delta, ...carried]
    const earlier = new Map(since?.hashes ?? [])
    for (const [i, file] of targets.entries()) {
      const text = since && earlier.has(file) && !carried.includes(file)
        ? await since_(dir, head, since.copies, file, entries.get(file))
        : await preview(dir, head, file, entries.get(file))
      diff += `\n--- ${file}${carried.includes(file) ? ' (not fully shown before; against HEAD)' : ''}\n${text}\n`
      if (diff.length > previewLimit) {
        // A file that was already carried once and still does not fit is not carried again.
        const tooLarge = carried.includes(file)
        unshown = targets.slice(tooLarge ? i + 1 : i)
        diff = diff.slice(0, previewLimit) + (tooLarge
          ? `\n… ${file} is too large to show in full; read it in the worktree.`
          : '\n… preview truncated; the rest follows in the next review, or read the worktree.')
        break
      }
    }
  }
  const fingerprint = digest(JSON.stringify([head, hashes]))
  return { files, outside, checks, diff: diff.trimStart(), fingerprint, head, hashes, unshown }
}

// Diff a file against the copy saved at the previous review.
async function since_(root: string, head: string, copies: string, file: string, entry: Entry | undefined): Promise<string> {
  if (sensitivePath.test(file)) return '[sensitive file, content hidden]'
  const old = path.join(copies, file)
  const hasOld = await lstat(old).then((s) => s.isFile(), () => false)
  // Not changed at the previous review, so it was still the HEAD version then.
  if (!hasOld) return preview(root, head, file, entry)
  if (!entry) return '[back to the HEAD version since the previous review]'
  if (!entry.stat) return '[removed since the previous review]'
  if (!entry.stat.isFile()) return '[no longer a regular file]'
  const patch = await git(root, ['diff', '--no-index', '--no-prefix', '--no-color', '--no-ext-diff', '--', old, path.join(root, file)], false, true)
  if (sensitiveText.test(patch)) return '[may contain credentials; hidden]'
  if (!patch) return '[no content change]'
  // Git prints the temp-copy and real paths (resolved, without the leading slash); show repo paths.
  return patch
    .replace(/^diff --git .*$/m, `diff --git a/${file} b/${file}`)
    .replace(/^--- .*$/m, `--- a/${file}`)
    .replace(/^\+\+\+ .*$/m, `+++ b/${file}`)
}

/** Copy the changed files (regular, non-sensitive, at most 1 MiB) so the next review can diff against them. */
export async function saveCopies(root: string, copies: string, files: string[]): Promise<void> {
  await rm(copies, { recursive: true, force: true })
  for (const file of files) {
    if (sensitivePath.test(file)) continue
    const stat = await fileInfo(root, file).catch(() => null)
    if (!stat?.isFile() || stat.size > 1024 * 1024) continue
    await mkdir(path.dirname(path.join(copies, file)), { recursive: true })
    await copyFile(path.join(root, file), path.join(copies, file))
  }
}

export const dropCopies = (copies: string) => rm(copies, { recursive: true, force: true })

/** Debounced recursive watch of a checkout; returns a disposer. */
export function watchRoot(root: string, onChange: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let watcher: ReturnType<typeof watch> | undefined
  const trigger = () => {
    clearTimeout(timer)
    timer = setTimeout(onChange, 1500)
  }
  try {
    watcher = watch(root, { recursive: true, persistent: false }, (_, file) => {
      if (file && /(?:^|[\\/])(?:\.git|node_modules|\.dart_tool|\.gradle|\.venv|dist|build)(?:[\\/]|$)/.test(String(file))) return
      trigger()
    })
    watcher.on('error', () => watcher?.close())
  } catch {
    // Periodic ticks still cover checkouts where a recursive watch is unavailable.
  }
  return () => {
    clearTimeout(timer)
    watcher?.close()
  }
}
