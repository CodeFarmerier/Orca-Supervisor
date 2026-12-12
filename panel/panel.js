'use strict'

const $ = id => document.getElementById(id)
const plugin = window.orca?.plugin
const phases = {
  queued: ['待执行', 'quiet'], starting: ['启动中', 'active'], working: ['执行中', 'active'],
  reviewing: ['主控审查', 'review'], correcting: ['纠偏中', 'review'], pausing: ['暂停中', 'warn'],
  paused: ['已暂停', 'warn'], stopping: ['等待退出', 'warn'], takeover: ['主控接管', 'review'],
  blocked: ['受阻', 'alert'], done: ['已验收', 'ok'], cancelled: ['已终止', 'quiet']
}
const checks = {
  pass: ['通过', 'ok'], fail: ['失败', 'alert'], warn: ['注意', 'warn'], info: ['记录', 'quiet']
}
const actionNames = {
  pause: '暂停', resume: '恢复', takeover: '主控接管', cancel: '终止',
  reassign: '重新分配', review: '请求审查', retry: '重试', attach: '关联已有派工', forget: '手动结束跟踪'
}
const confirmations = {
  pause: '暂停会停止当前受管执行者，保留工作区和纠偏记录。',
  takeover: '请求原主控接手此功能。相关写入者的退出状态确认后才能继续。',
  cancel: '确认终止此功能的后续工作？已产生的改动会保留。',
  forget: '仅当你已在 Orca 确认没有遗留派工、写入者和在途请求时使用。此操作结束跟踪并释放排队限制，不会替你关闭任何 Agent。确认已经核实？',
  reassign: '将此功能交给其他执行者，保留原有纠偏次数。',
  attach: '上次派工缺少回执，请在 Orca 核对已有派工的工作区和功能后再关联。'
}
const actionsByPhase = {
  queued: ['pause', 'reassign', 'takeover', 'cancel'],
  starting: ['pause', 'reassign', 'takeover', 'cancel'],
  working: ['pause', 'review', 'reassign', 'takeover', 'cancel'],
  correcting: ['pause', 'reassign', 'takeover', 'cancel'],
  reviewing: ['cancel'], takeover: ['cancel'],
  paused: ['resume', 'reassign', 'takeover', 'cancel'],
  blocked: ['retry', 'takeover', 'cancel', 'forget']
}
const finished = job => ['done', 'cancelled'].includes(job.phase)
const needsAttention = job => ['blocked', 'paused'].includes(job.phase)
const isRunning = job => ['starting', 'working', 'reviewing', 'correcting', 'takeover'].includes(job.phase)
const drafts = new Map()
let snapshot, selectedId, pendingAction
let view = 'history'
let dirty = false
let mutating = false
let reading = false
let refreshPending = false
let revision = 0
let diffRequest = 0
let diffKey

function node(tag, className, text) {
  const element = document.createElement(tag)
  if (className) element.className = className
  if (text != null) element.textContent = text
  return element
}

function message(element, text) {
  element.textContent = text || ''
  element.hidden = !text
}

function activeJob() {
  return snapshot?.jobs.find(job => job.id === selectedId)
}

function phase(job) {
  const [label, tone] = phases[job.phase] || [job.phase, 'quiet']
  return node('span', 'badge ' + tone, label)
}

function configInput() {
  return {
    lead: $('lead').value, worker: $('worker').value.trim(), model: $('model').value.trim(),
    enabled: $('enabled').checked, isolated: $('placement').value === 'isolated'
  }
}

function agentLabel(agent) {
  return [agent.agent, agent.title, agent.state, agent.id.slice(-8)].filter(Boolean).join(' · ')
}

