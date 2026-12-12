import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { redact } from './evidence.mjs'

const windows = process.platform === 'win32'
// On Linux bare 'orca' can be the desktop screen reader.
const executable = windows ? 'orca.exe' : process.platform==='linux' ? 'orca-ide' : 'orca'
const resources = process.platform==='darwin' ? '../Resources' : 'resources'
const bundled = join(dirname(process.execPath), resources, 'bin', executable)
const cli = existsSync(bundled) ? bundled : executable

// Keep user input and messages out of the command interpreter, including on Windows.
export function command(args, signal, timeout = 65_000) {
  return new Promise((resolve, reject) => {
    execFile(cli, [...args, '--environment', 'local', '--json'], {
      timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true, signal
    }, (error, stdout) => {
      if (error?.code === 'ENOENT') return reject(Object.assign(new Error('未找到 Orca CLI，请在 Orca 中安装命令行入口并重启。'),{notSent:true}))
      let response
      try { response = JSON.parse(stdout) }
      catch { return reject(new Error('Orca 未返回可读回执，操作结果未知。请检查 CLI 版本、登录和宿主状态。')) }
      // agent wait and stop can return an informative receipt with a non-zero exit status.
      if (response.ok === true && response.result != null) return resolve(response.result)
      const reason = response.error?.message || response.error?.code || '宿主未确认请求'
      const failure = new Error(redact(String(reason)).slice(0, 600))
      failure.code = response.error?.code
      failure.notSent = String(reason).endsWith('Nothing was sent.')
      failure.retryId = response.error?.data?.orchestrationRequestId
      reject(failure)
    })
  })
}

const session = id => id.replace(/^orca_session_id:/, '')
const address = id => 'orca_session_id:' + session(id)

export async function chats(root,signal) {
  const result = await command(['agent', 'list', '--worktree', 'path:' + root],signal)
  return result.agents
    .filter(a => a.kind === 'chat' && a.orcaSessionId && a.agent && (!a.hostId || a.hostId === 'local'))
    .map(a => ({ id: session(a.orcaSessionId), agent: a.agent, title: a.title || a.workspace, state: a.state }))
}

// Launch only on an explicit panel request. No prompt is sent and no existing
// Chat is modified. Re-read the exact session in the requested workspace.
export async function openChat(root,agent,model,signal) {
  const args=['agent','launch','--worktree','path:'+root,'--agent',agent,'--surface','chat']
  if (model) args.push('--model',model)
  const {outcome,warning}=await command(args,signal)
  if (outcome?.kind!=='structured' || !outcome.sessionId)
    throw new Error('Orca 没有返回原生 Chat，未绑定任何会话。请检查 Orca 中实际打开的标签。')
  const id=session(outcome.sessionId)
  let reason='工作区列表尚未确认。'
  for (let attempt=0;attempt<3;attempt++) {
    if (attempt) await delay(600,undefined,{signal})
    let agents
    try { agents=await chats(root,signal) }
    catch (error) {
      reason=error.message
      break
    }
    if (agents.some(a=>a.id===id && a.agent===agent))
      return {id,agents,warning:warning ? redact(String(warning)).slice(0,600) : null}
  }
  throw new Error('Orca 已创建 Chat '+id+'，请刷新选择已有会话，避免重复创建。'+reason)
}

export function readWorkspace(root) {
  return command(['worktree', 'show', '--worktree', 'path:' + root]).then(r => {
    if (!r.worktree?.id || (r.worktree.hostId && r.worktree.hostId !== 'local')) throw new Error('只能使用本机 Orca 工作区。')
    return r.worktree
  })
}

function extract(entries, nonce) {
  const marker = 'SUPERVISOR_' + nonce + ' '
  for (const e of [...entries].reverse()) {
    if (e.kind !== 'message' || e.role !== 'assistant' || e.shortened) continue
    const line = e.text.split(/\r?\n/).map(t => t.trim()).find(t => t.startsWith(marker))
    if (!line) continue
    try {
      const value = JSON.parse(line.slice(marker.length))
      if (!value || Array.isArray(value) || typeof value !== 'object') break
      return value
    } catch { break }
  }
  throw new Error('主控未返回匹配的完整回执。请查看该 Chat，核实任务后再操作。')
}

// One in-flight prompt per coordinator. Independent dispatched workers continue concurrently.
const lanes = new Map()
export function canInspect(ctx,lead) {
  // An expired read-only turn is reconciled by ask before any new send.
  return !lanes.has(lead) && ![ctx.plan,...ctx.jobs].some(item=>item?.lead===lead &&
    item.pending && !['done','cancelled'].includes(item.phase))
}

