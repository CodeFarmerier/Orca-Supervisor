import { createHash } from 'node:crypto'
import { inspectRoot, inspect, redact } from './evidence.mjs'
import { chats, openChat } from './orca.mjs'
import { installedAgents, modelsFor, selection } from './catalog.mjs'
import { required } from './protocol.mjs'
import { action, schedule, submit } from './engine.mjs'

const defaults = { enabled:false, lead:'', worker:'', model:'', isolated:true }
let lifetime
const finished = j => ['done','cancelled'].includes(j.phase)
const keyOf = id => 'sv.'+createHash('sha256').update(id).digest('hex').slice(0,32)

function view(job) {
  const {id,title,goal,phase,owner,round,workspace,scope,reason,events,evidence,usage,updatedAt,needsDispatch}=job
  return {id,title,goal,phase,owner,round,workspace,scope,reason,events,evidence,usage,updatedAt,worker:job.worker,model:job.model,
    needsDispatch:Boolean(needsDispatch),canReassign:job.step==='launch' && !job.pending && !job.dispatch && !needsDispatch && !job.intent}
}

function snapshot(ctx) {
  if (!ctx) return {workspace:null,agents:[],installed:[],catalogError:null,catalogVersion:0,jobs:[],busy:false,error:null,config:defaults}
  const {id,root,name,agents,installed,catalogError,catalogVersion,config,busy,error}=ctx
  const jobs=ctx.jobs.map(view)
  // Orca limits a panel reply to 1 MiB. Large histories are loaded on selection.
  if (Buffer.byteLength(JSON.stringify(jobs))>700_000) {
    for (const j of jobs) {
      j.lazy=true
      j.goal=''
      j.events=[]
      j.scope=[]
      j.evidence=null
      j.reason=''
      j.workspace=''
      j.usage=null
      j.model=''
    }
  }
  return {workspace:{id,path:root,name},agents,installed,catalogError,catalogVersion,config,busy,error:error || ctx.plan?.error || null,jobs,
    plan:ctx.plan ? {id:ctx.plan.id,goal:ctx.plan.goal,pending:Boolean(ctx.plan.pending)} : null,
    completedPlan:ctx.completedPlan || null}
}

// An active checkout may be opened before the workspace that dispatched it.
// Load only indexed jobs, including those whose parent panel is still closed.
async function readHistory(orca) {
  const get = async key => (await orca.host.call('storage.get',{key})).value
  const {keys}=await orca.host.call('storage.keys',{})
  const history=new Map()
  for (const key of keys.filter(key=>/^sv\.[0-9a-f]{32}$/.test(key))) {
    const index=await get(key)
    if (!index) throw new Error('无法读取监督记录索引，请核实 Orca 存储。')
    const jobs=[]
    for (const id of index.ids) {
      const job=await get('job.'+id)
      if (!job || job.id!==id) throw new Error('缺少任务记录 '+id+'，已停止自动处理。')
      if (!finished(job) && !['paused','blocked'].includes(job.phase)) {
        if (job.step==='launch' && job.sentTicket===job.ticket && job.ticket && !job.dispatch &&
            !job.pending?.requestId && !job.pending?.retryId) job.needsDispatch=true
        job.phase='blocked'
        job.reason='监督插件已重启。请核对原会话与工作区后重试，原请求不会重复发送。'
      }
      jobs.push(job)
    }
    history.set(key,{...index,jobs})
  }
  return history
}

