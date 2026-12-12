import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { inspectRoot, capture, inspect, watchRoot } from './evidence.mjs'
import { ask, observe, bindDispatch, readWorkspace, readUsage, retire, settled } from './orca.mjs'
import { required, selector, planPrompt, parsePlan, launchPrompt, reviewPrompt, overlaps } from './protocol.mjs'

const terminal = j => ['done','cancelled'].includes(j.phase)
const running = new WeakSet()
const now = () => new Date().toISOString()
const snapshotId = baseline => createHash('sha256').update(JSON.stringify([baseline.head,baseline.files])).digest('hex')

function event(j,text) {
  j.updatedAt = now()
  j.events.push({at:j.updatedAt,text})
  if (j.events.length > 120) j.events.shift()
}

async function change(ctx,j,phase,text) {
  j.phase = phase
  j.reason = phase === 'blocked' ? text : ''
  event(j,text)
  await ctx.save(j)
}

async function examine(ctx,j) {
  const {diff, ...proof} = await inspect(j.workspace,j.scope,j.baseline)
  if (j.evidence?.fingerprint !== proof.fingerprint) {
    j.evidence = proof
    j.updatedAt = now()
    ctx.notify()
  }
  return proof
}

// A dependency or overlapping scope stays in one linear worktree chain. Other
// components can proceed as soon as the coordinator has dispatched them.
function createJobs(ctx,plan) {
  const group = plan.map(f => f.id)
  for (let i=0; i<plan.length; i++) {
    for (let k=0; k<i; k++) {
      if (plan[i].after !== k+1 && !overlaps(plan[i].scope,plan[k].scope)) continue
      const previous = group[i]
      for (let n=0; n<=i; n++) if (group[n] === previous) group[n] = group[k]
    }
  }
  const last = new Map()
  const {lead,leadAgent,worker,model,isolated} = ctx.config
  return plan.map((f,i) => {
    const parent = last.get(group[i]) ?? null
    last.set(group[i], f.id)
    const job = {...f, lead, leadAgent, worker, model, isolated, parent, owner:f.direct ? leadAgent : worker,
      phase:'queued', step:'prepare', round:0, workspace:'', events:[], evidence:null, usage:null, reason:'', intent:null}
    event(job, parent ? '等待同一工作区的前置功能验收' : '已纳入功能计划')
    return job
  })
}

export function submit(ctx, goal) {
  if (ctx.busy || !ctx.config.enabled) throw new Error('请先启用监督，并等待当前规划完成。')
  const lead = ctx.config.lead
  const plan = {id:randomUUID(),lead,leadAgent:ctx.config.leadAgent,planning:true}
  ctx.busy = true
  ctx.error = null
  ctx.notify()
  void (async () => {
    const answer = await ask(ctx,plan,'plan',planPrompt(goal))
    const jobs = createJobs(ctx,parsePlan(answer))
    // Save one entire plan before making any member eligible to write.
    ctx.jobs.push(...jobs)
    try { await ctx.save() }
    catch (error) { ctx.jobs.splice(ctx.jobs.indexOf(jobs[0]),jobs.length); throw error }
    schedule(ctx)
  })().catch(err => { ctx.error = '规划未完成：' + err.message })
    .finally(() => { ctx.busy=false; ctx.notify() })
}

async function prepare(ctx,j) {
  await change(ctx,j,'starting','核对工作区和改动基线')
  const previous = ctx.jobs.find(t => t.id === j.parent)
  if (previous && previous.phase !== 'done') throw new Error('前置功能尚未通过验收。')
  if (!j.workspace) {
    if (previous) j.workspace = previous.workspace
    else if (!j.isolated) j.workspace = ctx.root
    else {
      if (!ctx.projectId) throw new Error('当前项目无法创建 Git 工作区，请选择当前工作区模式。')
      if (!j.createdId) {
        const options = {projectId:ctx.projectId, name:'supervisor-'+j.id.slice(0,12), setup:'skip', open:false}
        if (ctx.branch) options.baseBranch = ctx.branch
        const created = await ctx.call('workspace.create',options)
        j.createdId = required(created.workspaceId,'工作区 ID',4096)
        await ctx.save(j)
      }
      const listing = await ctx.call('workspace.list',{})
      const space = listing.workspaces.find(w => w.id === j.createdId && w.projectId === ctx.projectId)
      if (!space || space.hostId && space.hostId !== 'local') throw new Error('无法确认新建本机工作区，等待 Orca 刷新后重试。')
      const path = await inspectRoot(space.path)
      if (path === ctx.root) throw new Error('未获得独立工作区。')
      j.workspace = path
    }
  }
  const record = await readWorkspace(j.workspace)
  j.worktreeId = record.id
  j.baseline = await capture(j.workspace,j.scope)
  await examine(ctx,j)
  if (previous && previous.accepted) {
    if (snapshotId(j.baseline)!==previous.accepted)
      throw new Error('前置功能验收后工作区已改变，需核对变更。')
  }
  j.step = j.direct ? 'write' : 'launch'
  event(j,'已记录基线 · '+j.workspace)
  await ctx.save(j)
}

