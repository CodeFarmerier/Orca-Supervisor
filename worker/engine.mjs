import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { inspectRoot, capture, inspect, watchRoot, snapshotId, redact } from './evidence.mjs'
import { selection } from './catalog.mjs'
import { ask, canInspect, observe, bindDispatch, readWorkspace, readUsage, retire, settled } from './orca.mjs'
import { required, planPrompt, parsePlan, launchPrompt, progressPrompt, reviewPrompt, overlaps } from './protocol.mjs'

const terminal = j => ['done','cancelled'].includes(j.phase)
const running = new WeakSet()
const skipDiscovery = new WeakMap()
const now = () => new Date().toISOString()
const unsafe = proof => proof.checks.some(c=>c.status==='fail' && ['HEAD','合并冲突','子模块'].includes(c.name))
const reserved = j => Boolean(j.dispatch || j.pending || j.needsDispatch)

function event(j,text) {
  j.updatedAt = now()
  j.events.push({at:j.updatedAt,text:redact(text).slice(0,3500)})
  while (j.events.length>120 || Buffer.byteLength(JSON.stringify(j.events))>24*1024) j.events.shift()
}

async function change(ctx,j,phase,text) {
  j.phase = phase
  j.reason = phase === 'blocked' ? redact(text).slice(0,3500) : ''
  event(j,text)
  try { await ctx.save(j) }
  catch (error) {
    // Storage pressure must not prevent a verified worker-stop.
    if (!j.dispatch || !['pausing','stopping'].includes(phase)) throw error
    ctx.error='无法保存停止请求，将继续尝试停止派工。'+redact(error.message)
    ctx.notify()
  }
}

async function examine(ctx,j) {
  const {diff, outsideHashes, ...proof} = await inspect(j.workspace,j.scope,j.baseline)
  if (j.evidence?.fingerprint !== proof.fingerprint) {
    j.evidence = proof
    if (Buffer.byteLength(JSON.stringify(proof))>32*1024) {
      const abbreviated = {...proof,checks:proof.checks.map(c=>({...c,detail:c.detail.slice(0,300)}))}
      for (const field of ['rules','files','outside','preexisting']) {
        abbreviated[field]=proof[field].slice(0,15).map(f=>f.slice(0,100))
      }
      abbreviated.checks.push({name:'摘要已截断',status:'warn',detail:'共变化 '+proof.files.length+' 项，请在本地查看完整列表。'})
      j.evidence=abbreviated
    }
    j.updatedAt = now()
    ctx.notify()
  }
  return {...proof,outsideHashes}
}

function checkBaseline(proof) {
  if (unsafe(proof)) throw new Error('HEAD 已改变、存在合并冲突或子模块内部有未提交改动。请先在工作区核实。')
}

// Run inside the coordinator lane, after any wait behind other features.
async function beforeWrite(ctx,j) {
  if (j.intent) return false
  ctx.checkOwner(j.workspace)
  const proof = await examine(ctx,j)
  checkBaseline(proof)
  if (!j.lastDispatch && !j.writeStarted && !j.sentTicket && proof.fingerprint!==snapshotId(j.baseline))
    throw new Error('派工前工作区已改变，请核实并恢复已确认的基线。')
  if (j.step==='launch') j.launchFingerprint=proof.fingerprint
  return !j.intent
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
    const job = {...f, original:ctx.plan.goal, lead, leadAgent, worker, model, isolated, parent, owner:f.direct ? leadAgent : worker,
      phase:'queued', step:'prepare', round:0, workspace:'', events:[], evidence:null, usage:null, reason:'', intent:null}
    event(job, parent ? '等待同一工作区的前置功能验收' : '已纳入功能计划')
    return job
  })
}

export function submit(ctx, goal) {
  if (ctx.busy || !ctx.config.enabled) throw new Error('请先启用监督，并等待当前规划完成。')
  const lead = ctx.config.lead
  if (ctx.plan?.pending && ctx.plan.goal!==goal) throw new Error('请先恢复或结束跟踪上次规划。')
  const plan = ctx.plan?.pending ? ctx.plan : {id:randomUUID(),lead,leadAgent:ctx.config.leadAgent,planning:true,goal}
  ctx.plan=plan
  plan.error=null
  ctx.busy = true
  ctx.error = null
  ctx.notify()
  void (async () => {
    await ctx.save(plan)
    const answer = await ask(ctx,plan,'plan',planPrompt(goal))
    const jobs = createJobs(ctx,parsePlan(answer))
    // Save one entire plan before making any member eligible to write.
    await ctx.publish(jobs)
    schedule(ctx)
  })().catch(async err => {
    plan.error = '规划未完成：' + redact(err.message)
    await ctx.save(plan)
  }).catch(err=>{ctx.error='无法保存规划。'+redact(err.message)})
    .finally(() => { ctx.busy=false; ctx.notify() })
}

