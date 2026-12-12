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
const modelCatalog = new Map()
const workerPicker = picker('worker', 'model')
const leadPicker = picker('leadAgent', 'leadModel')
const reassignPicker = picker('newWorker', 'newModel')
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
    lead: $('lead').value, worker: $('worker').value, model: $('model').value,
    enabled: $('enabled').checked, isolated: $('placement').value === 'isolated'
  }
}

function agentLabel(agent) {
  return [agent.agent, agent.title, agent.state, agent.id.slice(-8)].filter(Boolean).join(' · ')
}

function picker(agentId, modelId) {
  const fields = { agent: $(agentId), model: $(modelId), hint: $(modelId + 'Hint') }
  fields.agent.onchange = fields.model.onchange = event => {
    if (event.target === fields.agent) fields.model.value = ''
    if (fields === workerPicker) dirty = true
    renderSettings()
  }
  return fields
}

// Keep open menus intact when Orca only updates the task queue.
function setOptions(select, choices, value) {
  if (select.options.length !== choices.length || choices.some(([id, label], i) =>
    select.options[i].value !== id || select.options[i].textContent !== label)) {
    select.replaceChildren(...choices.map(([id, label]) => new Option(label, id)))
  }
  if (select.value !== value) select.value = value
  select.title = select.selectedOptions[0]?.text || ''
}

async function loadModels(key, request, entry) {
  let result
  try {
    result = await plugin.request('models', request, { timeoutMs: 120000 })
  } catch (error) {
    result = { models: [], warning: '读取模型失败。' + error.message + ' 可刷新列表或沿用 Orca 默认。' }
  }
  // Refresh and workspace changes invalidate even in-flight requests.
  if (modelCatalog.get(key) !== entry) return
  modelCatalog.set(key, result)
  renderSettings()
}

function defaultAgent() {
  return snapshot.installed.find(item => item.default)?.id || ''
}

function renderPicker(fields, visible, agent = fields.agent.value, model = fields.model.value) {
  const installed = fields === leadPicker
    ? snapshot.installed.filter(item => !item.chatUnavailable)
    : snapshot.installed
  const refusal = fields === leadPicker && snapshot.installed.find(item => item.id === agent)?.chatUnavailable
  const available = installed.some(item => item.id === agent)
  const choices = [['', installed.length ? '请选择 Agent' : '暂无可用 Agent']]
  for (const item of installed) {
    const label = item.name && item.name !== item.id ? item.name + ' · ' + item.id : item.id
    choices.push([item.id, label + (item.default ? '（默认）' : '')])
  }
  if (agent && !available) choices.push([agent, agent + '（不可用）'])
  setOptions(fields.agent, choices, agent)
  fields.agent.disabled = !installed.length

  const request = { workspaceId: snapshot.workspace.id, agent }
  if (fields === reassignPicker) request.jobId = pendingAction.id
  const key = JSON.stringify(request)
  let catalog = available && modelCatalog.get(key)
  if (available && visible && !catalog) {
    catalog = { loading: true, models: [] }
    modelCatalog.set(key, catalog)
    loadModels(key, request, catalog)
  }
  const models = catalog?.models || []
  const found = models.some(item => item.id === model)
  const options = [['', '沿用 Orca 默认']]
  for (const item of models) {
    const label = item.label && item.label !== item.id ? item.label + ' · ' + item.id : item.id
    options.push([item.id, label + (item.isDefault ? '（当前默认）' : '')])
  }
  if (model && !found) {
    options.push([model, model + (catalog && !catalog.loading ? '（未列出）' : '（待核对）')])
  }
  setOptions(fields.model, options, model)
  fields.model.disabled = !available
  fields.valid = available && (!model || found)
  fields.loading = Boolean(catalog?.loading)
  const hints = []
  if (refusal) hints.push('Orca 无法为该 Agent 创建原生 Chat，请改选主控或刷新列表。' + refusal)
  else if (agent && !available) hints.push('所选 Agent 不可用，请刷新列表或改选。')
  else if (catalog?.loading) hints.push('正在读取 Orca 模型…')
  else if (catalog) {
    if (catalog.warning) hints.push(catalog.warning)
    if (model && !found) hints.push('原模型未列出，请刷新列表或改选。')
    else if (!models.length && !catalog.warning) hints.push('暂无模型列表，可沿用 Orca 默认或刷新列表。')
  }
  fields.hint.classList.toggle('warning', !!hints.length && !catalog?.loading)
  message(fields.hint, hints.join(' '))
}