async function launch(ctx,j) {
  if (!j.ticket) j.ticket = 'sv-'+randomUUID()
  j.owner = j.worker
  await change(ctx,j,j.nextRound ? 'correcting':'starting','请求主控派工 · '+j.ticket)
  const prior = j.pending
  // A missing response might mean the agent started. Never start the same job twice.
  let reply
  try {
    reply = await ask(ctx,j,'launch',launchPrompt(j),()=> Boolean(prior) || !j.intent)
    if (!reply) return
    if (reply.notStarted === true && reply.blocked) {
      j.ticket = null
      throw new Error(required(reply.blocked,'阻塞说明'))
    }
    j.candidate = required(reply.dispatchId,'派工 ID',180)
    await attach(ctx,j,j.candidate)
  } catch (error) {
    if (j.sentTicket && j.sentTicket===j.ticket && !j.dispatch && !j.pending?.requestId) j.needsDispatch = true
    throw error
  }
}

async function attach(ctx,j,id) {
  const d = await bindDispatch(j,id)
  j.dispatch = d
  j.usage = null
  j.needsDispatch = false
  j.candidate = null
  j.pending = null
  j.step = 'observe'
  if (j.nextRound && ['ready','succeeded'].includes(d.state)) {
    j.round=j.nextRound
    j.nextRound=null
  }
  await change(ctx,j,'working','已关联 '+d.id+' · '+j.worker+' · '+d.surface+' · 纠偏 '+j.round+'/3')
}

async function monitor(ctx,j) {
  let changed = true, nextScan = 0, lastNote = ''
  const stopWatch = watchRoot(j.workspace,()=>{changed=true})
  try {
    while (!j.intent) {
      const info = await observe(j)
      const state = info.worker.state
      if (state==='stop_unknown' || state==='start_unknown' || info.dispatch.status==='circuit_broken')
        throw new Error('派工状态无法确认或宿主已熔断，请在 Orca 核实 '+j.dispatch.id)
      if (j.nextRound && ['ready','succeeded'].includes(state)) {
        j.round=j.nextRound
        j.nextRound=null
        await change(ctx,j,'working','纠偏 '+j.round+'/3 已启动')
      }
      if (settled(state)) {
        try { j.usage = await readUsage(j.dispatch.id,ctx.signal) }
        catch (error) {
          ctx.signal.throwIfAborted()
          event(j,'用量读取失败，仍需核实退出状态。'+error.message)
        }
        j.step='retire'
        j.afterExit = state === 'succeeded' ? 'review' : 'failure'
        return
      }
      const waiting = info.observation?.agentWait || info.projection?.attention?.categories?.some(c=>c==='input'||c==='approval')
      const note = waiting ? '执行者在等待用户输入，请查看 Orca。' :
        info.projection?.stage?.modelWait ? '正在等待模型响应。' : info.dispatch.progressNote
      if (note && note !== lastNote) {
        lastNote=note
        event(j,String(note).slice(0,480))
        await ctx.save(j)
      }
      if (changed || Date.now()>=nextScan) {
        changed=false
        nextScan=Date.now()+25_000
        const proof = await examine(ctx,j)
        const irreversible = proof.checks.some(c=>c.status==='fail' && ['HEAD','合并冲突'].includes(c.name))
        const newOutside = proof.outside.some(f=>!j.knownOutside?.includes(f))
        if (irreversible || newOutside) {
          event(j,irreversible?'基线变动或合并冲突，停止当前派工':'检测到超范围修改，停止当前派工并请主控复审')
          j.afterExit=irreversible?'conflict':'review'
          j.step='retire'
          return
        }
      }
      await delay(4500,undefined,{signal:ctx.signal})
    }
  } finally { stopWatch() }
}

