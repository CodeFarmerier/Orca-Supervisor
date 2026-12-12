import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, watch } from 'node:fs'
import { lstat, readdir, readFile, readlink, realpath } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const previewLimit = 16_000
const sensitivePath = /(?:^|\/)(?:\.env(?:$|\.)|\.(?:ssh|aws|npmrc|pypirc|netrc|git-credentials)(?:$|\/)|id_(?:rsa|ed25519|ecdsa)|[^/]*(?:secret|credential|private[-_]key|access[-_]token|keystore|firebase-adminsdk)|google-services\.json)|\.(?:pem|key|p12|pfx|jks|kdbx|gpg)$/i
const sensitiveText = /-----BEGIN [^\n]*PRIVATE KEY|(?:password|passwd|secret|api[-_]?key|authorization|token|access[-_]?key|private[-_]?key)["'\s]*[:=]\s*\S|\b(?:gh[pousr]_|github_pat_|sk-|AKIA|xox[baprs]-|Bearer\s+|eyJ)[\w./+=-]{12,}|:\/\/[^\s/]+:[^\s/]+@|^[+ -][a-z0-9+/]{64,}=*$/im
const dependency = /(?:^|\/)(?:package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|pubspec\.(?:yaml|lock)|Cargo\.(?:toml|lock)|go\.(?:mod|sum)|pom\.xml|build\.gradle(?:\.kts)?|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Podfile(?:\.lock)?|composer\.(?:json|lock))$/i
const ruleFile = /^(?:AGENTS(?:\.override)?\.md|CLAUDE\.md|\.editorconfig|\.gitattributes|analysis_options\.yaml|dart_test\.yaml|pubspec\.yaml|package\.json|tsconfig(?:\..+)?\.json|\.?prettier(?:rc|\.config)(?:\..+)?|\.eslintrc(?:\..+)?|eslint\.config\..+|biome\.jsonc?|pyproject\.toml|ruff\.toml|rustfmt\.toml)$/i
const digest = data => createHash('sha256').update(data).digest('hex')

export function redact(text) {
  return sensitiveText.test(text) ? '[内容可能含凭据，已隐藏，请在原会话核实]' : text
}

export const snapshotId = ({head,files}) => digest(JSON.stringify([head,files]))

// Run Git in the selected checkout, independent of the Orca launch directory.
async function git(root, args, check = false) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  env.GIT_NO_LAZY_FETCH = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  try {
    return (await execute('git', [
      '--no-optional-locks', '--literal-pathspecs', '--no-pager', '-c', 'core.fsmonitor=false',
      '-c', 'color.ui=false', ...args
    ], { cwd: root, windowsHide: true, env, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })).stdout
  } catch (error) {
    // --check exits 2 and includes the offending lines. Never pass these to the panel.
    if (check && error.code === 2) return 'whitespace'
    throw new Error(`Git ${args[0]} 读取失败（${error.code ?? '超时或进程中断'}），请检查工作区和 Git 可用性。`)
  }
}

export async function inspectRoot(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0') ||
      root.split(/[\\/]/).includes('..') || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(root))) {
    throw new Error('需要本地 Git 工作区的绝对路径。')
  }
  const dir = await realpath(root)
  const top = (await git(dir, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '')
  if (!path.isAbsolute(top) || path.relative(dir, await realpath(top))) {
    throw new Error('工作区必须是所选 Git 仓库的根目录。')
  }
  return dir
}

function checkPath(file) {
  if (!file || /[\\:\x00-\x1f\ufffd]/.test(file) ||
      (process.platform === 'win32' && /[. ](?:\/|$)/.test(file)) ||
      file.split('/').some(part => !part || part === '..' || part === '.' || /^\.git$/i.test(part))) {
    throw new Error('不支持绝对路径、父目录、Git 元数据或含特殊字符的文件路径。')
  }
}

// Check every existing parent. A symlink itself may be a Git change, never follow its target.
async function fileInfo(root, file) {
  let absolute = root
  const target = path.join(root, file)
  for (const part of file.split('/')) {
    absolute = path.join(absolute, part)
    let stat
    try {
      stat = await lstat(absolute)
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
      throw error
    }
    if (absolute === target) return stat
    if (stat.isSymbolicLink()) throw new Error('检测到跨符号链接的路径，已停止检查。')
  }
}