export function ask(ctx, item, kind, prompt, beforeSend) {
  const lead = item.lead
  // Keep only the read-only turn's receipt. It can delay the next prompt,
  // but never replaces the dispatch's request or delays worker-stop.
  if (kind==='progress') item={lead,leadAgent:item.leadAgent}
  const saveRequest=async()=>{
    if (kind!=='progress') return ctx.save(item)
    const requestId=item.pending?.requestId || item.pending?.retryId
    if (requestId) {
      ctx.progress={lead,requestId}
      await ctx.save()
    }
  }
  const previous = lanes.get(lead) ?? Promise.resolve()
  const execute = async () => {
    const signal = ctx.signal
    signal.throwIfAborted()
    const binding = (await chats(ctx.root,signal)).find(a => a.id === lead)
    if (!binding || binding.agent !== item.leadAgent) throw new Error('原主控不在绑定工作区，请重新打开该 Chat。')
    if (kind==='progress' && binding.state!=='done') return null
    if (ctx.progress?.lead===lead) {
      const id=ctx.progress.requestId
      const earlier=await command(['agent','wait',id,'--timeout','10'],signal)
      if (earlier.requestId!==id || (earlier.orcaSessionId && session(earlier.orcaSessionId)!==lead))
        throw new Error('过程审查回执与主控不匹配。')
      if (earlier.status==='timed_out' || (earlier.status!=='done' && earlier.status!=='refused' && binding.state!=='done'))
        throw new Error('上次只读抽查尚未确认结束，请在原主控 Chat 核实并处理审批后重试。')
      ctx.progress=null
      await ctx.save()
    }
    let op = item.pending
    let msg = op?.message
    if (op && op.kind !== kind) throw new Error('上个主控请求尚未确认。')
    if (!op) {
      const unresolved = [ctx.plan,...ctx.jobs].find(other=>other && other!==item && other.lead===lead &&
        other.pending && !['done','cancelled'].includes(other.phase))
      if (unresolved) throw new Error('主控还有待确认的回合，请先恢复'+(unresolved.title || '上次规划')+'。')
      if (ctx.anchor && ctx.anchor.lead===lead) {
        const history=await command(['agent','read',address(lead),'--limit','100'],signal)
        if (!history.entries.some(e=>e.kind==='message' && e.role==='assistant' &&
            e.text.includes('SUPERVISOR_'+ctx.anchor.nonce+' '))) {
          throw new Error('原主控上下文不可确认。请核实 Chat 后重新保存同一主控配置，再重试。')
        }
      }
      if (beforeSend && !await beforeSend()) return null
      const nonce = randomUUID()
      msg = prompt + '\n本轮最终回复只写一行，按下列前缀加严格 JSON 对象，禁止 Markdown 换行或代码围栏。\nSUPERVISOR_' + nonce + ' <JSON>'
      if (windows && msg.length + (msg.match(/"/g)?.length ?? 0)>30_000)
        throw new Error('消息超过 Windows 命令行长度限制，请缩小功能范围。')
      op = item.pending = { kind, nonce, requestId: null }
      if (kind==='launch') item.sentTicket=item.ticket
      try { await saveRequest() }
      catch (error) {
        item.pending=null
        if (kind==='launch') item.sentTicket=null
        throw error
      }
    } else if (!op.requestId && !op.retryId) {
      throw new Error('缺少原请求回执，禁止重复发送。请核实原会话。')
    }
    if (!op.requestId) {
      if (!msg) throw new Error('缺少原消息，无法安全重放回执。')
      const args = ['agent','send',address(lead),msg]
      if (op.retryId) args.push('--retry-request',op.retryId)
      let sent
      try {
        sent = await command(args,signal)
      } catch (error) {
        // A refused replay says nothing about the original delivery.
        if (kind==='launch' && op.retryId && error.code==='retry_not_replayable') {
          item.pending=null
          item.needsDispatch=true
        } else if (!op.retryId && error.notSent) {
          item.pending = null
          if (kind==='launch') item.sentTicket=null
        } else if (!op.retryId && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(error.retryId)) {
          op.retryId=error.retryId
          op.message=msg
        }
        await saveRequest()
        throw error
      }
      if (sent.status !== 'accepted' || !sent.receipt?.requestId || session(sent.receipt.orcaSessionId) !== lead)
        throw new Error('主控未确认收件。请检查原会话。')
      if (op.retryId && sent.receipt.requestId!==op.retryId) throw new Error('原请求与重放回执不匹配。')
      delete op.message
      delete op.retryId
      op.requestId = sent.receipt.requestId
      op.chat=sent.receipt.chat
      await saveRequest()
    }
    const deadline=Date.now()+60_000
    for (;;) {
      const result = await command(['agent','wait',op.requestId,'--timeout','30'],signal)
      if (result.requestId !== op.requestId || (result.orcaSessionId && session(result.orcaSessionId) !== lead))
        throw new Error('主控会话或请求标识不一致。')
      if (result.status === 'timed_out') {
        if (result.blockedOn) throw new Error('主控正在等待用户审批或回答，请在原会话处理后点重试。')
        if (kind==='progress' && (!beforeSend() || Date.now()>=deadline))
          throw new Error('主控抽查仍未结束，已保存回执。后续请求将先核实该回合。')
        await delay(350, undefined, {signal})
        continue
      }
      if (kind==='progress' && (result.status==='done' || result.status==='refused')) ctx.progress=null
      if (result.status !== 'done' || result.outcome !== 'success' || result.turn !== 'own') {
        if (kind==='write' && result.status==='done') {
          item.writeStarted=true
          item.step='review'
        }
        if (result.status === 'refused' && kind==='launch') item.sentTicket=null
        if (result.status === 'done' || result.status === 'refused' ||
            (kind==='launch' && ['fenced','unproven'].includes(result.status))) item.pending = null
        throw new Error('主控回合未独立完成（' + result.status + '），不能据此验收或重发。')
      }
      break
    }
    const transcript = await command(['agent','read',address(lead),'--limit','100'],signal)
    if (session(transcript.orcaSessionId) !== lead || transcript.kind !== 'chat' || transcript.agent !== item.leadAgent)
      throw new Error('无法将回执绑定到原主控。')
    item.pending = null
    // Once the writer finished, a malformed reply or a failed Git inspection
    // must lead to a read-only review, never a blind replay of the write.
    if (kind==='write') {
      item.writeStarted=true
      item.step='review'
    }
    const result=extract(transcript.entries, op.nonce)
    if (!op.chat?.sessionId || !op.chat.epoch ||
        (ctx.anchor?.lead===lead && (ctx.anchor.sessionId!==op.chat.sessionId || ctx.anchor.epoch!==op.chat.epoch)))
      throw new Error('原 Chat 上下文已更换。请核对实际执行结果，再重新保存绑定。')
    ctx.anchor={lead,nonce:op.nonce,sessionId:op.chat.sessionId,epoch:op.chat.epoch}
    await ctx.save()
    return result
  }
  const current = previous.then(execute,execute)
  lanes.set(lead,current)
  const cleanup = () => { if (lanes.get(lead) === current) lanes.delete(lead) }
  current.then(cleanup,cleanup)
  return current
}

export const settled = state => ['succeeded','failed','stopped','abandoned'].includes(state)
const validId = s => typeof s === 'string' && /^[a-zA-Z0-9_-]{4,180}$/.test(s)

// Orca also uses failed for setup, provider and transport failures. Only a
// worker_done report is evidence that the worker handed back unfinished work.
function unfinishedReport(info) {
  if (info.worker.state!=='failed' || !info.dispatch.lastFailure) return null
  let report
  try { report=JSON.parse(info.dispatch.lastFailure) }
  catch { return null }
  if (report?.provenance!=='worker_report' || report.outcome!=='failed') return null
  const text=[report.subject,report.body].filter(s=>typeof s==='string').join('\n')
  return redact(text).slice(0,1000) || '执行者报告未完成，未提供详细原因。'
}

export async function observe(job, id = job.dispatch.id) {
  if (!validId(id)) throw new Error('无效的 Dispatch ID。')
  const info = await command(['orchestration','worker-show','--dispatch',id,'--full'])
  const { dispatch, worker, projection } = info
  if (worker && !worker.worktreeId && worker.startOptions?.resolvedWorktreeId===job.worktreeId)
    throw new Error('尚未确认工作区挂载，请核实派工 '+id+' · '+worker.state+' '+redact(worker.lastError || '').slice(0,400))
  if (info.server || info.coordinatedFrom || dispatch?.id !== id || worker?.dispatchId !== id ||
      worker.worktreeId !== job.worktreeId || worker.state === 'unsupervised' ||
      !validId(dispatch.taskId) || !validId(dispatch.runId) ||
      (job.dispatch && (dispatch.taskId !== job.dispatch.task || dispatch.runId !== job.dispatch.run)))
    throw new Error('派工与本机工作区或任务不一致，未取得控制权。')
  if (info.handedOnTo) throw new Error('该工作区已移交新派工，请检查最新执行者。')
  const agent = projection?.provider?.id ?? worker.startOptions?.agent
  if (agent !== job.worker || (worker.startOptions?.agent && worker.startOptions.agent!==job.worker))
    throw new Error('执行 Agent 与指定角色不符，已停止自动操作。')
  if ((worker.startOptions?.launch?.requested?.model ?? '')!==(job.model ?? ''))
    throw new Error('派工 '+id+' 的请求模型与配置不符，请在 Orca 核实并停止该派工。')
  return info
}

export async function bindDispatch(job,id) {
  const {dispatch,worker} = await observe(job,id)
  const {tasks} = await command(['orchestration','task-list','--run',dispatch.runId,'--full'])
  const row = tasks.find(t => t.id === dispatch.taskId)
  if (!row || (row.task_title !== job.ticket && !row.spec?.includes(job.ticket)) ||
      (row.dispatch_id && row.dispatch_id !== id))
    throw new Error('派工未匹配本轮唯一标识 ' + job.ticket + '。请核对后重新关联。')
  const handle=worker.agentTerminalHandle || dispatch.assigneeHandle || ''
  const surface=/^(structworker_|orca_session_id:)/.test(handle)?'Chat':'终端或未确认'
  return {id, task: dispatch.taskId, run: dispatch.runId, state: worker.state,surface}
}

// Only use per-response accounting. Context-window occupancy is not a billable total.
export async function readUsage(id,signal) {
  const result = await command(['orchestration','worker-read','--dispatch',id,
    '--source','transcript','--limit','40','--full'],signal)
  if (result.dispatchId!==id || result.source!=='transcript' || result.sourceExact===false) return null
  const messages = result.transcript?.messages ?? []
  const last = messages.findLast(m => m.role==='assistant' && m.usage)
  if (!last) return null
  const {inputTokens,outputTokens,cacheReadInputTokens=0,cacheCreationInputTokens=0}=last.usage
  if (![inputTokens,outputTokens,cacheReadInputTokens,cacheCreationInputTokens].every(n => Number.isSafeInteger(n) && n>=0)) return null
  return '最近一次有用量的执行回复 · 输入 '+inputTokens+' · 输出 '+outputTokens+
    ' · 缓存读 '+cacheReadInputTokens+' · 缓存写 '+cacheCreationInputTokens
}

async function verifyExitGroup(ctx,job) {
  const d=job.dispatch
  const workers=[]
  let cursor
  do {
    const args=['orchestration','worker-list','--run',d.run,'--limit','100','--full']
    if (cursor) args.push('--cursor',cursor)
    const result=await command(args,ctx.signal)
    if (!result.page || result.partialHostErrors?.length || (result.page.hasMore && !result.page.nextCursor))
      throw new Error('执行清单不完整，暂不能交接。')
    workers.push(...result.workers)
    cursor=result.page.hasMore ? result.page.nextCursor : null
  } while(cursor)
  const tasks=new Set([d.task])
  for (let size=0;size!==tasks.size;) {
    size=tasks.size
    for (const w of workers) if (tasks.has(w.projection?.parent?.taskId)) tasks.add(w.taskId)
  }
  if (!workers.some(w=>w.dispatchId===d.id)) throw new Error('派工不在当前 Run 的执行清单中。')
  for (const w of workers) {
    if (!tasks.has(w.taskId) && w.projection?.workspace?.id!==job.worktreeId &&
        w.resource?.worktreeId!==job.worktreeId) continue
    if (!settled(w.workerState) || w.projection?.liveness?.verdict!=='exited' || w.projection.stage?.backgroundWait)
      throw new Error('工作区仍有未确认退出的执行者 '+w.dispatchId+'，暂不能交接。')
  }
  for (const id of d.helpers ?? []) {
    const child=await command(['orchestration','worker-show','--dispatch',id,'--full'],ctx.signal)
    if (child.dispatch?.id!==id || !settled(child.worker?.state) || child.projection?.liveness?.verdict!=='exited')
      throw new Error('仍有助手未确认退出。')
  }
}

export async function retire(ctx, job) {
  let info = await observe(job)
  const d = job.dispatch
  // A dormant Chat can be woken by mail until its dispatch is fenced. A
  // concurrent worker_done may turn a stop into a separate release request.
  const attempted = new Set()
  for (let i=0; i<6; i++) {
    if (i) info = await observe(job)
    if (settled(info.worker.state) && info.projection?.liveness?.verdict === 'exited' && !info.projection.stage?.backgroundWait) {
      await verifyExitGroup(ctx,job)
      return {state:info.worker.state,unfinished:unfinishedReport(info)}
    }
    const action = settled(info.worker.state) ? 'worker-release' : 'worker-stop'
    if (!attempted.has(action)) {
      attempted.add(action)
      const receipt = await command(['orchestration',action,'--dispatch',d.id,'--full'],ctx.signal)
      if (receipt.dispatchId !== d.id) throw new Error('停止回执未匹配目标。')
      d.helpers = [...new Set([...(d.helpers || []),...(receipt.helpers ?? []).map(h => h.dispatchId)])]
      await ctx.save(job)
      if (receipt.helperStopError || receipt.helperWarning)
        throw new Error('助手停止回执不完整，请在 Orca 中核实，再重试查询。')
    }
    await delay(1500,undefined,{signal:ctx.signal})
  }
  throw new Error('尚未证实执行者已退出，保留工作区。请在 Orca 查看派工状态后重试。')
}