function renderSettings(input) {
  if (!snapshot?.workspace) return
  const { config, agents } = snapshot
  input ??= dirty ? configInput() : config
  const current = agents.find(agent => agent.id === config.lead)
  $('binding').textContent = config.enabled
    ? (current ? current.agent + ' → ' + config.worker : '主控未连接')
    : '未启用'
  const candidate = agents.find(agent => agent.id === input.lead)
  const options = [['', '请选择已打开的 Chat']]
  for (const agent of agents) options.push([agent.id, agentLabel(agent)])
  if (input.lead && !candidate) options.push([input.lead, '当前会话不可用 · ' + input.lead.slice(-8)])
  setOptions($('lead'), options, input.lead || '')
  $('agentHint').textContent = candidate
    ? (input.lead !== config.lead ? '保存配置后绑定。' : '') + '沿用 Chat 中选择的模型。会话 ID　' + candidate.id
    : '选择当前工作区已打开的 Chat，或在下方新建主控。'
  $('enabled').checked = input.enabled
  $('placement').value = input.isolated ? 'isolated' : 'current'
  const open = $('settings').open
  // Preload a saved explicit selection outside command(). Other jobs can
  // still be paused or stopped while the host queries the provider.
  const verifySaved = !dirty && config.enabled && Boolean(config.model)
  renderPicker(workerPicker, open || verifySaved, input.worker || (dirty ? '' : defaultAgent()), input.model || '')
  const workerChanged = input.worker !== (config.worker || defaultAgent()) || input.model !== config.model
  message($('saveHint'), dirty && !input.enabled && workerChanged &&
    '未启用监督，保存时会保留原执行 Agent 和模型。勾选“启用项目监督”后才能保存新的执行选择。')
  renderPicker(leadPicker, open && $('leadCreator').open)
  if (pendingAction?.action === 'reassign') renderPicker(reassignPicker, true)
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
  $('save').disabled = snapshot.busy || ($('enabled').checked && (!valid || !workerPicker.valid))
  const locked = snapshot.busy || snapshot.plan?.pending || snapshot.jobs.some(job => !finished(job))
  $('openLead').disabled = locked || !leadPicker.valid
  $('openLeadHint').textContent = locked
    ? '请先结束当前规划和未完成的功能。'
    : '只有原生 Chat 能担任主控。Orca 会在创建时确认支持情况，保存配置后绑定。'
  const hint = snapshot.busy ? '主控正在拆分需求…'
    : dirty ? '请先保存配置或放弃修改'
      : !enabled ? '在项目配置中启用监督'
        : !binding ? '请先绑定主控会话'
          : workerPicker.loading && snapshot.config.model ? '正在核对已选执行模型…'
            : !workerPicker.valid ? '请在项目配置中核对执行 Agent 和模型' : ''
  $('submitHint').textContent = hint || (snapshot.config.isolated ? '主控自主并发' : '当前工作区串行')
  const pendingPlan = Boolean(snapshot.plan?.pending)
  $('goal').readOnly = snapshot.busy || pendingPlan
  $('submit').textContent = pendingPlan && !snapshot.busy ? '恢复规划' : '智能委派'
  $('planRecovery').hidden = !pendingPlan || snapshot.busy
  $('dismissPlan').disabled = mutating
  $('submit').disabled = mutating || !!hint || !$('goal').value.trim()
  $('reassignFields').disabled = mutating
  $('confirm').disabled = mutating || (pendingAction?.action === 'reassign' && !reassignPicker.valid)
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
      ['功能 ID', job.id], ['工作区', job.workspace],
      ['执行 Agent', job.worker], ['执行模型', job.model || '沿用 Orca 默认'],
      ['修改范围', job.scope.join('\n') || '未指定'],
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
  const saved = switched ? drafts.get(newId) : null
  if (switched || next.catalogVersion !== snapshot?.catalogVersion) modelCatalog.clear()
  if (switched) {
    if (oldId) drafts.set(oldId, {
      goal: $('goal').value, planId: snapshot.plan?.id, config: dirty ? configInput() : null,
      leadAgent: $('leadAgent').value, leadModel: $('leadModel').value
    })
    selectedId = null
    view = 'history'
    diffKey = null
    diffRequest++
    dismissAction()
    $('filter').value = 'all'
    const submitted=saved?.planId && saved.planId===next.completedPlan
    $('goal').value = submitted ? '' : (saved?.goal ?? next.plan?.goal ?? '')
    dirty = !!saved?.config
    $('leadCreator').open = false
    $('settings').open = dirty || !next.config?.enabled || !next.agents.some(a => a.id === next.config.lead)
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
  message($('catalogError'), next.catalogError || (!next.installed.length && 'Orca 未列出可用的 Agent，请检查安装后刷新列表。'))
  if (switched) renderPicker(leadPicker, false, saved?.leadAgent ?? defaultAgent(), saved?.leadModel ?? '')
  if (next.openedLead && !switched) {
    dirty = true
    $('settings').open = true
    $('leadCreator').open = false
    renderSettings({ ...configInput(), lead: next.openedLead })
  } else {
    renderSettings(saved?.config)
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
  message($('notice'), method === 'refresh' ? '正在刷新列表…' :
    method === 'openLead' ? '正在创建主控 Chat…' : '正在提交请求…')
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

$('refresh').onclick = $('reload').onclick = $('reloadAssignment').onclick = () => command('refresh', {})
$('settings').ontoggle = $('leadCreator').ontoggle = () => renderSettings()
for (const id of ['enabled', 'lead', 'placement']) {
  $(id).onchange = () => {
    dirty = true
    renderSettings()
  }
}
$('openLead').onclick = () => {
  if ($('openLead').disabled) return
  command('openLead', { workspaceId: snapshot.workspace.id, agent: $('leadAgent').value, model: $('leadModel').value })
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
  $('reassignFields').hidden = action !== 'reassign'
  $('dispatchLabel').hidden = action !== 'attach'
  $('dispatchId').required = action === 'attach'
  if (action === 'reassign') {
    renderPicker(reassignPicker, true, job.worker || snapshot.config.worker || defaultAgent(), job.model ?? snapshot.config.model ?? '')
  }
  $('dispatchId').value = ''
  $('confirm').textContent = '确认' + actionNames[action]
  $('confirm').className = ['cancel','forget'].includes(action) ? 'danger' : 'primary'
  $('confirmForm').hidden = false
  enableControls()
  if (action === 'reassign') $('newWorker').focus()
  if (action === 'attach') $('dispatchId').focus()
}
$('dismiss').onclick = dismissAction
$('confirmForm').onsubmit = event => {
  event.preventDefault()
  if ($('confirm').disabled || !pendingAction || selectedId !== pendingAction.id) return
  const { action } = pendingAction
  if (action === 'reassign') issueAction(action, { worker: $('newWorker').value, model: $('newModel').value })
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
