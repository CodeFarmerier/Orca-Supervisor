// UI text in Muyu's language. The panel reads Muyu's locale (`env.locale`) and passes it to the
// worker, which has no locale API of its own. Review mail to the coordinator stays in English.
export type Lang = 'en' | 'zh'
export type Args = Record<string, string | number>

export const langOf = (locale?: string | null): Lang => (/^zh/i.test(locale ?? '') ? 'zh' : 'en')

/** Best guess before the panel has told the worker Muyu's language. */
export function systemLocale(): string {
  return process.env.LC_ALL || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale || 'en'
}

/** `a, b, c, d, e (+3)`: the same in every language. */
export const list = (names: string[], max = 5) =>
  names.slice(0, max).join(', ') + (names.length > max ? ` (+${names.length - max})` : '')

const en = {
  // checks: names
  'check.head': 'HEAD',
  'check.scope': 'scope',
  'check.preexisting': 'pre-existing changes',
  'check.dependencies': 'dependencies',
  'check.sensitive': 'sensitive files',
  'check.conflicts': 'merge conflicts',
  'check.submodules': 'submodules',
  'check.whitespace': 'whitespace',
  'check.report': 'worker report',
  // checks: details
  'head.pass': '{head}',
  'head.fail': 'moved from {from} to {to}: something was committed or checked out',
  'scope.pass': '{count} changed, all in scope',
  'scope.fail': 'outside scope: {files}',
  'preexisting.warn': '{files} already had uncommitted changes before dispatch; the diff is against HEAD',
  'dependencies.warn': '{files}',
  'sensitive.warn': '{count} file(s) hidden; review locally',
  'conflicts.fail': '{files}',
  'submodules.fail': 'dirty submodules cannot be checked file by file: {files}',
  'whitespace.pass': 'git diff --check is clean',
  'whitespace.fail': 'git diff --check found whitespace errors or conflict markers',
  'report.match': 'reported files match Git ({count})',
  'report.unreported': 'changed but not reported: {unreported}',
  'report.untouched': 'reported but unchanged this dispatch: {untouched}',
  'report.both': 'changed but not reported: {unreported}; reported but unchanged this dispatch: {untouched}',
  'report.none': 'no filesModified in the worker report',
  // history
  'kind.progress': 'progress',
  'kind.delivery': 'delivery',
  'kind.takeover': 'takeover',
  'log.supervising': 'supervising "{title}" in {root} (scope: {scope})',
  'log.followUp': 'follow-up dispatch {dispatch} started',
  'log.sent': 'sent {kind} review #{seq} ({files} files, {failing} failing checks)',
  'log.sentNotice': 'sent {kind} notice #{seq}',
  'log.replied': 'coordinator replied to #{seq}: {body}',
  'log.accepted': 'accepted by the coordinator',
  'log.round': 'correction round {round}/{max}: {detail}',
  'log.roundLimit': 'round limit reached',
  'log.tookOver': 'coordinator took over',
  'log.takeoverDone': 'coordinator finished the takeover',
  'log.blocked': 'blocked: {detail}',
  'log.noKeyword': 'reply had no verdict keyword (OK, PASS, FIX, TAKEOVER, DONE, BLOCKED); still waiting',
  'log.reviewRequested': 'review requested from the panel',
  'log.forgotten': 'tracking ended by the user',
  // panel
  'panel.title': 'Supervisor',
  'panel.toggle': 'Supervise',
  'panel.summary': 'Review at most every {interval}s · takeover after {rounds} rounds · agents: {agents}',
  'panel.agentsAll': 'all',
  'panel.loading': 'Loading…',
  'panel.unavailable': 'Supervisor unavailable',
  'panel.paused.title': 'Paused',
  'panel.paused.body': 'New workers are not picked up and no reviews are sent. Verdict replies are still read.',
  'panel.empty.title': 'No features under supervision',
  'panel.empty.body': 'Start a worker with muyu orchestration worker-start; it is picked up within seconds. Add a line `Scope: a.js, src/b` to its task to enable the scope check.',
  'phase.working': 'Working',
  'phase.review': 'Delivery review',
  'phase.takeover': 'Takeover',
  'phase.passed': 'Passed',
  'phase.closed': 'Closed',
  'badge.rounds': 'Rounds {n}/{max}',
  'badge.dispatches': '{n} dispatches',
  'badge.scope': 'Scope: {scope}',
  'panel.waiting': "Waiting for the coordinator's verdict on {kind} review #{seq}, sent ",
  'panel.lastReview': 'Last review ',
  'panel.since': 'Supervising since ',
  'panel.changedFiles': 'Changed files ({n})',
  'panel.noInspection': 'No changes inspected yet.',
  'panel.history': 'History',
  'btn.reviewNow': 'Review now',
  'btn.reviewNow.tip': 'Send a progress review now',
  'btn.stop': 'Stop tracking',
  'btn.stop.tip': 'Stop tracking this feature; the worker keeps running',
  'panel.finished': 'Finished ({n})',
  'panel.finishedItem': '{phase} · {rounds} round(s) · {agent} · {root}',
  'panel.mailbox': 'Mailbox terminal: {handle} (keep the "Muyu Supervisor" tab open)',
  // status bar, commands, notifications
  'sb.off': 'Supervisor off',
  'sb.idle': 'Supervisor',
  'sb.supervising': 'Supervising {n}',
  'sum.paused': 'Muyu Supervisor is paused.',
  'sum.none': 'Muyu Supervisor: no features under supervision.',
  'sum.line': '{title} · {phase} · rounds {rounds}/{max}{waiting}',
  'sum.waiting': ' · waiting on review #{seq}',
  'cmd.resumed': 'Muyu Supervisor resumed.',
  'cmd.paused': 'Muyu Supervisor paused.',
  'notif.blocked': 'Muyu Supervisor: blocked',
  'notif.blockedBody': '{title}: {detail}'
}

