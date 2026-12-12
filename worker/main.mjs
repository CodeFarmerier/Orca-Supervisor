import { createHash } from 'node:crypto'
import { inspectRoot, inspect } from './evidence.mjs'
import { chats } from './orca.mjs'
import { required, selector } from './protocol.mjs'
import { action, schedule, submit } from './engine.mjs'

const defaults = { enabled:false, lead:'', worker:'dsh', model:'', isolated:true }
let lifetime
const finished = j => ['done','cancelled'].includes(j.phase)
const keyOf = id => 'sv.'+createHash('sha256').update(id).digest('hex').slice(0,32)

function view(job) {
  const {id,title,goal,phase,owner,round,workspace,scope,reason,events,evidence,usage,updatedAt,needsDispatch}=job
  return {id,title,goal,phase,owner,round,workspace,scope,reason,events,evidence,usage,updatedAt,
    needsDispatch:Boolean(needsDispatch)}
}

function snapshot(ctx) {
  if (!ctx) return {workspace:null,agents:[],jobs:[],busy:false,error:null,config:defaults}
  const {id,root,name,agents,config,busy,error}=ctx
  const jobs=ctx.jobs.map(view)
  // Orca limits a panel reply to 1 MiB. Large histories are loaded on selection.
  if (Buffer.byteLength(JSON.stringify(jobs))>700_000) {
    for (const j of jobs) {
      j.lazy=true
      j.goal=''
      j.events=[]
      j.scope=[]
      j.evidence=null
    }
  }
  return {workspace:{id,path:root,name},agents,config,busy,error,jobs}
}

function workspace(orca, info, signal) {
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
      const active=ctx.jobs.filter(j=>!finished(j))
      const blocked=active.filter(j=>j.phase==='blocked').length
      call('statusBar.update',{id:'supervision',text:'监督 '+active.length,
        tone:blocked?'warning':'neutral',tooltip:ctx.name+' · '+blocked+' 项受阻'})
        .catch(error=>orca.log(error.message))
    },150)
  }
  const ctx={id:info.id,name:info.name,root:info.path,branch:info.branch,projectId:info.projectId,
    agents:[],config:{...defaults},jobs:[],busy:false,error:null,signal,call,notify}

  // Keep each feature separate. The index is published after its records are durable.
  const put = (key,value) => {
    const data=JSON.stringify(value)
    if (Buffer.byteLength(data)>256*1024)
      throw new Error('单条任务超过 Orca 的 256 KiB 存储限制，请缩小变更范围或使用干净工作区。')
    return call('storage.set',{key,value:JSON.parse(data)})
  }
  const get = async key => (await call('storage.get',{key})).value
  ctx.save = function (item) {
    if (item?.planning) return Promise.resolve()
    const persist=async()=>{
      if (item) await put('job.'+item.id,item)
      else {
        for (const job of ctx.jobs) {
          if (!ctx.saved.has(job.id)) {
            await put('job.'+job.id,job)
            ctx.saved.add(job.id)
          }
        }
        await put(key,{config:ctx.config,ids:ctx.jobs.map(j=>j.id),root:ctx.root,anchor:ctx.anchor})
      }
      notify()
    }
    writes=writes.then(persist,persist)
    return writes
  }
  ctx.load=async()=>{
    ctx.root=await inspectRoot(ctx.root)
    const old=await get(key)
    ctx.saved=new Set()
    if (old) {
      if (old.root!==ctx.root) throw new Error('工作区路径已改变，不能沿用旧的派工记录。')
      ctx.config=old.config
      ctx.anchor=old.anchor
      for (const id of old.ids) {
        const j=await get('job.'+id)
        if (!j || j.id!==id) throw new Error('缺少任务记录 '+id+'，已停止自动处理。')
        ctx.saved.add(id)
        if (!finished(j) && !['paused','blocked'].includes(j.phase)) {
          if (j.step==='launch' && j.sentTicket===j.ticket && j.ticket && !j.dispatch && !j.pending?.requestId) j.needsDispatch=true
          j.phase='blocked'
          j.reason='监督插件已重启。请核对原会话与工作区后重试，原请求不会重复发送。'
        }
        ctx.jobs.push(j)
      }
    }
    return ctx
  }
  ctx.refresh=async()=>{
    try {
      ctx.agents=await chats(ctx.root)
      ctx.error=null
    } catch(error) {
      ctx.agents=[]
      ctx.error=error.message
    }
    return ctx
  }
  return ctx
}

async function configure(ctx,params) {
  if (ctx.busy) throw new Error('请等待规划完成。')
  const enabled=params.enabled===true
  const lead=ctx.agents.find(a=>a.id===params.lead)
  if (enabled && !lead) throw new Error('请选择本工作区已打开的主控 Chat。')
  const previous=ctx.config
  const previousAnchor=ctx.anchor
  const unfinished=ctx.jobs.some(j=>!finished(j))
  if (unfinished && (!enabled || params.lead!==previous.lead))
    throw new Error('请先结束所有未完成的功能，再停用或更换主控。')
  ctx.config={enabled,lead:lead?.id || '',leadAgent:lead?.agent || '',
    worker:selector(params.worker),model:selector(params.model,true),isolated:params.isolated!==false}
  ctx.anchor=null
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
        const ctx=workspace(orca,info,abort.signal)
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
  for (const method of ['state','refresh','configure','submit','action','diff','detail']) {
    orca.panels.handle(method,async (params={})=>{
      const ctx=await current(method==='refresh')
      if (method==='state' || method==='refresh') return snapshot(ctx)
      if (!ctx) throw new Error('请先打开工作区。')
      if (method==='detail') {
        const job=ctx.jobs.find(j=>j.id===params.id)
        if (!job) throw new Error('任务已不在当前工作区。')
        return view(job)
      }
      if (method==='diff') {
        const job=ctx.jobs.find(j=>j.id===params.id)
        if (!job?.baseline) throw new Error('尚未采集此功能的基线。')
        const result=await inspect(job.workspace,job.scope,job.baseline)
        const changed=job.evidence && result.fingerprint!==job.evidence.fingerprint
        return {diff:(changed?'工作区已变化，下方为实时差异，可能包含后续任务的修改。\n':'')+result.diff}
      }
      if (method!=='action' && params.workspaceId!==ctx.id) throw new Error('工作区已切换，请刷新确认。')
      if (locks.has(ctx.id)) throw new Error('正在保存上一项操作，请稍后再试。')
      locks.set(ctx.id,true)
      try {
        if (method==='configure') await configure(ctx,params)
        if (method==='submit') submit(ctx,required(params.goal,'需求',8000))
        if (method==='action') await action(ctx,params)
        return snapshot(ctx)
      } finally { locks.delete(ctx.id) }
    })
  }
}
