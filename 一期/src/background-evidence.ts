import { lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { waitingSession } from './origin-index.js'
import type { Origin } from './types.js'

// 4.2.1 的后台通知锚点可能仍指向上一轮。用通知消息 ID 关联 Read 和最终回答，
// 再核实这两步的轮次与顺序。只返回匹配标记，不从数据库取出正文或工具输出。
const proof=`
WITH notice AS MATERIALIZED (
  SELECT n.id,n.sequence,json_extract(n.data,'$.metadata.originMeta.workId') AS work,
         json_extract(i.payload,'$.text') AS body
  FROM session_input i JOIN message n ON n.session_id=i.session_id AND n.id=i.promoted_message_id
  WHERE i.session_id=:sid AND i.kind='backgroundNotification' AND i.status='promoted'
    AND instr(json_extract(i.payload,'$.text'),'<tool-use-id>'||:tool||'</tool-use-id>')>0
    AND EXISTS (SELECT 1 FROM part p WHERE p.session_id=:sid AND p.message_id=n.id
      AND json_extract(p.data,'$.type')='text' AND json_extract(p.data,'$.text')=json_extract(i.payload,'$.text'))
    AND json_extract(n.data,'$.role')='user' AND json_type(n.data,'$.synthetic')='true'
    AND json_extract(n.data,'$.visibility')='model-only' AND json_extract(n.data,'$.source')='background_task'
    AND json_extract(n.data,'$.metadata.inputPresentation')='task_notification'
    AND json_extract(n.data,'$.metadata.originMeta.backgroundSource')='bash'
    AND json_extract(n.data,'$.metadata.originMeta.workId')=json_extract(i.payload,'$.taskId')
), reads AS (
  SELECT m.sequence,json_extract(m.data,'$.parentID') AS parent,
         json_extract(m.data,'$.anchor.turnId') AS turn,json_extract(p.data,'$.state.input.file_path') AS file
  FROM message m JOIN part p ON p.session_id=m.session_id AND p.message_id=m.id
  WHERE m.session_id=:sid AND json_extract(m.data,'$.role')='assistant'
    AND json_extract(p.data,'$.type')='tool' AND json_extract(p.data,'$.tool')='Read'
    AND json_extract(p.data,'$.state.status')='completed'
    AND json_type(p.data,'$.state.metadata.readFileState.isPartialView')='false'
    AND json_type(p.data,'$.state.metadata.serialization.truncated')='false'
    AND json_extract(p.data,'$.state.metadata.readFileState.path')=json_extract(p.data,'$.state.input.file_path')
)
SELECT 1 FROM notice n JOIN reads r ON r.parent=n.id AND r.sequence>n.sequence
JOIN message a ON a.session_id=:sid AND a.sequence>r.sequence
WHERE n.work GLOB 'exec_?*' AND r.turn<>'' AND r.file<>''
  AND instr(n.body,'<task-id>'||n.work||'</task-id>'||char(10)||'<tool-use-id>'||:tool||'</tool-use-id>'||
      char(10)||'<output-file>'||r.file||'</output-file>'||char(10)||'<status>completed</status>')>0
  AND instr(n.body,'completed (exit code 0)</summary>')>0
  AND EXISTS (SELECT 1 FROM part b JOIN message m ON m.session_id=b.session_id AND m.id=b.message_id
    WHERE b.session_id=:sid AND m.sequence<n.sequence AND json_extract(m.data,'$.role')='assistant'
    AND json_extract(b.data,'$.callID')=:tool
    AND json_extract(b.data,'$.tool')='Bash' AND json_extract(b.data,'$.state.status')='completed'
    AND instr(json_extract(b.data,'$.state.output'),'Command running in background with ID: '||n.work||
      '. Output is being written to: '||r.file||'.')=1)
  AND json_extract(a.data,'$.role')='assistant' AND json_extract(a.data,'$.parentID')=n.id
  AND json_extract(a.data,'$.anchor.turnId')=r.turn AND json_extract(a.data,'$.finish')='stop'
  AND json_extract(a.data,'$.semantics.uiVisibility')='visible' AND json_extract(a.data,'$.error') IS NULL
  AND json_type(a.data,'$.time.completed')='integer' AND json_extract(a.data,'$.time.completed')>0
  AND EXISTS (SELECT 1 FROM part t WHERE t.session_id=:sid AND t.message_id=a.id
    AND json_extract(t.data,'$.type')='text' AND json_type(t.data,'$.text')='text'
    AND json_type(t.data,'$.ignored') IS NOT 'true' AND json_type(t.data,'$.synthetic') IS NOT 'true'
    AND length(trim(json_extract(t.data,'$.text'),char(9,10,13,32,160,12288)))>0)
LIMIT 1`

/** 只能证明目标会话有对应的模型完成记录，不能证明总结正确或界面已渲染。 */
export function backgroundCompleted(pin:Origin,toolId:string,
    index=join(homedir(),'.zcode','v2','tasks-index.sqlite'),
    runtime=join(homedir(),'.zcode','cli','db','db.sqlite')):boolean {
  try {
    const match=waitingSession({sessionId:pin.sessionId,toolId},index,runtime)
    if (!match || match.workspace!==pin.workspace || match.projectId!==pin.projectId) return false
    const info=lstatSync(runtime)
    if (!info.isFile() || info.uid!==process.getuid?.()) return false
    const db=new DatabaseSync(runtime,{readOnly:true})
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
      return !!db.prepare(proof).get({sid:pin.sessionId,tool:toolId})
    } finally {db.close()}
  } catch {return false}
}