async function release(ctx,j) {
  await change(ctx,j,j.intent==='pause'?'pausing':'stopping','等待 Orca 确认写入者退出')
  const outcome = await retire(ctx,j)
  j.lastDispatch = j.dispatch.id
  j.dispatch=null
  j.ticket=null
  j.step=j.afterExit || 'launch'
  j.afterExit=null
  event(j,'执行者已退出 · '+outcome)
  await ctx.save(j)
}

async function review(ctx,j,write) {
  if (write) j.owner=j.leadAgent
  await change(ctx,j,write?'takeover':'reviewing',write?'原主控在指定工作区亲自处理':'主控独立复核改动及验收条件')
  const before = await examine(ctx,j)
  const reply = await ask(ctx,j,write?'write':'review',reviewPrompt(j,write),()=>Boolean(j.pending)||!j.intent)
  if (!reply || j.intent) return
  const summary=required(reply.summary,'验收说明',3000)
  event(j,summary)
  const proof = await examine(ctx,j)
  if (!write && before.fingerprint !== proof.fingerprint) throw new Error('审查期间工作区发生变化，需重新验收。')
  if (reply.decision === 'blocked') throw new Error(summary)
  if (!['pass','fix'].includes(reply.decision)) throw new Error('主控未返回明确的验收决定。')
  const failed=proof.checks.filter(c=>c.status==='fail')
  if (reply.decision==='pass' && !failed.length) {
    if (j.intent) return
    j.accepted=snapshotId(await capture(j.workspace,j.scope))
    if (j.intent) return
    j.step='end'
    await change(ctx,j,'done','主控验收通过，保留修改及工作区')
    return
  }
  j.feedback = summary + (failed.length ? '。未通过的检查：'+failed.map(c=>c.name).join('、') : '')
  if (write) throw new Error('主控尚未解决：'+j.feedback)
  if (j.round>=3) {
    j.step='write'
    event(j,'三轮纠偏后仍未通过，本功能改由原主控亲自完成。')
  } else {
    j.nextRound=j.round+1
    j.knownOutside=proof.outside
    j.step='launch'
    event(j,'等待第 '+j.nextRound+' 轮纠偏派工')
  }
  await ctx.save(j)
}

// Change ownership only after the previous dispatch has verifiably released its files.
async function applyIntent(ctx,j) {
  const action=j.intent
  j.intent=null
  if (action==='cancel') {
    j.step='end'
    await change(ctx,j,'cancelled','已终止后续工作，保留本地文件。')
  } else if (action==='pause') {
    if (j.step==='retire') j.step='launch'
    await change(ctx,j,'paused','已暂停，保留当前工作区和纠偏次数。')
  } else if (action==='review') {
    j.step='review'
  } else {
    j.direct=action==='takeover'
    if (action==='reassign') {
      j.worker=j.newWorker
      j.model=''
      j.newWorker=null
    }
    j.owner=j.direct?j.leadAgent:j.worker
    j.step=j.baseline ? (j.direct?'write':'launch') : 'prepare'
    if (j.direct) j.nextRound=null
    j.ticket=null
    await change(ctx,j,'queued',j.direct?'已安排原主控接管':'已重新分配给 '+j.worker)
  }
}

async function drive(ctx,j) {
  while (!ctx.signal.aborted && !terminal(j)) {
    if (j.needsDispatch) throw new Error('启动回执不完整。请先关联 '+j.ticket+' 的实际派工 ID，避免重复执行。')
    if (j.intent && !j.pending) {
      if (j.dispatch) await release(ctx,j)
      await applyIntent(ctx,j)
      if (['paused','queued','cancelled'].includes(j.phase)) return
    }
    switch (j.step) {
      case 'prepare': await prepare(ctx,j); break
      case 'launch': await launch(ctx,j); break
      case 'observe': await monitor(ctx,j); break
      case 'retire': await release(ctx,j); break
      case 'review': await review(ctx,j,false); break
      case 'write': await review(ctx,j,true); break
      case 'failure':
        j.step='launch'
        throw new Error('执行者未正常交付。请检查 Orca 启动、权限或额度。重试不增加纠偏次数。')
      case 'conflict':
        j.step='review'
        throw new Error('HEAD 已改变或存在冲突，请先在工作区核实。')
      default: throw new Error('记录中缺少可继续的步骤。')
    }
  }
}

