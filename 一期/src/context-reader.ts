#!/usr/bin/env node
import { contextPath, readContext } from './channel.js'

// 只允许传入本次令牌，查询目标由 Vega 根据已核实的工具调用确定。
process.exitCode=1
process.stdout.on('error',()=>{process.exitCode=1})
try {
  const {ZCODE_SESSION_ID:sessionId,VEGA_TOOL_USE_ID:toolId}=process.env
  if (process.argv.length===3 && sessionId && toolId) {
    const raw=await readContext({sessionId,toolId,token:process.argv[2]},contextPath())
    if (raw!==undefined) {
      process.stdout.write(raw)
      process.exitCode=0
    }
  }
} catch { /* 查询失败不输出参数、路径和消息，不重试。 */ }