function renderSettings() {
  const { config, agents } = snapshot
  const current = agents.find(agent => agent.id === config.lead)
  $('binding').textContent = config.enabled
    ? (current ? current.agent + ' → ' + config.worker : '主控未连接')
    : '未启用'
  const selected = dirty ? $('lead').value : config.lead
  const options = [new Option('请选择已打开的 Chat', '')]
  for (const agent of agents) options.push(new Option(agentLabel(agent), agent.id))
  if (selected && !agents.some(agent => agent.id === selected)) {
    options.push(new Option('当前会话不可用 · ' + selected.slice(-8), selected))
  }
  const lead = $('lead')
  if (lead.options.length !== options.length || options.some((o, i) =>
    lead.options[i].value !== o.value || lead.options[i].text !== o.text)) lead.replaceChildren(...options)
  lead.value = selected || ''
  const candidate = agents.find(agent => agent.id === selected)
  $('agentHint').textContent = candidate
    ? '会话 ID　' + candidate.id
    : '请在当前工作区打开主控 Chat，再刷新列表并选择。'
  if (!dirty) {
    $('enabled').checked = config.enabled
    $('worker').value = config.worker
    $('model').value = config.model || ''
    $('placement').value = config.isolated ? 'isolated' : 'current'
  }
  enableControls()
}

function enableControls() {
  $('refresh').disabled = mutating || !plugin
  if (!snapshot?.workspace) return
  const { enabled, lead } = snapshot.config
  const binding = snapshot.agents.some(agent => agent.id === lead)
  const valid = snapshot.agents.some(agent => agent.id === $('lead').value)
  $('configFields').disabled = mutating
  $('discard').hidden = !dirty
  $('save').disabled = snapshot.busy || ($('enabled').checked && (!valid || !$('worker').value.trim()))
  const hint = snapshot.busy ? '主控正在拆分需求…'
    : dirty ? '请先保存配置或放弃修改'
      : !enabled ? '在项目配置中启用监督'
        : !binding ? '请先绑定主控会话' : ''
  $('submitHint').textContent = hint || (snapshot.config.isolated ? '主控自主并发' : '当前工作区串行')
  const pendingPlan = Boolean(snapshot.plan?.pending)
  $('goal').readOnly = snapshot.busy || pendingPlan
  $('submit').textContent = pendingPlan && !snapshot.busy ? '恢复规划' : '智能委派'
  $('planRecovery').hidden = !pendingPlan || snapshot.busy
  $('dismissPlan').disabled = mutating
  $('submit').disabled = mutating || !!hint || !$('goal').value.trim()
  $('confirm').disabled = mutating
  $('dismiss').disabled = mutating
  for (const btn of $('actions').children) btn.disabled = mutating
}

function renderQueue() {
  const { jobs } = snapshot
  const filter = $('filter').value
  const matches = jobs.filter(job => {
    if (filter === 'history') return finished(job)
    if (filter === 'open') return !finished(job)
    if (filter === 'attention') return needsAttention(job)
    return true
  }).sort((a, b) => Number(finished(a)) - Number(finished(b)))
  $('queueLabel').textContent = '功能队列 · ' + matches.length
  message($('empty'), !matches.length && (jobs.length ? '没有符合条件的功能。' : '提交需求后，在这里跟踪每项功能。'))
  if (!matches.some(job => job.id === selectedId)) selectedId = matches[0]?.id
  const queue = $('queue')
  const position = queue.scrollTop
  const focused = queue.contains(document.activeElement) && document.activeElement.dataset.id
  const buttons = matches.map(job => {
    const button = node('button', 'task')
    button.type = 'button'
    button.dataset.id = job.id
    button.setAttribute('aria-pressed', String(job.id === selectedId))
    const line = node('div', 'between')
    line.append(node('strong', 'grow', job.title), phase(job))
    button.append(line, node('small', null, (job.owner || '待分配') + '　·　纠偏 ' + job.round + ' / 3'))
    return button
  })
  queue.replaceChildren(...buttons)
  queue.scrollTop = position
  if (focused) buttons.find(btn => btn.dataset.id === focused)?.focus({ preventScroll: true })
  renderJob()
}