function workspace(orca, info, signal, history) {
  const key = keyOf(info.id)
  const call = (method,params) => orca.host.call(method,params)
  let writes = Promise.resolve()
  let notifyTimer
  function notify() {
    if (notifyTimer || signal.aborted) return
    notifyTimer=setTimeout(()=>{
      notifyTimer=null
      if (signal.aborted) return
      orca.panels.post('changed',{})
      const active=[...history.values()].flatMap(c=>c.jobs.filter(j=>!finished(j)))
      const blocked=active.filter(j=>j.phase==='blocked').length
      call('statusBar.update',{id:'supervision',text:'监督 '+active.length,
        tone:blocked?'warning':'neutral',tooltip:'所有工作区合计 · '+blocked+' 项受阻'})
        .catch(error=>orca.log(error.message))
    },150)
  }
  const ctx={id:info.id,name:info.name,root:info.path,branch:info.branch,projectId:info.projectId,
    agents:[],installed:[],catalogVersion:0,catalogError:null,catalogs:new Map(),
    config:{...defaults},jobs:[],busy:false,error:null,signal,call,notify}
  ctx.checkOwner=path=>{
    for (const [owner,other] of history) {
      if (owner!==key && other.jobs.some(j=>!finished(j) && j.workspace===path))
        throw new Error('该目录仍由另一监督面板管理，请先在 '+(other.name || other.root)+' 核实原功能。')
    }
  }

  // Keep each feature separate. The index is published after its records are durable.
  const put = (key,value) => {
    const data=JSON.stringify(value)
    if (Buffer.byteLength(data)>256*1024)
      throw new Error('单条任务超过 Orca 的 256 KiB 存储限制，请缩小变更范围或使用干净工作区。')
    return call('storage.set',{key,value:JSON.parse(data)})
  }
  const get = async key => (await call('storage.get',{key})).value
  const enqueue=persist=>{
    writes=writes.then(persist,persist)
    return writes
  }
  const index=(jobs,plan)=>put(key,{config:ctx.config,ids:jobs.map(j=>j.id),root:ctx.root,anchor:ctx.anchor,progress:ctx.progress,plan})
  ctx.save = item=>enqueue(async()=>{
    if (item && !item.planning) await put('job.'+item.id,item)
    else await index(ctx.jobs,ctx.plan)
    notify()
  })
  ctx.publish=jobs=>enqueue(async()=>{
    const staged=[]
    try {
      for (const job of jobs) {
        staged.push('job.'+job.id)
        await put('job.'+job.id,job)
      }
      await index([...ctx.jobs,...jobs],null)
    } catch (error) {
      // The index write may have succeeded even if its response was lost.
      const published=new Set((await get(key))?.ids)
      if (!jobs.every(job=>published.has(job.id))) {
        for (const name of staged) {
          if (!published.has(name.slice(4))) await call('storage.delete',{key:name})
        }
        throw error
      }
    }
    ctx.jobs.push(...jobs)
    ctx.completedPlan=ctx.plan.id
    ctx.plan=null
    notify()
  })
  ctx.load=async()=>{
    ctx.root=await inspectRoot(ctx.root)
    const old=history.get(key)
    if (old) {
      if (old.root!==ctx.root) throw new Error('工作区路径已改变，不能沿用旧的派工记录。')
      ctx.config=old.config
      ctx.anchor=old.anchor
      ctx.progress=old.progress
      ctx.plan=old.plan
      if (ctx.plan) ctx.plan.error ||= '上次规划已中断，请核实原 Chat 后恢复。'
      ctx.jobs=old.jobs
    }
    history.set(key,ctx)
    notify()
    return ctx
  }
  ctx.refresh=async()=>{
    const [open,installed]=await Promise.allSettled([chats(ctx.root,signal),installedAgents(ctx.root,signal)])
    ctx.agents=open.status==='fulfilled' ? open.value : []
    ctx.error=open.status==='rejected' ? redact(open.reason.message) : null
    ctx.installed=installed.status==='fulfilled' ? installed.value : []
    ctx.catalogError=installed.status==='rejected' ? '无法读取 Orca Agent 列表。'+redact(installed.reason.message) : null
    ctx.catalogs=new Map()
    ctx.catalogVersion++
    return ctx
  }
  return ctx
}

async function configure(ctx,params,choice) {
  if (ctx.busy) throw new Error('请等待规划完成。')
  const enabled=params.enabled===true
  const lead=ctx.agents.find(a=>a.id===params.lead)
  if (enabled && !lead) throw new Error('请选择本工作区已打开的主控 Chat。')
  const previous=ctx.config
  const previousAnchor=ctx.anchor
  const unfinished=ctx.plan?.pending || ctx.jobs.some(j=>!finished(j))
  if (unfinished && (!enabled || params.lead!==previous.lead))
    throw new Error('请先结束所有未完成的功能，再停用或更换主控。')
  ctx.config={enabled,lead:lead?.id || '',leadAgent:lead?.agent || '',
    worker:choice?.agent ?? previous.worker,model:choice?.model ?? previous.model,isolated:params.isolated!==false}
  if (!enabled || previous.lead!==lead.id || ctx.jobs.some(j=>j.phase==='blocked') || ctx.plan?.error) ctx.anchor=null
  try { await ctx.save() }
  catch (error) {ctx.config=previous;ctx.anchor=previousAnchor;throw error}
  schedule(ctx)
}

export function deactivate() {
  lifetime?.abort()
}

