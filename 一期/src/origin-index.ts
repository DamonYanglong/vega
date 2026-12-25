import { lstatSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import type { Origin, Outgoing } from './types.js'

const taskIndex=()=>join(homedir(),'.zcode','v2','tasks-index.sqlite')
const cliRuntime=()=>join(homedir(),'.zcode','cli','db','db.sqlite')
const load=createRequire(import.meta.url)

function unique(file:string,sql:string,...args:(string|number)[]) {
  const info=lstatSync(file)
  if (!info.isFile() || info.uid!==process.getuid?.()) return
  // Bash 钩子只需要规范命令，避免加载本地索引或让 SQLite 的实验性警告进入工具输出。
  const {DatabaseSync}=load('node:sqlite') as typeof import('node:sqlite')
  const db=new DatabaseSync(file,{readOnly:true})
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    const rows=db.prepare(sql+' LIMIT 2').all(...args)
    if (rows.length===1) return rows[0]
  } finally { db.close() }
}

function locate(sessionId:string,index:string,runtime:string,assistantRead=false):{pin:Origin,mode:'build'|'yolo'}|undefined {
  const task=unique(index,`SELECT project_id,workspace_path,mode,
      archived=0 AND deleted=0 AND coalesce(cli_deleted,0)=0 AS active
    FROM tasks WHERE host_id='local' AND task_id=?`,sessionId)
  // ZCode 4.2.1 为插件创建的首轮会话暂记 default，运行时的两处权限必须均为 build。
  const initialMode=assistantRead && task?.mode==='default'
  if (!task || task.active!==1 || (!initialMode && task.mode!=='build' && task.mode!=='yolo')) return
  const {project_id:projectId,workspace_path:workspace}=task
  if (typeof workspace!=='string' || !workspace || typeof projectId!=='string' || !projectId) return
  const state=unique(runtime,`SELECT json_extract(s.permission,'$.mode') AS permission,
      json_extract(e.data,'$.mode') AS mode, json_type(e.data,'$.planEnabled') AS plan
    FROM session s JOIN session_entry e ON e.session_id=s.id AND e.type='runtime/execution_state'
    WHERE s.id=? AND s.directory=? AND s.time_deleted IS NULL AND s.time_archived IS NULL`,sessionId,workspace)
  if (!state || state.plan!=='false' || state.mode!==state.permission) return
  // 4.2.1 普通会话的任务索引可能保留 build。两份 CLI 状态必须一致，不能仅凭索引推断模式。
  const mode=state.mode
  if (assistantRead && mode!=='build') return
  if (mode!=='yolo' && !(mode==='build' && (task.mode==='build' || initialMode))) return
  return {pin:{sessionId,projectId,workspace},mode}
}

/** 只返回已核实的当前模式，识别 yolo 本身不授予投递权限。 */
export function originMode(pin:Origin,index=taskIndex(),runtime=cliRuntime()):'build'|'yolo'|undefined {
  try {
    const current=locate(pin.sessionId,index,runtime)
    if (current && current.pin.workspace===pin.workspace && current.pin.projectId===pin.projectId) return current.mode
  } catch { return }
}

export function verifyOrigin(pin:Origin,index=taskIndex(),runtime=cliRuntime()) {
  return originMode(pin,index,runtime)==='build'
}

/** 只定位已知 Bash 调用，不读取命令、参数、会话正文或输出。 */
export function sendingSession(notice:Outgoing,index=taskIndex(),runtime=cliRuntime()):Origin|undefined {
  const {sessionId,toolId,startedAt}=notice
  try {
    const recent=unique(runtime,`SELECT 1 FROM part WHERE session_id=? AND time_created BETWEEN ? AND ?
      AND json_extract(data,'$.type')='tool' AND json_extract(data,'$.tool')='Bash'
      AND json_extract(data,'$.callID')=? AND json_extract(data,'$.state.status') IN ('running','completed')`,
      sessionId,startedAt-3600000,startedAt+2000,toolId)
    if (recent) return locate(sessionId,index,runtime)?.pin
  } catch { return }
}

function nodeCommand(script:'./take.js'|'./wait.js'|'./context-reader.js') {
  const path=fileURLToPath(new URL(script,import.meta.url))
  if (/[\r\n]/.test(path)) throw new Error('INVALID')
  return "node '"+path.replaceAll("'","'\\''")+"'"
}

export function takeCommand(token:string) {
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('INVALID')
  return nodeCommand('./take.js')+' '+token
}

export function waitCommand():string {
  return nodeCommand('./wait.js')
}

export function contextCommand(token:string) {
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('INVALID')
  return nodeCommand('./context-reader.js')+' '+token
}

// 默认助手读取插件工作区的一次性说明文件，原会话用受限命令，避免在业务目录落文件。
export function contextSession(req:{sessionId:string;toolId:string;token:string},file?:string,
    index=taskIndex(),runtime=cliRuntime()) {
  if (!/^[0-9a-f]{64}$/.test(req.token)) return
  try {
    const current=locate(req.sessionId,index,runtime,!!file)
    if (!current) return
    const name='.vega-context-'+req.token+'.txt'
    if (file!==undefined && file!==join(current.pin.workspace,name)) return
    const call=unique(runtime,`SELECT 1 FROM part WHERE session_id=? AND json_extract(data,'$.type')='tool'
      AND json_extract(data,'$.callID')=? AND json_extract(data,'$.tool')=?
      AND ${file ? "json_extract(data,'$.state.status') IN ('running','completed') AND json_extract(data,'$.state.input.file_path') IN (?,?)" :
                   "json_extract(data,'$.state.status')='running' AND json_type(data,'$.state.input.run_in_background') IS NOT 'true' AND json_extract(data,'$.state.input.command')=?"}`,
      req.sessionId,req.toolId,file?'Read':'Bash',...(file?[file,name]:[contextCommand(req.token)]))
    if (call) return current
  } catch { return }
}

/** 原生后台 Bash 启动后工具调用即可完成，回信归属仍须核对同一条完整命令和当前会话。 */
export function waitingSession(request:{sessionId:string;toolId:string},
    index=taskIndex(),runtime=cliRuntime(),since=0):Origin|undefined {
  const {sessionId,toolId}=request
  try {
    const launch=unique(runtime,`SELECT 1 FROM part WHERE session_id=? AND time_created>=?
      AND json_extract(data,'$.type')='tool' AND json_extract(data,'$.tool')='Bash'
      AND json_extract(data,'$.callID')=? AND json_extract(data,'$.state.status') IN ('running','completed')
      AND json_type(data,'$.state.input.run_in_background')='true'
      AND json_extract(data,'$.state.input.command')=?`,sessionId,since,toolId,waitCommand())
    if (launch) return locate(sessionId,index,runtime)?.pin
  } catch { return }
}

/** 仅允许当前正在执行含本次读取凭据的 Bash。已结束的工具调用不能复用。 */
export function readingSession(request:{sessionId:string;toolId:string;token:string},
    index=taskIndex(),runtime=cliRuntime()):Origin|undefined {
  const {sessionId,toolId,token}=request
  if (!/^[0-9a-f]{64}$/.test(token)) return
  try {
    const running=unique(runtime,`SELECT 1 FROM part WHERE session_id=?
      AND json_extract(data,'$.type')='tool' AND json_extract(data,'$.tool')='Bash'
      AND json_extract(data,'$.callID')=? AND json_extract(data,'$.state.status')='running'
      AND json_extract(data,'$.state.input.command')=?`,sessionId,toolId,takeCommand(token))
    if (running) return locate(sessionId,index,runtime)?.pin
  } catch { return }
}