function renderJob() {
  const job = activeJob()
  $('detail').hidden = !job
  if (!job || pendingAction?.id !== job.id || pendingAction?.phase !== job.phase ||
      (pendingAction?.action === 'attach' && !job.needsDispatch)) dismissAction()
  if (!job) return
  if (job.lazy) {
    $('detail').hidden=true
    plugin.request('detail',{id:job.id,workspaceId:snapshot.workspace.id}).then(full=>{
      if (activeJob()!==job) return
      Object.assign(job,full,{lazy:false})
      renderJob()
    }).catch(error=>message($('fault'),error.message))
    return
  }
  $('jobName').textContent = job.title
  $('phase').replaceChildren(phase(job))
  $('owner').textContent = job.owner || '待分配'
  $('meter').replaceChildren(...[1, 2, 3].map(n => node('i', n <= job.round ? 'filled' : '')),
    node('span', null, '纠偏 ' + job.round + ' / 3'))
  $('reason').className = 'message ' + (phases[job.phase]?.[1] || 'quiet')
  message($('reason'), job.phase === 'done'
    ? [job.reason, '已验收。改动保留在工作区，未自动合并。'].filter(Boolean).join('\n')
    : job.reason)
  const actions = [...(actionsByPhase[job.phase] || [])]
  if (job.phase === 'blocked' && job.canReassign) actions.splice(1,0,'reassign')
  if (job.phase === 'blocked' && job.needsDispatch === true) actions.splice(0,actions.length,'attach','forget')
  $('actions').hidden = !actions.length
  $('actions').replaceChildren(...actions.map(action => {
    const btn = node('button', ['cancel','forget'].includes(action) ? 'danger' : '', actionNames[action])
    btn.type = 'button'
    btn.dataset.action = action
    btn.disabled = mutating
    return btn
  }))
  renderEvidence()
}

function renderEvidence() {
  const job = activeJob()
  if (!job) return
  const box = $('evidence')
  for (const btn of $('tabs').children) btn.setAttribute('aria-pressed', String(btn.dataset.view === view))
  if (view === 'diff') {
    const key = [job.id, job.updatedAt].join(':')
    if (key !== diffKey) {
      if (box.dataset.job !== job.id) box.replaceChildren()
      box.dataset.job = job.id
      diffKey = key
      showDiff(job.id)
    }
    return
  }
  diffKey = null
  diffRequest++
  box.replaceChildren()
  const e = job.evidence
  if (view === 'history') {
    const list = node('ol', 'timeline')
    for (const event of [...job.events].reverse()) {
      const item = node('li')
      const stamp = node('time', null, new Date(event.at).toLocaleString('zh-CN', { hour12: false }))
      stamp.dateTime = event.at
      item.append(stamp, node('span', null, event.text))
      list.append(item)
    }
    box.append(list.children.length ? list : node('small', null, '还没有监督记录。'))
  } else if (view === 'checks') {
    if (!e) {
      box.append(node('small', null, '尚未收到工作区检查结果。'))
      return
    }
    if (e.outside.length) box.append(node('p', 'message alert', '范围外变更\n' + e.outside.join('\n')))
    if (e.preexisting.length) box.append(node('p', 'message warn', '已有改动\n' + e.preexisting.join('\n')))
    for (const check of e.checks) {
      const [label, tone] = checks[check.status] || ['未知', 'quiet']
      const line = node('div', 'row')
      line.append(node('span', 'badge ' + tone, label), node('strong', 'grow', check.name))
      box.append(line)
      if (check.detail) box.append(node('small', 'text', check.detail))
    }
    box.append(node('h3', null, '变更文件 · ' + e.files.length), node('code', 'text break', e.files.join('\n') || '暂无文件变更'))
  } else {
    const info = node('dl')
    for (const [term, value] of [
      ['功能 ID', job.id], ['工作区', job.workspace], ['修改范围', job.scope.join('\n') || '未指定'],
      ['规则文件', e?.rules.join('\n') || '未提供'], ['Token 用量', job.usage || '未提供'],
      ['最近更新', new Date(job.updatedAt).toLocaleString('zh-CN', { hour12: false })]
    ]) info.append(node('dt', null, term), node('dd', 'text break', value || '待分配'))
    box.append(node('h3', null, '目标与验收条件'), node('p', 'text', job.goal), info)
  }
}