async function prepare(ctx,j) {
  await change(ctx,j,'starting','核对工作区和改动基线')
  const previous = ctx.jobs.find(t => t.id === j.parent)
  if (previous && previous.phase !== 'done') throw new Error('前置功能尚未通过验收。')
  if (!j.isolated) ctx.checkOwner(ctx.root)
  if (!j.workspace) {
    if (previous) {
      ctx.checkOwner(previous.workspace)
      j.workspace = previous.workspace
    }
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
      ctx.checkOwner(path)
      j.workspace = path
    }
  }
  ctx.checkOwner(j.workspace)
  const record = await readWorkspace(j.workspace)
  const baseline = await capture(j.workspace,j.scope)
  if (Buffer.byteLength(JSON.stringify(baseline))>128*1024) throw new Error('基线过大，请使用干净工作区或缩小已有改动。')
  if (previous) {
    // Unrelated features may have been accepted in between on the shared checkout.
    const latest = ctx.jobs.filter(t=>t.phase==='done' && t.workspace===j.workspace)
      .reduce((last,t)=>t.updatedAt>last.updatedAt?t:last,previous)
    if (snapshotId(baseline)!==latest.accepted)
      throw new Error('前置功能验收后工作区已改变，需核对变更。')
  }
  j.worktreeId = record.id
  j.baseline = baseline
  checkBaseline(await examine(ctx,j))
  j.step = j.direct ? 'write' : 'launch'
  event(j,'已记录基线 · '+j.workspace)
  await ctx.save(j)
}

async function launch(ctx,j) {
  if (!j.ticket) j.ticket = 'sv-'+randomUUID()
  j.owner = j.worker
  await change(ctx,j,j.nextRound ? 'correcting':'starting','请求主控派工 · '+j.ticket)
  // A missing response might mean the agent started. Never start the same job twice.
  let reply
  try {
    // The isolated checkout can have a different provider configuration.
    // A previous launch may already have started and must only be reconciled.
    if (!j.pending && j.intent) return
    if (!j.pending && j.model) {
      // Stop waiting promptly on user intervention. Other pickers can still
      // use the same read-only catalog request.
      const interrupted=new Promise(resolve=>skipDiscovery.set(j,resolve))
      try { await Promise.race([selection(ctx,j.worker,j.model,j.workspace),interrupted]) }
      finally { skipDiscovery.delete(j) }
      if (j.intent) return
    }
    reply = await ask(ctx,j,'launch',launchPrompt(j),()=>beforeWrite(ctx,j))
    if (!reply) return
    if (reply.notStarted === true && reply.blocked) {
      j.ticket = null
      j.sentTicket = null
      throw new Error(required(reply.blocked,'阻塞说明'))
    }
    j.candidate = required(reply.dispatchId,'派工 ID',180)
    await attach(ctx,j,j.candidate)
  } catch (error) {
    if (j.intent && !j.pending && j.sentTicket!==j.ticket) return
    if (j.sentTicket && j.sentTicket===j.ticket && !j.dispatch && !j.pending?.requestId && !j.pending?.retryId) j.needsDispatch = true
    throw error
  }
}

async function attach(ctx,j,id) {
  const d = await bindDispatch(j,id)
  j.dispatch = d
  j.unfinished=null
  j.progressFinding=null
  j.usage = null
  j.needsDispatch = false
  j.candidate = null
  j.pending = null
  j.step = 'observe'
  if (j.nextRound && ['ready','succeeded'].includes(d.state)) {
    j.round=j.nextRound
    j.nextRound=null
  }
  await change(ctx,j,'working','已关联 '+d.id+' · '+j.worker+' · '+(j.model || 'Orca 默认模型')+' · '+d.surface+' · 纠偏 '+j.round+'/3')
}