async function snapshot(root, scope) {
  const dir = await inspectRoot(root)
  if (!Array.isArray(scope) || !scope.length) throw new Error('未指定允许修改的范围。')
  const paths = [...new Set(scope.map(item => {
    if (typeof item !== 'string') throw new Error('文件范围必须使用仓库相对路径。')
    const entry = item.replaceAll('\\', '/').replace(/\/$/, '')
    if (/[*?]/.test(entry)) throw new Error('文件范围需要具体文件或目录，不支持通配符。')
    if (entry !== '.') checkPath(entry)
    return entry
  }))]
  for (const entry of paths) {
    if (entry !== '.' && (await fileInfo(dir, entry))?.isSymbolicLink()) {
      throw new Error('允许修改的范围不可指向符号链接。')
    }
  }

  const output = await git(dir, ['status', '--porcelain=v2', '--branch', '--no-ahead-behind',
    '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=none'])
  const entries = new Map()
  let head
  for (const row of output.split('\0')) {
    if (row.startsWith('# branch.oid ')) head = row.slice(13)
    if (!row || row.startsWith('# ')) continue
    // Porcelain v2: ordinary and unmerged records have seven and nine fields before the path.
    const match = /^(?:1 (?:[^ ]+ ){7}|u (?:[^ ]+ ){9}|\? )([\s\S]+)$/.exec(row)
    if (!match) throw new Error('无法识别 Git 工作区记录，已暂停检查。')
    const file = match[1]
    checkPath(file)
    const stat = await fileInfo(dir, file)
    // A staged deletion with an untracked replacement has two rows for one path.
    const previous = entries.get(file)
    const hash = createHash('sha256').update(previous?.hash ?? '').update(row).update('\0')
    if (stat?.isFile()) {
      for await (const block of createReadStream(path.join(dir, file))) hash.update(block)
    } else if (stat?.isSymbolicLink()) {
      hash.update(await readlink(path.join(dir, file)))
    }
    const sub = row.split(' ',3)[2]
    const dirtySubmodule = row[0]!=='?' && sub?.startsWith('S') && (sub[2]==='M' || sub[3]==='U')
    entries.set(file, { hash: hash.digest('hex'), stat, type: row[0], tracked:row[0]!=='?' || Boolean(previous), dirtySubmodule })
  }
  if (!head) throw new Error('无法获取工作区 HEAD。')
  const files = [...entries].map(([name, entry]) => [name, entry.hash])
  return { dir, head, paths, entries, files }
}

export async function capture(root, scope) {
  const { dir, head, paths, files } = await snapshot(root, scope)
  return { root: dir, head, paths, files }
}

async function findRules(root, files) {
  const folders = new Set(['.'])
  for (const file of files) {
    if (file === '.') continue
    const stat = await fileInfo(root, file)
    let folder = stat?.isDirectory() ? file : path.posix.dirname(file)
    while (!folders.has(folder)) {
      folders.add(folder)
      folder = path.posix.dirname(folder)
    }
  }
  const rules = []
  for (const folder of folders) {
    if (folder !== '.' && !(await fileInfo(root, folder))?.isDirectory()) continue
    for (const entry of await readdir(path.join(root, folder), { withFileTypes: true })) {
      if (entry.isFile() && ruleFile.test(entry.name)) rules.push(path.posix.join(folder, entry.name))
    }
  }
  return rules.sort()
}

const diffArgs = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--submodule=short']

async function preview(root, head, file, entry) {
  if (sensitivePath.test(file)) return '[敏感文件，已隐藏]'
  if (!entry) return '[此路径已不在 Git 变更列表，请对照派工前的状态核查。]'
  if (entry.stat && (!entry.stat.isFile() || entry.stat.nlink > 1)) return '[链接或子模块，请在本地检查。]'
  if (entry.stat?.size > 1024 * 1024) return '[文件超过 1 MiB，已省略预览。]'
  let patch
  if (entry.type === '?' || head === '(initial)') {
    if (!entry.stat) return '[文件已移除]'
    const source = await readFile(path.join(root, file), 'utf8')
    if (source.includes('\0') || source.includes('\ufffd')) return '[二进制文件或非 UTF-8 内容]'
    patch = source.split('\n').map(line => '+' + line).join('\n')
  } else {
    patch = await git(root, [...diffArgs, head, '--', file])
  }
  if (sensitiveText.test(patch)) return '[可能含凭据，已隐藏]'
  return patch || '[工作区与 HEAD 内容一致，请核对暂存区或文件模式。]'
}