export default function activate(orca) {
  const abort=new AbortController()
  lifetime=abort
  const contexts=new Map()
  let history
  const locks=new Map()
  async function current(refresh=false) {
    const focus=await orca.host.call('workspace.readContext',{})
    if (!focus?.workspaceId) return null
    const id=focus.workspaceId
    if (!contexts.has(id)) {
      const opening=(async()=>{
        const {workspaces}=await orca.host.call('workspace.list',{})
        const info=workspaces.find(w=>w.id===id)
        if (!info || info.hostId && info.hostId!=='local' || info.kind!=='worktree')
          throw new Error('请选择本机 Git 工作区。远程主机和普通文件夹暂不支持。')
        history ??= readHistory(orca).catch(error=>{history=null; throw error})
        const ctx=workspace(orca,info,abort.signal,await history)
        await ctx.load()
        return ctx.refresh()
      })()
      contexts.set(id,opening)
      opening.catch(()=>contexts.delete(id))
      return opening
    }
    const ctx=await contexts.get(id)
    ctx.branch=focus.branch
    return refresh ? ctx.refresh() : ctx
  }

  orca.events.on('workspace.changed',()=>orca.panels.post('changed',{}))
  for (const method of ['state','refresh','models','openLead','configure','submit','dismissPlan','action','diff','detail']) {
    orca.panels.handle(method,async (params={})=>{
      if (method==='state' || method==='refresh') {
        try { return snapshot(await current(method==='refresh')) }
        catch (error) { return {...snapshot(null),error:redact(error.message)} }
      }
      const ctx=await current()
      if (!ctx) throw new Error('请先打开工作区。')
      if (params.workspaceId!==ctx.id) throw new Error('工作区已切换，请刷新确认。')
      if (method==='models') {
        if (params.jobId==null) return modelsFor(ctx,params.agent)
        const job=ctx.jobs.find(j=>j.id===params.jobId && !finished(j))
        if (!job) throw new Error('找不到当前工作区的活动功能。')
        return modelsFor(ctx,params.agent,job.workspace || ctx.root)
      }
      if (method==='detail') {
        const job=ctx.jobs.find(j=>j.id===params.id)
        if (!job) throw new Error('任务已不在当前工作区。')
        return view(job)
      }
      if (method==='diff') {
        const job=ctx.jobs.find(j=>j.id===params.id)
        if (!job?.baseline) throw new Error('尚未采集此功能的基线。')
        const result=await inspect(job.workspace,job.scope,job.baseline,{includeDiff:true})
        const changed=job.evidence && result.fingerprint!==job.evidence.fingerprint
        return {diff:(changed?'工作区已变化，下方为实时差异，可能包含后续任务的修改。\n':'')+result.diff}
      }
      // Provider discovery can take a while. Keep pause and stop available
      // during discovery and recheck the user's context before any mutation.
      const config=ctx.config
      const version=ctx.catalogVersion
      let choice
      if (method==='openLead') choice=await selection(ctx,params.agent,params.model,ctx.root,'lead')
      if (method==='submit') choice=await selection(ctx,config.worker,config.model)
      if (method==='configure' && params.enabled===true) choice=await selection(ctx,params.worker,params.model)
      if (method==='action' && params.action==='reassign') {
        const job=ctx.jobs.find(j=>j.id===params.id && !finished(j))
        if (!job) throw new Error('找不到当前工作区的活动功能。')
        choice=await selection(ctx,params.worker,params.model,job.workspace || ctx.root)
      }
      if (choice) {
        const focus=await orca.host.call('workspace.readContext',{})
        if (focus?.workspaceId!==ctx.id || config!==ctx.config || version!==ctx.catalogVersion)
          throw new Error('工作区或模型配置已变化，请重新确认。')
      }
      if (locks.has(ctx.id)) throw new Error('正在保存上一项操作，请稍后再试。')
      locks.set(ctx.id,true)
      try {
        if (method==='openLead') {
          if (ctx.busy || ctx.plan?.pending || ctx.jobs.some(j=>!finished(j)))
            throw new Error('当前仍有未完成的工作，请沿用原主控。')
          try {
            const opened=await openChat(ctx.root,choice.agent,choice.model,ctx.signal)
            ctx.agents=opened.agents
            ctx.error=opened.warning
            return {...snapshot(ctx),openedLead:opened.id}
          } catch (error) {
            // Keep an unconfirmed session ID visible across workspace events.
            ctx.error=redact(error.message)
            if (error.code==='agent_launch_surface_unavailable') {
              // "agent installed" has no Chat capability flag. Only an
              // explicit host refusal rules it out until the next refresh.
              const agent=ctx.installed.find(item=>item.id===choice.agent)
              if (agent) agent.chatUnavailable=ctx.error
              return snapshot(ctx)
            }
            throw error
          } finally { ctx.notify() }
        }
        if (method==='configure') await configure(ctx,params,choice)
        if (method==='submit') submit(ctx,required(params.goal,'需求',8000))
        if (method==='dismissPlan') {
          if (ctx.busy || !ctx.plan || ctx.plan.id!==params.id) throw new Error('规划状态已改变，请刷新。')
          const previous=ctx.plan
          ctx.plan=null
          try { await ctx.save() }
          catch (error) { ctx.plan=previous; throw error }
          schedule(ctx)
        }
        if (method==='action') await action(ctx,params,choice)
        return snapshot(ctx)
      } finally { locks.delete(ctx.id) }
    })
  }
}
