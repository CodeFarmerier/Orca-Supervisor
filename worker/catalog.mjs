import { command } from './orca.mjs'

export async function installedAgents(root,signal) {
  const {agents}=await command(['agent','installed','--worktree','path:'+root],signal)
  if (!Array.isArray(agents)) throw new Error('Orca 未返回已启用的 Agent 列表。')
  return agents.map(({id,name,default:preferred})=>{
    if (typeof id!=='string' || !/^[a-z][a-z0-9-]*$/.test(id)) throw new Error('Orca 返回的 Agent 标识无效。')
    return {id,name:name || id,default:preferred===true}
  })
}

async function discover(ctx,agent,root) {
  // Some providers start a temporary discovery session. Orca itself allows
  // 90 seconds for this command, longer than a regular status read.
  const result=await command(['agent','models','--agent',agent,'--worktree','path:'+root],ctx.signal,105_000)
  if (result.agent!==agent || !Array.isArray(result.models) || result.waitExpired || result.listingInProgress)
    throw new Error('Orca 尚未返回该 Agent 的完整模型列表。')
  const models=result.models.map(({id,label,isDefault})=>{
    // Model IDs are opaque. In particular, DSH uses a serialized JSON pair.
    if (typeof id!=='string' || !id.trim() || /[\x00-\x1f]/.test(id))
      throw new Error('Orca 返回的模型标识无效。')
    return {id,label:label || id,isDefault:isDefault===true}
  })
  let warning=null
  if (!models.length) warning='Orca 未列出可选模型，可沿用默认模型。'
  else if (agent==='dsh') warning='为 DSH 指定执行模型时，请在 Orca 将该 Agent 的启动方式设为 Chat。'
  return {models,warning}
}

// Directory entries and pending reads live only until this workspace refreshes.
export async function modelsFor(ctx,agent,root=ctx.root) {
  if (!ctx.installed.some(a=>a.id===agent)) throw new Error('请从当前工作区已启用的 Orca Agent 中选择。')
  const cache=ctx.catalogs
  const key=JSON.stringify([root,agent])
  if (!cache.has(key)) cache.set(key,discover(ctx,agent,root).catch(error=>{
    cache.delete(key)
    if (error.code==='capability_unsupported')
      return {models:[],warning:'Orca 不支持为该 Agent 列出模型，可沿用默认模型。'}
    throw error
  }))
  const result=await cache.get(key)
  if (ctx.catalogs!==cache) throw new Error('Orca 列表已刷新，请重新确认模型。')
  return result
}

export async function selection(ctx,agent,model,root=ctx.root,role='worker') {
  if (!ctx.installed.some(a=>a.id===agent)) throw new Error('所选 Agent 在当前工作区不可用，请刷新 Orca 列表。')
  if (model==='') return {agent,model}
  if (role==='worker' && typeof model==='string' && (model.length>512 || model!==model.trim()))
    throw new Error('此模型 ID 不符合 Orca 的 Worker 启动参数要求，请改选其他模型。')
  if (typeof model!=='string' || !(await modelsFor(ctx,agent,root)).models.some(m=>m.id===model))
    throw new Error('目标工作区的 Orca 列表中没有该模型，请重新选择或重新分配。')
  return {agent,model}
}