export async function inspect(root, scope, baseline, { includeDiff = false } = {}) {
  const current = await snapshot(root, scope)
  const { dir, head, paths, entries } = current
  if (baseline?.root !== dir || !Array.isArray(baseline.files)) throw new Error('缺少对应工作区的基线。')
  const before = new Map(baseline.files)
  const files = [...new Set([...before.keys(), ...entries.keys()])]
    .filter(file => before.get(file) !== entries.get(file)?.hash).sort()
  for (const file of files) checkPath(file)
  const outside = files.filter(file => !paths.some(p => p === '.' || file === p || file.startsWith(p + '/')))
  const preexisting = files.filter(file => before.has(file))
  const dependencies = files.filter(file => dependency.test(file))
  const sensitive = files.filter(file => sensitivePath.test(file))
  const conflicts = [...entries].filter(([, e]) => e.type === 'u').map(([file]) => file)
  const dirtyModules = [...entries].filter(([,e])=>e.dirtySubmodule).map(([file])=>file)
  const checks = []
  const add = (name, status, detail) => checks.push({ name, status, detail })
  const sample = names => names.slice(0, 5).join('、') + (names.length > 5 ? ` 等 ${names.length} 项` : '')
  add('HEAD', head === baseline.head ? 'pass' : 'fail',
    head === baseline.head ? head.slice(0, 12) : '基线提交已改变，请核查工作区历史和已提交的改动。')
  add('文件范围', outside.length ? 'fail' : 'pass', outside.length ? sample(outside) : `本次变化 ${files.length} 项`)
  if (preexisting.length) add('原有改动重叠', 'warn', sample(preexisting) + '。差异相对 HEAD，可能包含派工前的改动。')
  if (dependencies.length) add('依赖或锁文件', 'warn', sample(dependencies))
  if (sensitive.length) add('敏感文件', 'warn', `已隐藏 ${sensitive.length} 项文件内容，请在本地复核。`)
  if (conflicts.length) add('合并冲突', 'fail', sample(conflicts))
  if (dirtyModules.length) add('子模块', 'fail', '无法逐文件核对脏子模块：'+sample(dirtyModules))

  const tracked = files.filter(file => entries.get(file)?.tracked)
  if (tracked.length) {
    let bad = false
    // Keep each pathspec batch below Windows' command-line limit.
    for (let i = 0; i < tracked.length && !bad;) {
      const args = []
      let size = 0
      while (i < tracked.length && size < 8000) {
        size += tracked[i].length + 4
        args.push(tracked[i++])
      }
      for (const flags of [[], ['--cached']]) {
        if (await git(dir, [...diffArgs, '--check', ...flags, '--', ...args], true)) bad = true
      }
    }
    add('Git 空白检查', bad ? 'fail' : 'pass', bad ? '请检查已跟踪文件的空白符和冲突标记。' : '已检查暂存和未暂存差异。')
  }
  if (files.some(file => entries.get(file)?.type === '?')) add('未跟踪文件', 'info', '未跟踪内容不在 git diff --check 的检查范围内。')
  let diff = ''
  if (includeDiff) {
    for (const file of files) {
      const snippet = await preview(dir, head, file, entries.get(file))
      diff += `\n--- ${file}\n${snippet}\n`
      if (diff.length > previewLimit) {
        diff = diff.slice(0, previewLimit) + '\n… 预览已截断，请在工作区查看完整改动。'
        break
      }
    }
  }
  const rules = await findRules(dir, [...paths, ...files])
  const outsideHashes = outside.map(file => digest(JSON.stringify([file,entries.get(file)?.hash])))
  return { files, outside, outsideHashes, preexisting, diff: diff.trimStart(), fingerprint:snapshotId(current), checks, rules }
}

export function watchRoot(root, onChange) {
  let timer
  let watcher
  const trigger = () => {
    clearTimeout(timer)
    timer = setTimeout(onChange, 450)
  }
  try {
    watcher = watch(root, { recursive: true, persistent: false }, (_, file) => {
      if (file && /(?:^|[\\/])(?:\.git|node_modules|\.dart_tool|\.gradle|\.venv)(?:[\\/]|$)/.test(file)) return
      trigger()
    })
    watcher.on('error', () => { watcher.close(); trigger() })
  } catch (error) {
    // The supervisor's periodic inspection remains active where recursive watches are unavailable.
    if (!['ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'ENOSPC', 'EMFILE', 'ENOSYS'].includes(error.code)) throw error
  }
  return () => { clearTimeout(timer); watcher?.close() }
}