export type Key = keyof typeof en

const zh: Partial<Record<Key, string>> = {
  'check.head': 'HEAD',
  'check.scope': '修改范围',
  'check.preexisting': '原有改动重叠',
  'check.dependencies': '依赖或锁文件',
  'check.sensitive': '敏感文件',
  'check.conflicts': '合并冲突',
  'check.submodules': '子模块',
  'check.whitespace': 'Git 空白检查',
  'check.report': 'Worker 自报',
  'head.pass': '{head}',
  'head.fail': '已从 {from} 变为 {to}：有提交或切换分支',
  'scope.pass': '变更 {count} 项，均在范围内',
  'scope.fail': '超出范围：{files}',
  'preexisting.warn': '{files} 在派工前已有未提交改动；差异相对 HEAD',
  'dependencies.warn': '{files}',
  'sensitive.warn': '已隐藏 {count} 个文件的内容，请在本地复核',
  'conflicts.fail': '{files}',
  'submodules.fail': '无法逐文件核对脏子模块：{files}',
  'whitespace.pass': 'git diff --check 无问题',
  'whitespace.fail': 'git diff --check 发现空白错误或冲突标记',
  'report.match': '自报文件与 Git 一致（{count} 项）',
  'report.unreported': '有改动但未上报：{unreported}',
  'report.untouched': '上报了但本次未改动：{untouched}',
  'report.both': '有改动但未上报：{unreported}；上报了但本次未改动：{untouched}',
  'report.none': 'Worker 回报中没有 filesModified',
  'kind.progress': '进度',
  'kind.delivery': '交付',
  'kind.takeover': '接管',
  'log.supervising': '开始监督「{title}」，目录 {root}（范围：{scope}）',
  'log.followUp': '续派 {dispatch} 已开始',
  'log.sent': '已发送{kind}审查 #{seq}（{files} 个文件，{failing} 项检查未通过）',
  'log.sentNotice': '已发送{kind}通知 #{seq}',
  'log.replied': '主控回复 #{seq}：{body}',
  'log.accepted': '主控已验收通过',
  'log.round': '第 {round}/{max} 轮纠偏：{detail}',
  'log.roundLimit': '已达纠偏轮次上限',
  'log.tookOver': '主控已接管',
  'log.takeoverDone': '主控已完成接管',
  'log.blocked': '受阻：{detail}',
  'log.noKeyword': '回复中没有结论关键词（OK/继续、PASS/通过、FIX/修复、TAKEOVER/接管、DONE/完成、BLOCKED/受阻），继续等待',
  'log.reviewRequested': '已从面板请求审查',
  'log.forgotten': '用户已结束跟踪',
  'panel.title': '功能监督',
  'panel.toggle': '监督',
  'panel.summary': '审查间隔至少 {interval} 秒 · {rounds} 轮后接管 · Agent：{agents}',
  'panel.agentsAll': '全部',
  'panel.loading': '加载中…',
  'panel.unavailable': '监督插件不可用',
  'panel.paused.title': '已暂停',
  'panel.paused.body': '不会接手新的 Worker，也不发送审查。仍会读取主控的结论回复。',
  'panel.empty.title': '暂无受监督的功能',
  'panel.empty.body': '用 muyu orchestration worker-start 启动 Worker，几秒内会被接手。在任务说明里加一行 `Scope: a.js, src/b` 即可启用范围检查。',
  'phase.working': '执行中',
  'phase.review': '交付验收',
  'phase.takeover': '主控接管',
  'phase.passed': '已通过',
  'phase.closed': '已结束',
  'badge.rounds': '纠偏 {n}/{max}',
  'badge.dispatches': '{n} 次派工',
  'badge.scope': '范围：{scope}',
  'panel.waiting': '等待主控对{kind}审查 #{seq} 给出结论，发送于 ',
  'panel.lastReview': '上次审查 ',
  'panel.since': '开始监督于 ',
  'panel.changedFiles': '改动文件（{n}）',
  'panel.noInspection': '尚未检查到改动。',
  'panel.history': '记录',
  'btn.reviewNow': '立即审查',
  'btn.reviewNow.tip': '现在就发送一次进度审查',
  'btn.stop': '结束跟踪',
  'btn.stop.tip': '不再跟踪该功能；Worker 会继续运行',
  'panel.finished': '已完成（{n}）',
  'panel.finishedItem': '{phase} · {rounds} 轮纠偏 · {agent} · {root}',
  'panel.mailbox': '回执终端：{handle}（请保持「Muyu Supervisor」标签页打开）',
  'sb.off': '监督已关闭',
  'sb.idle': '功能监督',
  'sb.supervising': '监督中 {n}',
  'sum.paused': '功能监督已暂停。',
  'sum.none': '功能监督：暂无受监督的功能。',
  'sum.line': '{title} · {phase} · 纠偏 {rounds}/{max}{waiting}',
  'sum.waiting': ' · 等待审查 #{seq} 的结论',
  'cmd.resumed': '功能监督已恢复。',
  'cmd.paused': '功能监督已暂停。',
  'notif.blocked': '功能监督：受阻',
  'notif.blockedBody': '{title}：{detail}'
}

export function t(lang: Lang, key: string, args: Args = {}): string {
  const template = (lang === 'zh' ? zh[key as Key] : undefined) ?? en[key as Key] ?? key
  // An argument written `@some.key` is itself translated (e.g. the review kind).
  const value = (v: string | number) => (typeof v === 'string' && v.startsWith('@') ? t(lang, v.slice(1)) : String(v))
  return template.replace(/\{(\w+)\}/g, (_, name) => (name in args ? value(args[name]) : `{${name}}`))
}

/** Chinese verdict words map to the English keywords. */
export const verdictAliases: Record<string, string> = {
  继续: 'OK', 没问题: 'OK', 正常: 'OK',
  通过: 'PASS', 验收通过: 'PASS',
  修复: 'FIX', 返工: 'FIX',
  接管: 'TAKEOVER',
  完成: 'DONE',
  受阻: 'BLOCKED', 阻塞: 'BLOCKED'
}