async function showDiff(id) {
  const request = ++diffRequest
  const box = $('evidence')
  const reload = node('button', null, '刷新差异')
  reload.onclick = () => showDiff(id)
  const previousTop = box.querySelector('pre')?.scrollTop || 0
  if (!box.querySelector('pre')) box.replaceChildren(node('small', null, '正在读取工作区差异…'))
  try {
    const { diff } = await plugin.request('diff', { id, workspaceId:snapshot.workspace.id }, { timeoutMs:120000 })
    if (request !== diffRequest || selectedId !== id) return
    const pre = node('pre')
    for (const line of diff.split('\n')) {
      const cls = line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : ''
      pre.append(node('span', cls, line))
    }
    box.replaceChildren(reload, diff ? pre : node('small', null, '当前没有可显示的差异。'))
    pre.scrollTop = previousTop
  } catch (error) {
    if (request === diffRequest && selectedId === id) box.replaceChildren(reload, node('p', 'message alert', error.message))
  }
}

function render(next) {
  const oldId = snapshot?.workspace?.id
  const newId = next.workspace?.id
  const switched = oldId !== newId
  if (switched) {
    if (oldId) drafts.set(oldId, { goal: $('goal').value, planId:snapshot.plan?.id, config: dirty ? configInput() : null })
    selectedId = null
    view = 'history'
    diffKey = null
    diffRequest++
    dismissAction()
    $('filter').value = 'all'
    const saved=drafts.get(newId)
    const submitted=saved?.planId && saved.planId===next.completedPlan
    $('goal').value = submitted ? '' : (saved?.goal ?? next.plan?.goal ?? '')
    dirty = false
    $('settings').open = !next.config?.enabled || !next.agents.some(a => a.id === next.config.lead)
  }
  if (!switched && snapshot?.plan && next.completedPlan===snapshot.plan.id) {
    if ($('goal').value.trim()===snapshot.plan.goal) $('goal').value=''
    const existing=new Set(snapshot.jobs.map(job=>job.id))
    selectedId=next.jobs.find(job=>!existing.has(job.id))?.id
    $('filter').value='all'
    view='history'
  }
  if (next.plan && (next.busy || next.plan.pending)) $('goal').value=next.plan.goal
  snapshot = next
  $('project').textContent = next.workspace?.name || '未选择工作区'
  $('project').title = next.workspace?.path || ''
  message($('fault'), next.error || (!newId && '在 Orca 打开本地工作区后刷新。'))
  $('content').hidden = !newId
  if (!newId) return
  renderSettings()
  const unsaved = switched && drafts.get(newId)?.config
  if (unsaved) {
    $('enabled').checked = unsaved.enabled
    if (unsaved.lead && !next.agents.some(a => a.id === unsaved.lead)) {
      $('lead').add(new Option('当前会话不可用', unsaved.lead))
    }
    $('lead').value = unsaved.lead
    $('worker').value = unsaved.worker
    $('model').value = unsaved.model
    $('placement').value = unsaved.isolated ? 'isolated' : 'current'
    dirty = true
    $('settings').open = true
    renderSettings()
  }
  $('running').textContent = next.jobs.filter(isRunning).length
  $('attention').textContent = next.jobs.filter(needsAttention).length
  $('accepted').textContent = next.jobs.filter(j => j.phase === 'done').length + ' / ' + next.jobs.length
  renderQueue()
}

// Coalesce notifications and discard a read that started before a user command.
async function sync() {
  if (reading || mutating) {
    refreshPending = true
    return
  }
  const captured = revision
  reading = true
  refreshPending = false
  try {
    const next = await plugin.request('state', {}, { timeoutMs:120000 })
    if (captured === revision) render(next)
  } catch (error) {
    if (captured === revision) message($('fault'), error.message)
  } finally {
    reading = false
    if (refreshPending && !mutating) sync()
  }
}