async function monitor(ctx,j) {
  if (j.phase!=='working' && !j.intent) await change(ctx,j,'working','继续监督原派工 '+j.dispatch.id)
  let changed = true, nextScan = 0, lastNote = ''
  let active=true, checking=false, finding=null, nextCheck=0
  let inspected=j.launchFingerprint ?? snapshotId(j.baseline)
  const dispatch=j.dispatch
  const current=()=>active && !j.intent && j.dispatch===dispatch && !ctx.signal.aborted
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
      const attention=info.projection?.attention?.categories ?? []
      const human=info.observation?.agentWait || attention.includes('approval')
      const waiting=human || attention.includes('input')
      if (!waiting && info.projection?.liveness?.verdict==='exited')
        throw new Error('执行者已离线但派工尚未结束。请在 Orca 恢复后重试，或选择接管、终止。')
      const note = human ? '执行者在等待用户输入或审批，请查看 Orca。' :
        waiting ? '执行者已向主控提问，等待原会话答复。' :
        info.projection?.stage?.modelWait ? '正在等待模型响应。' : info.dispatch.progressNote
      if (note && note !== lastNote) {
        lastNote=note
        event(j,redact(String(note)).slice(0,480))
        await ctx.save(j)
      }
      if (changed || finding || Date.now()>=nextScan) {
        // A reply arriving during this scan needs a fresh scan of its own.
        const received=finding
        finding=null
        changed=false
        nextScan=Date.now()+25_000
        let proof
        try { proof = await examine(ctx,j) }
        catch (error) {
          j.afterExit='review'
          j.step='retire'
          await release(ctx,j)
          throw new Error('工作区检查失败，已停止派工。'+error.message)
        }
        const irreversible = unsafe(proof)
        const known = new Set(j.knownOutside)
        const newOutside = proof.outsideHashes.some(hash=>!known.has(hash))
        if (!newOutside) j.knownOutside=proof.outsideHashes
        if (irreversible || newOutside) {
          event(j,irreversible?'工作区状态异常，停止当前派工':'检测到超范围修改，停止当前派工并请主控复审')
          j.afterExit=irreversible?'conflict':'review'
          j.step='retire'
          return
        }
        if (received && current()) {
          const {fingerprint,decision,summary}=received
          if (fingerprint!==proof.fingerprint) {
            event(j,'过程审查期间文件已更新，忽略旧结论。')
          } else if (decision==='stop') {
            j.progressFinding=summary
            event(j,'主控发现偏离，停止当前派工后复核。'+summary)
            j.afterExit='review'
            j.step='retire'
            return
          } else {
            event(j,decision==='continue' ? '主控过程审查 · '+summary : '本次过程审查未完成 · '+summary)
          }
          await ctx.save(j)
        }
        // Keep polling the worker and Git while the coordinator reads. Only the
        // monitor may act on the result, after checking the same snapshot again.
        if (current() && state==='ready' && !waiting && !checking && !finding && proof.files.length &&
            proof.fingerprint!==inspected && Date.now()>=nextCheck && canInspect(ctx,j.lead)) {
          const fingerprint=proof.fingerprint
          inspected=fingerprint
          nextCheck=Date.now()+60_000
          checking=true
          event(j,'已请求主控只读检查当前方向与代码风格。')
          ctx.notify()
          void ask(ctx,j,'progress',progressPrompt(j),current).then(reply=>{
            if (!current()) return
            if (!reply) {
              inspected=null
              event(j,'主控正在处理其他回合，本次抽查延后。')
              ctx.notify()
              return
            }
            if (!['continue','stop'].includes(reply.decision)) throw new Error('主控未返回过程审查决定。')
            finding={fingerprint,decision:reply.decision,summary:redact(required(reply.summary,'过程审查说明',1000))}
          }).catch(error=>{
            if (current()) finding={fingerprint,decision:'unknown',summary:redact(error.message)}
          }).finally(()=>{checking=false})
        }
      }
      await delay(4500,undefined,{signal:ctx.signal})
    }
  } finally { active=false; stopWatch() }
}

async function release(ctx,j) {
  await change(ctx,j,j.intent==='pause'?'pausing':'stopping','等待 Orca 确认写入者退出')
  const {state,unfinished} = await retire(ctx,j)
  if (unfinished) {
    j.unfinished=unfinished
    if (j.afterExit==='failure') j.afterExit='review'
    event(j,'执行者报告未完成。'+unfinished)
  }
  j.lastDispatch = j.dispatch.id
  j.dispatch=null
  j.ticket=null
  j.step=j.afterExit || 'launch'
  j.afterExit=null
  event(j,'执行者已退出 · '+state)
  await ctx.save(j)
}

