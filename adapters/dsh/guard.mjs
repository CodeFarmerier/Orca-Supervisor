import { lstatSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export const name = 'orca-supervisor-write-guard'
export const inject = ['tools', 'workingDirectory']

const readTools = new Set(['read', 'read_image', 'grep', 'glob'])
const deny = 'Orca Supervisor 拒绝本次操作。'

function within(root, path) {
  const part = relative(root, path)
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep)
}

function safeParts(path) {
  if (typeof path !== 'string' || !path || path.startsWith('~') ||
      isAbsolute(path) || /[:\x00-\x1f]/.test(path)) return false
  return path.split(/[\\/]/).every(part =>
    part && !/[. ]$/.test(part) && !/^\.git$/i.test(part) &&
    !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))
}

// A local ACP example. The original session directory determines scope even
// after an agent changes its current directory.
export function apply(ctx, config) {
  const { workspace, writable } = config ?? {}
  if (typeof workspace !== 'string' || !isAbsolute(workspace) ||
      !Array.isArray(writable) || !writable.every(safeParts)) {
    throw new Error('请指定绝对路径 workspace 和相对目录数组 writable。')
  }
  const root = realpathSync(workspace)
  if (!statSync(root).isDirectory()) throw new Error('workspace 必须是本地目录。')
  const allowed = writable.map(dir => {
    const path = resolve(root, dir)
    if (!within(root, path) || !statSync(path).isDirectory() ||
        relative(path, realpathSync(path)) !== '') {
      throw new Error('writable 必须指向工作区内已存在的真实目录。')
    }
    return path
  })

  ctx.tools.guard(exec => {
    const session = exec.agent?.session
    const cwd = session?.header?.cwd
    if (!cwd || !isAbsolute(cwd) || readTools.has(exec.name)) return
    if (!within(workspace, cwd) && !within(root, cwd)) return
    try {
      const initial = realpathSync(cwd)
      if (!within(root, initial)) return deny + '初始目录指向工作区外。'
      if (exec.name !== 'write' && exec.name !== 'edit') {
        return deny + '严格模式只开放读文件、搜索、write 和 edit。'
      }
      const file = exec.arguments?.file_path
      if (!safeParts(file) || exec.arguments.sandbox_permissions !== undefined) {
        return deny + '请使用工作区内的普通相对路径，不申请权限升级。'
      }
      if (relative(initial, realpathSync(ctx.workingDirectory.get(session))) !== '') {
        return deny + '当前目录已变更，请恢复会话初始目录。'
      }
      const target = resolve(initial, file)
      if (!allowed.some(dir => within(dir, target) && relative(dir, target) !== '')) {
        return deny + '目标不在可写目录内。'
      }
      let path = root
      for (const component of relative(root, target).split(sep)) {
        path = join(path, component)
        const info = lstatSync(path, { throwIfNoEntry: false })
        if (!info) break
        if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink > 1))) {
          return deny + '拒绝链接及特殊文件。'
        }
      }
    } catch {
      return deny + '无法确认本地写入路径。'
    }
  })
}