async function command(method, payload, onAccepted) {
  if (mutating) return
  mutating = true
  revision++
  enableControls()
  message($('notice'), method === 'refresh' ? '正在刷新会话…' : '正在提交请求…')
  try {
    const next = await plugin.request(method, payload, { timeoutMs: 120000 })
    onAccepted?.(next)
    render(next)
    message($('notice'), '')
  } catch (error) {
    const extra = error.code === 'timeout' ? ' 请求可能已受理，请先刷新核对。' : ''
    message($('notice'), '')
    message($('fault'), error.message + extra)
  } finally {
    mutating = false
    enableControls()
    if (refreshPending && !reading) sync()
  }
}

function dismissAction() {
  pendingAction = null
  $('confirmForm').hidden = true
}

function issueAction(action, extra = {}) {
  const job = activeJob()
  if (!job) return
  return command('action', { workspaceId:snapshot.workspace.id, id: job.id, action, ...extra }, () => {
    dismissAction()
    view = 'history'
  })
}

$('refresh').onclick = $('reload').onclick = () => command('refresh', {})
$('configForm').oninput = event => {
  dirty = true
  if (event.target.id === 'lead') renderSettings()
  else enableControls()
}
$('discard').onclick = () => {
  dirty = false
  renderSettings()
}
$('configForm').onsubmit = event => {
  event.preventDefault()
  if ($('save').disabled) return
  command('configure', { ...configInput(), workspaceId: snapshot.workspace.id }, next => {
    dirty = false
    $('settings').open = !next.config.enabled
  })
}
$('goal').oninput = enableControls
$('dismissPlan').onclick = () => {
  if (snapshot.plan && !snapshot.busy) command('dismissPlan',{workspaceId:snapshot.workspace.id,id:snapshot.plan.id})
}
$('submitForm').onsubmit = event => {
  event.preventDefault()
  if ($('submit').disabled) return
  command('submit', { workspaceId: snapshot.workspace.id, goal: $('goal').value.trim() })
}
$('filter').onchange = renderQueue
$('queue').onclick = event => {
  const button = event.target.closest('button')
  if (!button || selectedId === button.dataset.id) return
  selectedId = button.dataset.id
  view = 'history'
  renderQueue()
}
$('tabs').onclick = event => {
  const target = event.target.closest('button')
  if (!target) return
  view = target.dataset.view
  renderEvidence()
}
$('actions').onclick = event => {
  const job = activeJob()
  const action = event.target.closest('button')?.dataset.action
  if (!action || !job || mutating) return
  dismissAction()
  if (!confirmations[action]) {
    issueAction(action)
    return
  }
  pendingAction = { id: job.id, phase: job.phase, action }
  const wait = action === 'cancel' && ['reviewing', 'takeover'].includes(job.phase)
  $('actionHint').textContent = confirmations[action] + (wait ? ' 将等待主控当前回合结束，再标记为已终止。' : '')
  $('newWorkerLabel').hidden = action !== 'reassign'
  $('dispatchLabel').hidden = action !== 'attach'
  $('newWorker').required = action === 'reassign'
  $('dispatchId').required = action === 'attach'
  $('newWorker').value = snapshot.config.worker
  $('dispatchId').value = ''
  $('confirm').textContent = '确认' + actionNames[action]
  $('confirm').className = ['cancel','forget'].includes(action) ? 'danger' : 'primary'
  $('confirmForm').hidden = false
  if (action === 'reassign') $('newWorker').focus()
  if (action === 'attach') $('dispatchId').focus()
}
$('dismiss').onclick = dismissAction
$('confirmForm').onsubmit = event => {
  event.preventDefault()
  if (!pendingAction || selectedId !== pendingAction.id) return
  const { action } = pendingAction
  if (action === 'reassign') issueAction(action, { worker: $('newWorker').value.trim() })
  else if (action === 'forget') issueAction(action, { confirm: selectedId })
  else if (action === 'attach') issueAction(action, { dispatchId: $('dispatchId').value.trim() })
  else issueAction(action)
}

if (plugin) {
  plugin.on('changed', sync)
  window.orca.on('theme', ({ colorScheme }) => { document.documentElement.style.colorScheme = colorScheme })
  sync()
} else {
  $('project').textContent = '未连接 Orca'
  $('refresh').disabled = true
  message($('fault'), '请从 Orca 桌面应用中打开 Supervisor 面板。')
}