function start(ctx,j) {
  running.add(j)
  void drive(ctx,j).catch(async error => {
    if (ctx.signal.aborted) return
    await change(ctx,j,'blocked',error.message || '执行意外中断，请核实宿主回执。')
  }).catch(e => {ctx.error=e.message;ctx.notify()}).finally(()=>{
    running.delete(j)
    schedule(ctx)
  })
}

export function schedule(ctx) {
  if (ctx.signal.aborted) return
  for (const j of ctx.jobs) {
    if (running.has(j) || terminal(j) || j.phase==='blocked' || j.phase==='paused') continue
    if (j.phase==='queued' && !j.intent) {
      if (!ctx.config.enabled) continue
      if (j.parent && !ctx.jobs.some(t=>t.id===j.parent && t.phase==='done')) {
        const dependency=ctx.jobs.find(t=>t.id===j.parent)
        j.reason='等待前置功能验收 · '+(dependency?.title ?? j.parent)
        if (dependency?.phase==='cancelled') j.reason='前置功能已终止。请终止本项并重新规划受影响的需求。'
        continue
      }
      // Existing writes, including those awaiting confirmation, always keep their place.
      const conflicts = ctx.jobs.some(t => t!==j && !terminal(t) &&
        (running.has(t) || t.phase!=='queued' && (t.workspace || t.dispatch || t.pending)) &&
        ((!t.isolated && !j.isolated) || (t.workspace && t.workspace===j.workspace) || overlaps(t.scope,j.scope)))
      if (conflicts) continue
    }
    start(ctx,j)
  }
}

export async function action(ctx,input) {
  const j=ctx.jobs.find(t=>t.id===input.id)
  if (!j || terminal(j)) throw new Error('找不到活动功能。')
  const a=input.action
  if (a==='forget') {
    if (j.phase!=='blocked' || running.has(j) || input.confirm!==j.id)
      throw new Error('请先在宿主中核实已经停止。')
    j.intent=null
    j.step='end'
    j.manualClose=true
    await change(ctx,j,'cancelled','用户已在宿主核实并手动结束跟踪。插件未确认验收，未删除任何文件。')
  } else if (a==='attach') {
    if (!j.needsDispatch || running.has(j)) throw new Error('当前功能不需要重新关联。')
    await attach(ctx,j,required(input.dispatchId,'派工 ID',180))
  } else if (a==='retry'||a==='resume') {
    if (running.has(j) || j.phase!==(a==='retry'?'blocked':'paused')) throw new Error('任务状态已变化，请刷新。')
    if (j.needsDispatch) throw new Error('派工未确认，请关联已有派工。')
    if (!ctx.config.enabled) throw new Error('请先启用项目监督。')
    await change(ctx,j,'queued',a==='resume'?'请求恢复':'重新核对本轮执行情况')
  } else {
    if (!['review','takeover','pause','cancel','reassign'].includes(a)) throw new Error('未知操作。')
    if (j.needsDispatch) throw new Error('请先关联已有派工，确认写入状态后再操作。')
    if (j.intent || ['stopping','pausing'].includes(j.phase)) throw new Error('正在处理上一次请求。')
    if (['reviewing','takeover'].includes(j.phase) && a!=='cancel') throw new Error('请等待主控回合结束。')
    if (a==='review' && !j.dispatch) throw new Error('没有可审查的派工。')
    if (a==='reassign') j.newWorker=selector(input.worker)
    j.intent=a
    await change(ctx,j,a==='pause'?'pausing':'stopping','已请求'+({pause:'暂停',takeover:'接管',review:'提前审查',cancel:'终止',reassign:'重新分配'})[a])
  }
  schedule(ctx)
}