async function review(ctx,j,write) {
  const resumingWrite=write && Boolean(j.pending)
  if (write) j.owner=j.leadAgent
  await change(ctx,j,write?'takeover':'reviewing',write?'原主控在指定工作区亲自处理':'主控独立复核改动及验收条件')
  if (!j.pending) {
    const before = await examine(ctx,j)
    checkBaseline(before)
    j.reviewFingerprint = before.fingerprint
  }
  const reply = await ask(ctx,j,write?'write':'review',reviewPrompt(j,write),()=>write ? beforeWrite(ctx,j) : !j.intent)
  if (!reply || j.intent) return
  const summary=redact(required(reply.summary,'验收说明',3000))
  event(j,summary)
  const proof = await examine(ctx,j)
  checkBaseline(proof)
  if (!write && j.reviewFingerprint !== proof.fingerprint) throw new Error('审查期间工作区发生变化，需重新验收。')
  const reportedFailure=j.unfinished && !write && !j.writeStarted
  if (reply.decision === 'blocked') {
    if (reportedFailure) {
      j.feedback=summary
      j.step='launch'
    }
    throw new Error(summary)
  }
  if (!['pass','fix'].includes(reply.decision)) throw new Error('主控未返回明确的验收决定。')
  if (reportedFailure && reply.decision==='pass') throw new Error('执行者明确报告未完成，请核实失败原因后重新验收或由主控接管。')
  if (resumingWrite) {
    event(j,'原主控写入回合已结束，重新只读核对当前工作区。')
    await ctx.save(j)
    return
  }
  const failed=proof.checks.filter(c=>c.status==='fail')
  if (reply.decision==='pass' && !failed.length) {
    if (j.intent) return
    j.accepted=proof.fingerprint
    j.step='end'
    try { await change(ctx,j,'done','主控验收通过，保留修改及工作区') }
    catch (error) {
      j.step='review'
      delete j.accepted
      throw error
    }
    return
  }
  j.feedback = summary + (failed.length ? '。未通过的检查：'+failed.map(c=>c.name).join('、') : '')
  if (write || j.writeStarted) throw new Error('主控尚未解决，重试仅复核。如需继续修改请选择主控接管。'+j.feedback)
  if (reportedFailure && j.nextRound) {
    // A fast worker can report failure before the first ready poll.
    j.round=j.nextRound
    j.nextRound=null
    event(j,'主控确认第 '+j.round+' 轮纠偏未解决代码问题。')
  }
  if (j.round>=3) {
    j.step='write'
    event(j,'三轮纠偏后仍未通过，本功能改由原主控亲自完成。')
  } else {
    if (proof.outsideHashes.length>256) throw new Error('越界文件过多，请先人工核对工作区，禁止自动返工。')
    j.nextRound=j.round+1
    j.knownOutside=proof.outsideHashes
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
      j.model=j.newModel ?? ''
      j.newWorker=null
      j.newModel=null
      j.writeStarted=false
    }
    j.owner=j.direct?j.leadAgent:j.worker
    j.step=j.baseline && j.step!=='prepare' ? (j.direct?'write':'launch') : 'prepare'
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
        throw new Error('工作区基线、冲突或子模块状态异常，请先在工作区核实。')
      default: throw new Error('记录中缺少可继续的步骤。')
    }
  }
}

function start(ctx,j) {
  running.add(j)
  void drive(ctx,j).catch(async error => {
    if (ctx.signal.aborted) return
    const warning = j.dispatch ? '派工 '+j.dispatch.id+' 尚未确认退出，请在 Orca 核实。' : ''
    await change(ctx,j,'blocked',warning+(error.message || '执行意外中断，请核实宿主回执。'))
  }).catch(e => {ctx.error=e.message;ctx.notify()}).finally(()=>{
    running.delete(j)
    schedule(ctx)
  })
}

export function schedule(ctx) {
  if (ctx.signal.aborted) return
  for (const j of ctx.jobs) {
    if (running.has(j) || terminal(j) || j.phase==='blocked' || j.phase==='paused') continue
    if (j.phase==='queued' && !j.intent && !reserved(j)) {
      if (!ctx.config.enabled) continue
      if (j.parent && !ctx.jobs.some(t=>t.id===j.parent && t.phase==='done' && !running.has(t))) {
        const dependency=ctx.jobs.find(t=>t.id===j.parent)
        j.reason='等待前置功能验收 · '+(dependency?.title ?? j.parent)
        if (dependency?.phase==='cancelled') j.reason='前置功能已终止。请终止本项并重新规划受影响的需求。'
        continue
      }
      // Existing writes, including those awaiting confirmation, always keep their place.
      const conflicts = ctx.jobs.some(t => t!==j && (!terminal(t) || running.has(t)) &&
        (running.has(t) || reserved(t) || (t.phase!=='queued' && t.workspace)) &&
        ((!t.isolated && !j.isolated) || (t.workspace && t.workspace===j.workspace) || overlaps(t.scope,j.scope)))
      if (conflicts) {
        j.reason='等待同工作区或同范围的功能释放写入权。'
        continue
      }
    }
    start(ctx,j)
  }
}

export async function action(ctx,input,choice) {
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
    if (j.pending?.kind==='write' && a!=='cancel') throw new Error('原主控仍有写入回合待确认，请重试查询原回执。')
    if (['reviewing','takeover'].includes(j.phase) && a!=='cancel') throw new Error('请等待主控回合结束。')
    if (a==='review' && !j.dispatch) throw new Error('没有可审查的派工。')
    if (a==='reassign') {
      j.newWorker=choice.agent
      j.newModel=choice.model
    }
    j.intent=a
    skipDiscovery.get(j)?.()
    await change(ctx,j,a==='pause'?'pausing':'stopping','已请求'+({pause:'暂停',takeover:'接管',review:'提前审查',cancel:'终止',reassign:'重新分配'})[a])
  }
  schedule(ctx)
}
